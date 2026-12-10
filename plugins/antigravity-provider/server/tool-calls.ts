import {
  parseMcpToolName,
  type AcpToolCallSnapshot,
  type AcpTransformer,
} from "@getpaseo/plugin/server/acp";
import type {
  ProviderTimelineItem,
  ProviderToolCallDetail,
} from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import { nativeEditPatch } from "./edit-patch.js";

const wrappedMcpInput = z.object({
  ServerName: z.string().min(1),
  ToolName: z.string().min(1),
  Arguments: z.json().optional(),
});
const shellInput = z.object({
  CommandLine: z.string().optional(),
  command_line: z.string().optional(),
  commandLine: z.string().optional(),
  command: z.string().optional(),
  Cwd: z.string().optional(),
  WorkingDirectory: z.string().optional(),
  cwd: z.string().optional(),
  workingDir: z.string().optional(),
  working_dir: z.string().optional(),
});
const shellOutput = z.object({
  output: z.string().optional(),
  combinedOutput: z.string().optional(),
  combined_output: z.string().optional(),
  workingDir: z.string().optional(),
  working_dir: z.string().optional(),
  exitCode: z.number().nullable().optional(),
  exit_code: z.number().nullable().optional(),
});
const fileRead = z.object({
  Path: z.string().optional(),
  StartLine: z.int().positive().optional(),
  EndLine: z.int().positive().optional(),
});
const fileWrite = z.object({ Path: z.string(), Content: z.string().optional() });
const webSearch = z.object({ query: z.string() });
const childLaunch = z.object({
  Role: z.string().optional(),
  Prompt: z.string().optional(),
  action: z.string().optional(),
  name: z.string().optional(),
  brief: z.string().optional(),
  Subagents: z.array(z.object({ Role: z.string(), Prompt: z.string() })).optional(),
});
const toolName = (call: AcpToolCallSnapshot) =>
  call.name ?? /^(?:Run|Running) ([\w_]+)\??$/.exec(call.title)?.[1];

export const mapToolCall: NonNullable<AcpTransformer["toolCall"]> = (call, context) => {
  if (call.name === "call_mcp_tool") {
    const wrapped = wrappedMcpInput.safeParse(call.input).data;
    if (wrapped) return mapWrappedMcpCall(call, wrapped);
  }
  if (call.name?.startsWith("mcp_")) {
    return mapMcpCall(call, call.name, context.mcpServerNames ?? []);
  }
  const detail = mapNativeDetail(call, context.previous, context.cwd);
  return detail ? { ...call, detail } : call;
};

const block = z.object({
  type: z.string(),
  content: z.object({ type: z.string(), text: z.string().optional() }).optional(),
  path: z.string().optional(),
  oldText: z.string().nullable().optional(),
  newText: z.string().optional(),
});
const toolBlocks = z.array(block);
const readOutput = z.object({ content: z.string().optional(), text: z.string().optional() });
const patchOutput = z.object({ patch: z.string().optional(), diff: z.string().optional() });

function mapNativeDetail(
  call: AcpToolCallSnapshot,
  previous?: AcpToolCallSnapshot,
  cwd?: string,
): ProviderToolCallDetail | undefined {
  const blocks = toolBlocks.safeParse(call.content).data ?? [];
  const text = blocks
    .flatMap((entry) => (entry.content?.type === "text" ? [entry.content.text ?? ""] : []))
    .join("\n");
  const name = toolName(call);
  if (name === "invoke_subagent" || name === "start_subagent" || name === "swarm") {
    return childDetail(call, text, name);
  }
  switch (name) {
    case "run_command":
      return shellDetail(call, text);
    case "write_file": {
      const input = fileWrite.safeParse(call.input).data;
      if (input) return { type: "write", filePath: input.Path, content: input.Content };
      break;
    }
    case "search_web": {
      const input = webSearch.safeParse(call.input).data;
      if (input) return { type: "search", toolName: "web_search", query: input.query };
      break;
    }
  }
  if (call.kind === "edit") return editDetail({ call, previous, cwd, blocks, text });
  if (call.kind === "read") return readDetail(call, text);
  return undefined;
}

