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

export type JsonValue = AcpToolCallSnapshot["input"];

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
const fileEdit = z.object({
  Path: z.string().optional(),
  Target: z.string().optional(),
  Replacement: z.string().optional(),
  Edits: z
    .array(
      z.object({
        Target: z.string().optional(),
        Replacement: z.string().optional(),
      }),
    )
    .optional(),
});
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
const invokeSubagentSchema = z.object({
  TypeName: z.string().optional(),
  Role: z.string().optional(),
  Model: z.string().optional(),
  Prompt: z.string().optional(),
  Workspace: z.string().optional(),
});
const sendMessageSchema = z.object({
  Recipient: z.string().optional(),
  Message: z.string().optional(),
});
const manageSubagentsSchema = z.object({
  Action: z.string().optional(),
  ConversationIds: z.array(z.string()).optional(),
});
const defineSubagentSchema = z.object({
  Name: z.string().optional(),
  Description: z.string().optional(),
  SystemPrompt: z.string().optional(),
});
const updateStepsSchema = z.object({
  steps: z.array(
    z.object({
      title: z.string(),
      status: z.enum(["pending", "in_progress", "done", "completed", "skipped", "failed"]),
    }),
  ),
});

export interface AntigravityInvokeSubagentInput {
  typeName?: string;
  role?: string;
  model?: string;
  prompt?: string;
  workspace?: string;
}

export interface AntigravitySendMessageInput {
  recipient?: string;
  message?: string;
}

export interface AntigravityManageSubagentsInput {
  action?: string;
  conversationIds?: string[];
}

/** The ACP `rawOutput` as text for a plain-text detail, matching the unknown detail's output. */
function toolOutputText(output: JsonValue): string | undefined {
  if (typeof output === "string") return nonEmpty(output);
  if (output === null) return undefined;
  return nonEmpty(JSON.stringify(output));
}

