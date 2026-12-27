import { isRecord } from "./record.js";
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

interface PiRecord {
  type: string;
  id?: string;
  parentId?: string | null;
  message?: unknown;
  [key: string]: unknown;
}

interface PiTreeRecord extends PiRecord {
  id: string;
  parentId: string | null;
}

function parseRecord(raw: unknown): PiRecord {
  if (!isRecord(raw)) throw new Error("Invalid Pi transcript record");
  if (typeof raw.type !== "string") throw new Error("Invalid Pi transcript record");
  if (raw.id !== undefined && typeof raw.id !== "string") {
    throw new Error("Invalid Pi transcript record");
  }
  if (raw.parentId !== undefined && raw.parentId !== null && typeof raw.parentId !== "string") {
    throw new Error("Invalid Pi transcript record");
  }
  return raw as PiRecord;
}

function isTextBlock(value: unknown): boolean {
  return isRecord(value) && value.type === "text" && typeof value.text === "string";
}

function isUserContent(value: unknown): boolean {
  if (typeof value === "string") return true;
  if (!Array.isArray(value)) return false;
  for (let i = 0; i < value.length; i++) {
    const block = value[i];
    if (!isRecord(block)) return false;
    const type = block.type;
    if (type === "text") {
      if (typeof block.text !== "string") return false;
    } else if (type === "image") {
      if (typeof block.data !== "string" || typeof block.mimeType !== "string") return false;
    } else {
      return false;
    }
  }
  return true;
}

function isAssistantContent(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  for (let i = 0; i < value.length; i++) {
    const block = value[i];
    if (!isRecord(block)) return false;
    const type = block.type;
    if (type === "text") {
      if (typeof block.text !== "string") return false;
    } else if (type === "thinking") {
      if (typeof block.thinking !== "string") return false;
    } else if (type === "toolCall") {
      if (
        typeof block.id !== "string" ||
        typeof block.name !== "string" ||
        block.arguments === undefined
      ) {
        return false;
      }
    } else {
      return false;
    }
  }
  return true;
}

function isToolResultMessage(raw: Record<string, unknown>): boolean {
  return (
    typeof raw.toolCallId === "string" &&
    typeof raw.toolName === "string" &&
    raw.content !== undefined &&
    (raw.isError === undefined || typeof raw.isError === "boolean")
  );
}

function isCustomMessage(raw: Record<string, unknown>): boolean {
  return (
    isUserContent(raw.content) &&
    (raw.customType === undefined || typeof raw.customType === "string") &&
    (raw.display === undefined || typeof raw.display === "boolean")
  );
}

function isBashExecutionMessage(raw: Record<string, unknown>): boolean {
  return (
    typeof raw.command === "string" &&
    (raw.output === undefined || typeof raw.output === "string") &&
    (raw.exitCode === undefined || raw.exitCode === null || Number.isFinite(raw.exitCode)) &&
    (raw.cancelled === undefined || typeof raw.cancelled === "boolean") &&
    Number.isFinite(raw.timestamp)
  );
}

function isSystemContent(content: unknown): boolean {
  if (content === undefined || content === null || typeof content === "string") return true;
  if (!Array.isArray(content)) return false;
  for (let i = 0; i < content.length; i++) {
    if (!isTextBlock(content[i])) return false;
  }
  return true;
}

function parseMessage(raw: unknown): PiAgentMessage | null {
  if (!isRecord(raw)) throw new Error("Invalid Pi transcript message");
  switch (raw.role) {
    case "user":
      if (!isUserContent(raw.content)) throw new Error("Invalid Pi transcript user message");
      return raw as PiAgentMessage;
    case "assistant":
      if (!isAssistantContent(raw.content)) {
        throw new Error("Invalid Pi transcript assistant message");
      }
      return raw as PiAgentMessage;
    case "toolResult":
      if (!isToolResultMessage(raw)) throw new Error("Invalid Pi transcript toolResult message");
      return raw as PiAgentMessage;
    case "custom":
      if (!isCustomMessage(raw)) throw new Error("Invalid Pi transcript custom message");
      return raw as PiAgentMessage;
    case "bashExecution":
      if (!isBashExecutionMessage(raw)) {
        throw new Error("Invalid Pi transcript bashExecution message");
      }
      return raw as PiAgentMessage;
    case "system":
      if (!isSystemContent(raw.content)) throw new Error("Invalid Pi transcript system message");
      // Native context messages have no display mapping in get_messages replay.
      return null;
    case "branchSummary":
    case "compactionSummary":
      if (typeof raw.summary !== "string") {
        throw new Error("Invalid Pi transcript summary message");
      }
      // Native context messages have no display mapping in get_messages replay.
      return null;
    default:
      throw new Error("Invalid Pi transcript message role");
  }
}