function childDetail(
  call: AcpToolCallSnapshot,
  text: string,
  name: string,
): ProviderToolCallDetail | undefined {
  const spawn = childLaunch.safeParse(call.input).data;
  if (name === "swarm" && spawn?.action !== "add") return undefined;
  return {
    type: "sub_agent",
    subAgentType: spawn?.Role ?? spawn?.name,
    description:
      spawn?.Prompt ??
      spawn?.brief ??
      spawn?.Subagents?.slice(0, 16)
        .map((child) => `${child.Role} · ${child.Prompt}`)
        .join("\n"),
    log: (typeof call.output === "string" ? call.output : text).slice(0, 64 * 1024),
  };
}

function firstString<T>(record: T | undefined, keys: readonly (keyof T)[]): string | undefined {
  if (!record) return undefined;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string") return value;
  }
  return undefined;
}

function shellDetail(call: AcpToolCallSnapshot, text: string): ProviderToolCallDetail | undefined {
  const input = shellInput.safeParse(call.input).data;
  const command = firstString(input, ["CommandLine", "command_line", "commandLine", "command"]);
  if (!command) return undefined;
  const output = shellOutput.safeParse(call.output).data;
  const rawOutput = typeof call.output === "string" ? call.output : undefined;
  return {
    type: "shell",
    command,
    cwd:
      firstString(input, ["Cwd", "WorkingDirectory", "cwd", "workingDir", "working_dir"]) ??
      firstString(output, ["workingDir", "working_dir"]),
    output:
      firstString(output, ["combinedOutput", "combined_output", "output"]) ?? (text || rawOutput),
    exitCode: output?.exitCode ?? output?.exit_code,
  };
}

function previousEditText(previous: string | undefined, text: string | null | undefined) {
  return previous ?? text ?? undefined;
}

function suppliedPatch(output: unknown, text: string): string | undefined {
  if (/^(?:diff --git |--- )/m.test(text)) return text;
  return firstString(patchOutput.safeParse(output).data, ["patch", "diff"]);
}

function editDetail({
  call,
  previous,
  cwd,
  blocks,
  text,
}: {
  call: AcpToolCallSnapshot;
  previous?: AcpToolCallSnapshot;
  cwd?: string;
  blocks: z.infer<typeof toolBlocks>;
  text: string;
}): ProviderToolCallDetail | undefined {
  const diff = blocks.find((entry) => entry.type === "diff");
  const prior = previous?.detail;
  if (prior?.type === "plain_text" && prior.icon === "pencil") return prior;
  const earlier = prior?.type === "edit" ? prior : undefined;
  const filePath = [diff?.path, earlier?.filePath, call.locations[0]].find(Boolean);
  if (!filePath) return undefined;
  const oldString = previousEditText(earlier?.oldString, diff?.oldText);
  const newString = previousEditText(earlier?.newString, diff?.newText);
  const patch =
    earlier?.unifiedDiff ??
    suppliedPatch(call.output, text) ??
    nativeEditPatch({
      rawInput: call.input,
      filePath,
      cwd: call.status === "pending" ? cwd : undefined,
    });
  const largest = Math.max(...[oldString, newString, patch].map((part) => part?.length ?? 0));
  if (patch === "omitted" || largest > 256 * 1024) {
    return {
      type: "plain_text",
      label: filePath,
      icon: "pencil",
      text: "Patch omitted from the preview.",
    };
  }
  return { type: "edit", filePath, oldString, newString, unifiedDiff: patch };
}

function readDetail(call: AcpToolCallSnapshot, text: string): ProviderToolCallDetail | undefined {
  const input = fileRead.safeParse(call.input).data;
  const filePath = call.locations[0] ?? input?.Path;
  if (!filePath) return undefined;
  const { StartLine: offset, EndLine: end } = input ?? {};
  const output = readOutput.safeParse(call.output).data;
  return {
    type: "read",
    filePath,
    content: text || output?.content || output?.text,
    offset,
    limit:
      offset !== undefined && end !== undefined && end >= offset ? end - offset + 1 : undefined,
  };
}