function nonEmpty(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function parseInvokeSubagentInput(
  input: JsonValue,
): AntigravityInvokeSubagentInput | undefined {
  const parsed = invokeSubagentSchema.safeParse(input).data;
  if (!parsed) return undefined;
  const result: AntigravityInvokeSubagentInput = {
    typeName: nonEmpty(parsed.TypeName),
    role: nonEmpty(parsed.Role),
    model: nonEmpty(parsed.Model),
    prompt: nonEmpty(parsed.Prompt),
    workspace: nonEmpty(parsed.Workspace),
  };
  if (!result.typeName && !result.role && !result.model && !result.prompt && !result.workspace) {
    return undefined;
  }
  return result;
}

export function parseSendMessageInput(input: JsonValue): AntigravitySendMessageInput | undefined {
  const parsed = sendMessageSchema.safeParse(input).data;
  if (!parsed) return undefined;
  const recipient = nonEmpty(parsed.Recipient);
  const message = nonEmpty(parsed.Message);
  if (!recipient && !message) return undefined;
  return { recipient, message };
}

export function parseManageSubagentsInput(
  input: JsonValue,
): AntigravityManageSubagentsInput | undefined {
  const parsed = manageSubagentsSchema.safeParse(input).data;
  if (!parsed) return undefined;
  const action = nonEmpty(parsed.Action);
  const conversationIds = parsed.ConversationIds?.map((id) => id.trim()).filter(Boolean);
  if (!action && (!conversationIds || conversationIds.length === 0)) return undefined;
  return {
    action,
    ...(conversationIds && conversationIds.length > 0 ? { conversationIds } : {}),
  };
}

export function buildSubAgentDetail(params: {
  role?: string;
  typeName?: string;
  prompt?: string;
  childSessionId: string;
}): ProviderToolCallDetail {
  return {
    type: "sub_agent",
    subAgentType: params.role ?? params.typeName,
    description: params.prompt,
    childSessionId: params.childSessionId,
    log: "",
  };
}

type TodoItem = Extract<ProviderTimelineItem, { type: "todo" }>["items"][number];

function mapUpdateStep(
  step: z.infer<typeof updateStepsSchema>["steps"][number],
  seenTitles: Map<string, number>,
): TodoItem | null {
  const title = step.title.trim();
  if (!title) return null;
  const occurrence = (seenTitles.get(title) ?? 0) + 1;
  seenTitles.set(title, occurrence);
  const id = JSON.stringify([title, occurrence]);
  switch (step.status) {
    case "done":
    case "completed":
      return { id, text: title, status: "completed", completed: true };
    case "in_progress":
      return { id, text: title, status: "in_progress", completed: false };
    case "pending":
      return { id, text: title, status: "pending", completed: false };
    case "skipped":
      return { id, text: `${title} (skipped)`, status: "completed", completed: true };
    case "failed":
      return { id, text: `${title} (failed)`, status: "pending", completed: false };
  }
}

export function mapUpdateStepsTodo(
  input: JsonValue,
): Extract<ProviderTimelineItem, { type: "todo" }> | null {
  const parsed = updateStepsSchema.safeParse(input);
  if (!parsed.success) return null;
  const seenTitles = new Map<string, number>();
  const items = parsed.data.steps.flatMap((step) => {
    const mapped = mapUpdateStep(step, seenTitles);
    return mapped ? [mapped] : [];
  });
  return { type: "todo", id: "acp-plan", items };
}

function invokeSubagentPlainTextDetail(
  input: JsonValue,
  outputText?: string,
): ProviderToolCallDetail | undefined {
  const parsed = parseInvokeSubagentInput(input);
  if (!parsed) return undefined;
  const label = [parsed.role ?? parsed.typeName, parsed.model ? `(${parsed.model})` : null]
    .filter(Boolean)
    .join(" ");
  const headerLines = [
    parsed.role ? `Role: ${parsed.role}` : null,
    parsed.typeName ? `Type: ${parsed.typeName}` : null,
    parsed.model ? `Model: ${parsed.model}` : null,
    parsed.workspace ? `Workspace: ${parsed.workspace}` : null,
  ].filter(Boolean);
  const sections = [headerLines.join("\n"), parsed.prompt, nonEmpty(outputText)].filter(Boolean);
  return {
    type: "plain_text",
    icon: "bot",
    ...(label ? { label } : {}),
    ...(sections.length > 0 ? { text: sections.join("\n\n") } : {}),
  };
}

function sendMessagePlainTextDetail(input: JsonValue): ProviderToolCallDetail | undefined {
  const parsed = parseSendMessageInput(input);
  if (!parsed) return undefined;
  return {
    type: "plain_text",
    icon: "bot",
    label: parsed.recipient ? `To ${parsed.recipient}` : "Send message",
    ...(parsed.message ? { text: parsed.message } : {}),
  };
}

function manageSubagentsPlainTextDetail(
  input: JsonValue,
  outputText?: string,
): ProviderToolCallDetail | undefined {
  const parsed = parseManageSubagentsInput(input);
  const trimmedOutput = nonEmpty(outputText);
  if (!parsed && !trimmedOutput) return undefined;
  const countSuffix =
    parsed?.conversationIds && parsed.conversationIds.length > 0
      ? ` (${parsed.conversationIds.length})`
      : "";
  const label = parsed?.action ? `${parsed.action}${countSuffix}` : undefined;
  const headerLines = [
    parsed?.action ? `Action: ${parsed.action}` : null,
    parsed?.conversationIds && parsed.conversationIds.length > 0
      ? `Conversation IDs: ${parsed.conversationIds.join(", ")}`
      : null,
  ].filter(Boolean);
  const sections = [headerLines.join("\n"), trimmedOutput].filter(Boolean);
  return {
    type: "plain_text",
    icon: "bot",
    ...(label ? { label } : {}),
    ...(sections.length > 0 ? { text: sections.join("\n\n") } : {}),
  };
}

function defineSubagentPlainTextDetail(input: JsonValue): ProviderToolCallDetail | undefined {
  const parsed = defineSubagentSchema.safeParse(input).data;
  if (!parsed) return undefined;
  const name = nonEmpty(parsed.Name);
  const description = nonEmpty(parsed.Description);
  const systemPrompt = nonEmpty(parsed.SystemPrompt);
  if (!name && !description && !systemPrompt) return undefined;
  const text = [description, systemPrompt].filter(Boolean).join("\n\n");
  return {
    type: "plain_text",
    icon: "bot",
    ...(name ? { label: name } : {}),
    ...(text ? { text } : {}),
  };
}

function parseTranscriptCommandOutput(outputText: string | undefined): {
  output?: string;
  exitCode?: number;
} {
  if (!outputText) return {};
  const exitMatch = /^Command exited with code (-?\d+)\.(?:\r?\n|$)/.exec(outputText);
  const exitCode = exitMatch ? Number(exitMatch[1]) : undefined;
  const commandOutputMatch = /\r?\nCommand output:\r?\n([\s\S]*)$/.exec(outputText);
  if (commandOutputMatch) {
    return { exitCode, output: commandOutputMatch[1] };
  }
  if (exitMatch) {
    const rest = outputText.slice(exitMatch[0].length).trim();
    if (!rest || rest === "No output from the command.") return { exitCode };
    return { exitCode, output: rest };
  }
  return { output: outputText };
}

function stripToolSummary(input: JsonValue): JsonValue {
  if (typeof input === "object" && input !== null && !Array.isArray(input)) {
    const { toolSummary: _summary, ...args } = input;
    return args;
  }
  return input;
}

type SubagentDetailMapper = (
  input: JsonValue,
  outputText?: string,
) => ProviderToolCallDetail | undefined;

const subagentToolDetails: Record<string, SubagentDetailMapper> = {
  invoke_subagent: invokeSubagentPlainTextDetail,
  send_message: sendMessagePlainTextDetail,
  manage_subagents: manageSubagentsPlainTextDetail,
  define_subagent: defineSubagentPlainTextDetail,
};

export function mapTranscriptToolDetail(
  name: string,
  input: JsonValue,
  outputText?: string,
): ProviderToolCallDetail {
  return (
    mapTranscriptDetail(name, input, outputText) ?? {
      type: "unknown",
      input: name.startsWith("mcp_") ? stripToolSummary(input) : input,
      output: outputText ?? null,
    }
  );
}

function mapTranscriptDetail(
  name: string,
  input: JsonValue,
  outputText?: string,
): ProviderToolCallDetail | undefined {
  if (Object.hasOwn(subagentToolDetails, name)) {
    return subagentToolDetails[name](input, outputText);
  }
  switch (name) {
    case "run_command":
      return mapTranscriptShellDetail(input, outputText);
    case "read_file":
      return mapTranscriptReadDetail(input, outputText);
    case "edit_file":
      return mapTranscriptEditDetail(input);
    case "write_file":
      return mapTranscriptWriteDetail(input);
    case "search_web":
      return mapTranscriptSearchDetail(input, outputText);
    default:
      return undefined;
  }
}

function mapTranscriptShellDetail(
  input: JsonValue,
  outputText: string | undefined,
): ProviderToolCallDetail | undefined {
  const parsed = shellInput.safeParse(input).data;
  if (!parsed?.CommandLine) return undefined;
  const { output, exitCode } = parseTranscriptCommandOutput(outputText);
  return { type: "shell", command: parsed.CommandLine, output, exitCode };
}

function mapTranscriptReadDetail(
  input: JsonValue,
  outputText: string | undefined,
): ProviderToolCallDetail | undefined {
  const parsed = fileRead.safeParse(input).data;
  if (!parsed?.Path) return undefined;
  return {
    type: "read",
    filePath: parsed.Path,
    offset: parsed.StartLine,
    limit: readLineLimit(parsed.StartLine, parsed.EndLine),
    ...(outputText !== undefined ? { content: outputText } : {}),
  };
}

function mapTranscriptEditDetail(input: JsonValue): ProviderToolCallDetail | undefined {
  const parsed = fileEdit.safeParse(input).data;
  if (!parsed?.Path) return undefined;
  return {
    type: "edit",
    filePath: parsed.Path,
    oldString: parsed.Target ?? parsed.Edits?.[0]?.Target,
    newString: parsed.Replacement ?? parsed.Edits?.[0]?.Replacement,
  };
}

function mapTranscriptWriteDetail(input: JsonValue): ProviderToolCallDetail | undefined {
  const parsed = fileWrite.safeParse(input).data;
  if (!parsed) return undefined;
  return { type: "write", filePath: parsed.Path, content: parsed.Content };
}

function mapTranscriptSearchDetail(
  input: JsonValue,
  outputText: string | undefined,
): ProviderToolCallDetail | undefined {
  const parsed = webSearch.safeParse(input).data;
  if (!parsed) return undefined;
  return {
    type: "search",
    toolName: "web_search",
    query: parsed.query,
    ...(outputText !== undefined ? { content: outputText } : {}),
  };
}

function readLineLimit(offset: number | undefined, end: number | undefined): number | undefined {
  return offset !== undefined && end !== undefined && end >= offset ? end - offset + 1 : undefined;
}

export const mapToolCallTimeline: NonNullable<AcpTransformer["toolCallTimeline"]> = (call) => {
  if (
    (call.name !== "update_steps" && call.title !== "Run update_steps") ||
    call.status === "failed"
  ) {
    return undefined;
  }
  if (call.status === "pending" || call.status === "in_progress") return { items: [] };
  const todo = mapUpdateStepsTodo(call.input);
  return todo ? { items: [todo] } : undefined;
};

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
  if (name !== undefined && Object.hasOwn(subagentToolDetails, name)) {
    return subagentToolDetails[name](call.input, toolOutputText(call.output));
  }
  if (name === "start_subagent" || name === "swarm") {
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
  const cwd =
    firstString(input, ["Cwd", "WorkingDirectory", "cwd", "workingDir", "working_dir"]) ??
    firstString(output, ["workingDir", "working_dir"]);
  return {
    type: "shell",
    command,
    ...(cwd !== undefined ? { cwd } : {}),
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
  const content = text || output?.content || output?.text;
  return {
    type: "read",
    filePath,
    ...(content ? { content } : {}),
    offset,
    limit: readLineLimit(offset, end),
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
