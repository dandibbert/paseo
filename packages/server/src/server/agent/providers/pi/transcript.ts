import { z } from "zod";
import {
  getUserMessageText,
  type PiCapturedCustomEntry,
  type PiCapturedUserMessageEntry,
} from "./history-mapper.js";
import { piExtensionHistoryEntries } from "./extensions/index.js";
import type { PiAgentMessage } from "./rpc-types.js";

export interface PiTranscript {
  messages: PiAgentMessage[];
  userEntries: PiCapturedUserMessageEntry[];
  customEntries: PiCapturedCustomEntry[];
}

const text = z.object({ type: z.literal("text"), text: z.string() }).passthrough();
const image = z
  .object({ type: z.literal("image"), data: z.string(), mimeType: z.string() })
  .passthrough();
const content = z.union([z.string(), z.array(z.union([text, image]))]);
const message = z.discriminatedUnion("role", [
  z
    .object({ role: z.literal("system"), content: z.union([z.string(), z.array(text)]).nullish() })
    .passthrough(),
  z.object({ role: z.literal("branchSummary"), summary: z.string() }).passthrough(),
  z.object({ role: z.literal("compactionSummary"), summary: z.string() }).passthrough(),
  z.object({ role: z.literal("user"), content }).passthrough(),
  z
    .object({
      role: z.literal("custom"),
      content,
      customType: z.string().optional(),
      display: z.boolean().optional(),
      details: z.unknown().optional(),
    })
    .passthrough(),
  z
    .object({
      role: z.literal("assistant"),
      content: z.array(
        z.union([
          text,
          z.object({ type: z.literal("thinking"), thinking: z.string() }).passthrough(),
          z
            .object({
              type: z.literal("toolCall"),
              id: z.string(),
              name: z.string(),
              arguments: z.unknown(),
            })
            .passthrough(),
        ]),
      ),
    })
    .passthrough(),
  z
    .object({
      role: z.literal("toolResult"),
      toolCallId: z.string(),
      toolName: z.string(),
      content: z.unknown(),
      isError: z.boolean().optional(),
      details: z.unknown().optional(),
    })
    .passthrough(),
  z
    .object({
      role: z.literal("bashExecution"),
      command: z.string(),
      output: z.string().optional(),
      exitCode: z.number().nullable().optional(),
      cancelled: z.boolean().optional(),
      timestamp: z.number(),
    })
    .passthrough(),
]);
const record = z
  .object({
    type: z.string(),
    id: z.string().optional(),
    parentId: z.string().nullable().optional(),
    message: z.unknown().optional(),
  })
  .passthrough();
const customData = z.record(z.string(), z.unknown());

/** Select the persisted active ancestry, retaining structural links across compaction. */
export function readPiTranscript(contents: string): PiTranscript {
  const records = contents
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => record.parse(JSON.parse(line)));
  const header = records.shift();
  if (header?.type !== "session") throw new Error("Pi transcript is missing its session header");
  const legacy = header.version === 1;
  const branch = legacy ? records : activeBranch(records);
  const result: PiTranscript = { messages: [], userEntries: [], customEntries: [] };
  let after: PiCapturedCustomEntry["after"] = null;
  for (const entry of branch) {
    // Read extension state from the same ancestry as messages, including before compaction.
    if (entry.type === "custom") {
      const captured = captureCustomEntry(entry, after);
      if (captured) result.customEntries.push(captured);
      continue;
    }
    if (entry.type !== "message" && entry.type !== "custom_message") continue;
    const parsed = message.parse(
      entry.type === "custom_message" ? { ...entry, role: "custom" } : entry.message,
    );
    // These native context messages had no display mapping in get_messages replay.
    if (
      parsed.role === "system" ||
      parsed.role === "branchSummary" ||
      parsed.role === "compactionSummary"
    )
      continue;
    result.messages.push(parsed);
    if (parsed.role === "assistant") {
      for (const block of parsed.content) {
        if (block.type === "toolCall") after = { toolCallId: block.id, phase: "call" };
      }
    } else if (parsed.role === "toolResult") {
      after = { toolCallId: parsed.toolCallId, phase: "result" };
    }
    if (parsed.role === "user" && entry.id)
      result.userEntries.push({
        id: entry.id,
        text: getUserMessageText(parsed.content),
      });
  }
  return result;
}

function captureCustomEntry(
  entry: z.infer<typeof record>,
  after: PiCapturedCustomEntry["after"],
): PiCapturedCustomEntry | null {
  const customType = entry.customType;
  if (typeof customType !== "string" || !Object.hasOwn(piExtensionHistoryEntries, customType))
    return null;
  const data = customData.safeParse(entry.data);
  if (!data.success) return null;
  return {
    customType,
    data: Object.fromEntries(
      piExtensionHistoryEntries[customType]!.filter((field) => Object.hasOwn(data.data, field)).map(
        (field) => [field, data.data[field]],
      ),
    ),
    after,
  };
}

function activeBranch(records: z.infer<typeof record>[]): z.infer<typeof record>[] {
  type TreeEntry = z.infer<typeof record> & { id: string; parentId: string | null };
  const byId = new Map<string, TreeEntry>();
  let entry: TreeEntry | undefined;
  for (const [index, row] of records.entries()) {
    const { id, parentId } = row;
    // An automatic title without an ID has no position in the message tree.
    if (!id && row.type === "session_info") continue;
    const previous = records[index - 1];
    const followsIdlessTitle = previous?.type === "session_info" && !previous.id;
    if (
      !id ||
      byId.has(id) ||
      (parentId === undefined && row.type !== "model_change" && !followsIdlessTitle)
    ) {
      throw new Error("Invalid Pi transcript tree entry");
    }
    // After an ID-less title, Pi can append the next entry as a new root.
    entry = { ...row, id, parentId: parentId ?? null };
    byId.set(id, entry);
  }
  const branch: TreeEntry[] = [];
  const seen = new Set<string>();
  while (entry) {
    if (seen.has(entry.id)) throw new Error("Cycle in Pi transcript ancestry");
    seen.add(entry.id);
    branch.push(entry);
    if (entry.parentId === null) break;
    entry = byId.get(entry.parentId);
    if (!entry) throw new Error("Missing Pi transcript ancestor");
  }
  branch.reverse();
  return branch;
}