function mapWrappedMcpCall(
  call: AcpToolCallSnapshot,
  wrapped: z.infer<typeof wrappedMcpInput>,
): AcpToolCallSnapshot {
  const mcp = { server: wrapped.ServerName, tool: wrapped.ToolName };
  return {
    ...call,
    name: `${mcp.server}.${mcp.tool}`,
    mcp,
    detail: { type: "unknown", input: wrapped.Arguments ?? null, output: call.output },
  };
}

function mapMcpCall(
  call: AcpToolCallSnapshot,
  wireName: string,
  serverNames: readonly string[],
): AcpToolCallSnapshot {
  // Paseo's own server can also appear when replaying with MCP disabled.
  const mcp = parseMcpToolName(wireName, [...serverNames, "paseo"]);
  let input = call.input;
  if (typeof input === "object" && input !== null && !Array.isArray(input)) {
    const { toolSummary: _summary, ...args } = input;
    input = args;
  }
  return {
    ...call,
    name: mcp ? `${mcp.server}.${mcp.tool}` : wireName,
    mcp,
    detail: { type: "unknown", input, output: call.output },
  };
}

const stepsInput = z.object({
  steps: z.array(z.object({ title: z.string(), status: z.string().optional() })),
});

export const mapToolTimeline: NonNullable<AcpTransformer["toolTimeline"]> = (call) => {
  if (call.name !== "update_steps" && call.title !== "Run update_steps") return undefined;
  const steps = stepsInput.safeParse(call.input).data?.steps;
  if (!steps || call.status === "failed") return null;
  const items = steps.map(
    (step, index): Extract<ProviderTimelineItem, { type: "todo" }>["items"][number] => {
      const completed = step.status === "done" || step.status === "completed";
      let status: "pending" | "in_progress" | "completed" = "pending";
      if (completed) status = "completed";
      else if (step.status === "in_progress") status = "in_progress";
      return {
        id: String(index),
        text: step.title,
        completed,
        status,
      };
    },
  );
  return { type: "todo", id: "acp-plan", items };
};

const warningDetail = z.object({ title: z.string().optional(), message: z.string().optional() });

export const mapPermission: NonNullable<AcpTransformer["permission"]> = ({ toolCall, options }) => {
  if (toolCall.toolCallId.startsWith("interaction_")) {
    const labels = new Map<string, string>();
    for (const option of options) {
      const label = option.name.trim() || option.optionId;
      let display = label;
      for (let suffix = 2; labels.has(display); suffix += 1) display = `${label} (${suffix})`;
      labels.set(display, option.optionId);
    }
    const header = "Question";
    return {
      request: {
        kind: "question",
        title: toolCall.title ?? header,
        detail: undefined,
        actions: undefined,
        input: {
          questions: [
            {
              id: toolCall.toolCallId,
              header,
              question: toolCall.title ?? "Choose an option.",
              options: [...labels.keys()].map((label) => ({ label })),
              allowOther: false,
              multiSelect: false,
            },
          ],
        },
      },
      select(response) {
        if (response.behavior === "deny") return response.selectedActionId;
        const answers = z
          .record(z.string(), z.string())
          .safeParse(response.updatedInput?.answers).data;
        return response.selectedActionId ?? labels.get(answers?.[header] ?? "");
      },
    };
  }
  const warnings = options.flatMap((option) => {
    if (option.kind !== "allow_always") return [];
    const warning = warningDetail.safeParse(option._meta?.["agy.security.warning"]).data;
    const text = warning?.message?.trim() || warning?.title?.trim();
    return text ? [`${option.name}: ${text.slice(0, 512)}`] : [];
  });
  return warnings.length ? { request: { description: warnings.join("\n") } } : undefined;
};