function appendMessageEntry(entry: PiRecord, result: PiTranscript): PiAgentMessage | null {
  let candidate: unknown;
  if (entry.type === "custom_message") {
    entry.role = "custom";
    candidate = entry;
  } else {
    candidate = entry.message;
  }
  const parsed = parseMessage(candidate);
  if (parsed === null) return null;
  result.messages.push(parsed);
  if (parsed.role === "user" && entry.id) {
    result.userEntries.push({
      id: entry.id,
      text: getUserMessageText(parsed.content),
    });
  }
  return parsed;
}

function captureCustomEntry(
  entry: PiRecord,
  after: PiCapturedCustomEntry["after"],
): PiCapturedCustomEntry | null {
  const customType = entry.customType;
  if (typeof customType !== "string" || !Object.hasOwn(piExtensionHistoryEntries, customType))
    return null;
  const data = entry.data;
  if (!isRecord(data)) return null;
  return {
    customType,
    data: Object.fromEntries(
      piExtensionHistoryEntries[customType]!.filter((field) => Object.hasOwn(data, field)).map(
        (field) => [field, data[field]],
      ),
    ),
    after,
  };
}

/**
 * Reads one entry of the active ancestry. Extension state is read from the same ancestry as
 * messages, including before compaction, and placed after the tool call or result it follows.
 */
function createBranchReader(result: PiTranscript): (entry: PiRecord) => void {
  let after: PiCapturedCustomEntry["after"] = null;
  return (entry) => {
    if (entry.type === "custom") {
      const captured = captureCustomEntry(entry, after);
      if (captured) result.customEntries.push(captured);
      return;
    }
    if (entry.type !== "message" && entry.type !== "custom_message") return;
    const parsed = appendMessageEntry(entry, result);
    if (parsed?.role === "assistant") {
      for (const block of parsed.content) {
        if (block.type === "toolCall") after = { toolCallId: block.id, phase: "call" };
      }
    } else if (parsed?.role === "toolResult") {
      after = { toolCallId: parsed.toolCallId, phase: "result" };
    }
  };
}

function readLegacyTranscript(records: Iterable<PiRecord>): PiTranscript {
  const result: PiTranscript = { messages: [], userEntries: [], customEntries: [] };
  const read = createBranchReader(result);
  for (const row of records) {
    read(row);
  }
  return result;
}

function collectActiveBranch(
  byId: Map<string, PiTreeRecord | null>,
  tip: PiTreeRecord | undefined,
): PiTreeRecord[] {
  const branch: PiTreeRecord[] = [];
  let entry: PiTreeRecord | undefined = tip;
  while (entry) {
    byId.set(entry.id, null);
    if (entry.type === "message" || entry.type === "custom_message" || entry.type === "custom") {
      branch.push(entry);
    }
    if (entry.parentId === null) break;
    const parent = byId.get(entry.parentId);
    if (parent === null) throw new Error("Cycle in Pi transcript ancestry");
    if (parent === undefined) throw new Error("Missing Pi transcript ancestor");
    entry = parent;
  }
  return branch;
}

function readTreeTranscript(records: Iterable<PiRecord>): PiTranscript {
  const byId = new Map<string, PiTreeRecord | null>();
  let tip: PiTreeRecord | undefined;
  let prevWasIdlessTitle = false;
  for (const row of records) {
    const id = row.id;
    // An automatic title without an ID has no position in the message tree.
    if (!id && row.type === "session_info") {
      prevWasIdlessTitle = true;
      continue;
    }
    const parentId = row.parentId;
    if (
      !id ||
      byId.has(id) ||
      (parentId === undefined && row.type !== "model_change" && !prevWasIdlessTitle)
    ) {
      throw new Error("Invalid Pi transcript tree entry");
    }
    prevWasIdlessTitle = false;
    // After an ID-less title, Pi can append the next entry as a new root.
    if (parentId === undefined) row.parentId = null;
    tip = row as PiTreeRecord;
    byId.set(id, tip);
  }

  const branch = collectActiveBranch(byId, tip);
  const result: PiTranscript = { messages: [], userEntries: [], customEntries: [] };
  const read = createBranchReader(result);
  for (let i = branch.length - 1; i >= 0; i--) {
    read(branch[i]!);
  }
  return result;
}

function* readRecords(contents: string): Generator<PiRecord, void> {
  const len = contents.length;
  let pos = 0;

  while (pos < len) {
    let nl = contents.indexOf("\n", pos);
    if (nl === -1) nl = len;
    const start = pos;
    pos = nl + 1;
    if (start === nl) continue;
    const line = contents.slice(start, nl);
    if (contents.charCodeAt(start) !== 123 && line.trim().length === 0) continue;
    yield parseRecord(JSON.parse(line));
  }
}
export function readPiTranscript(contents: string): PiTranscript {
  const records = readRecords(contents);
  const header = records.next().value;
  if (header?.type !== "session") {
    throw new Error("Pi transcript is missing its session header");
  }

  return header.version === 1 ? readLegacyTranscript(records) : readTreeTranscript(records);
}
