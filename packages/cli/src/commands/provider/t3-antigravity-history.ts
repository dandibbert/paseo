import { constants } from "node:fs";
import { createHash } from "node:crypto";
import {
  chmod,
  copyFile,
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  realpath,
  rm,
  utimes,
} from "node:fs/promises";
import path from "node:path";
import type { ToolCallTimelineItem, ToolCallDetail } from "@getpaseo/protocol/agent-types";
import { z } from "zod";

const nativeId = /^[\w-]{1,160}$/;
const t3Thread = z.object({ worktreePath: z.string().nullable().optional() });
const transcriptMessage = z.object({ text: z.string(), attachments: z.unknown().optional() });
const t3Attachment = z.object({
  type: z.enum(["file", "image"]),
  id: z.string().regex(/^[a-z0-9_-]{1,128}$/i),
  name: z.string().min(1).max(255),
  mimeType: z
    .string()
    .regex(/^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/i)
    .max(100),
  sizeBytes: z.number().int().positive(),
});
type T3Attachment = z.infer<typeof t3Attachment>;
interface T3TranscriptEntry {
  role: "user" | "assistant";
  text: string;
  timestamp: string;
  attachments?: unknown[];
}
interface T3TranscriptTool {
  timestamp: string;
  item: ToolCallTimelineItem;
}
const t3ProviderThread = z.object({
  driver: z.literal("antigravity"),
  providerInstanceId: z.string().min(1),
  nativeThreadRef: z.object({
    driver: z.literal("antigravity"),
    nativeId: z.string().regex(nativeId),
    strength: z.literal("strong"),
  }),
});

interface T3NativeSession {
  threadId: string;
  instanceId: string;
  sessionId: string;
  cwd: string;
}

export async function readT3AntigravityHistory(filename: string): Promise<{
  sessions: T3NativeSession[];
  skipped: number;
}> {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    db.exec("PRAGMA query_only = ON; PRAGMA trusted_schema = OFF");
    const columns = db
      .prepare("PRAGMA table_info(orchestration_v2_projection_provider_threads)")
      .all();
    if (columns.length === 0) return { sessions: [], skipped: 0 };
    const driverColumn = columns.some(({ name }) => name === "driver") ? "driver" : "provider";
    const rows = db
      .prepare(
        `SELECT t.thread_id, t.payload_json AS thread, p.workspace_root,
                pt.payload_json AS provider_thread
         FROM orchestration_v2_projection_provider_threads pt
         JOIN orchestration_v2_projection_threads t ON t.thread_id = pt.thread_id
         LEFT JOIN projection_projects p ON p.project_id = t.project_id
         WHERE pt.${driverColumn} = 'antigravity' AND pt.owner_node_id IS NULL
           AND t.deleted_at IS NULL
         ORDER BY pt.updated_at DESC, pt.provider_thread_id`,
      )
      .iterate();
    const sessions = new Map<string, T3NativeSession>();
    let skipped = 0;
    for (const row of rows) {
      try {
        if (typeof row.thread_id !== "string") throw new Error("Missing thread ID");
        const thread = t3Thread.parse(JSON.parse(String(row.thread)));
        const providerThread = t3ProviderThread.parse(JSON.parse(String(row.provider_thread)));
        const cwd = thread.worktreePath ?? row.workspace_root;
        if (typeof cwd !== "string" || !path.isAbsolute(cwd))
          throw new Error("Missing working directory");
        const instanceId = providerThread.providerInstanceId;
        const sessionId = providerThread.nativeThreadRef.nativeId;
        const key = JSON.stringify([instanceId, sessionId]);
        if (!sessions.has(key))
          sessions.set(key, { threadId: row.thread_id, instanceId, sessionId, cwd });
      } catch {
        skipped++;
      }
    }
    return { sessions: [...sessions.values()], skipped };
  } finally {
    db.close();
  }
}

export async function readT3AntigravityTranscripts(
  filename: string,
  instances: ReadonlySet<string>,
  importedThreads: ReadonlySet<string>,
) {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    db.exec("PRAGMA query_only = ON; PRAGMA trusted_schema = OFF");
    if (
      !db
        .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = ?")
        .get("orchestration_v2_projection_messages")
    ) {
      return [];
    }
    const threads = db.prepare(
      `SELECT t.thread_id, t.default_provider, t.title, t.payload_json, p.workspace_root
       FROM orchestration_v2_projection_threads t
       LEFT JOIN projection_projects p ON p.project_id = t.project_id
       WHERE t.deleted_at IS NULL
       ORDER BY t.thread_id`,
    );
    const messages = db.prepare(
      `SELECT role, created_at, payload_json FROM orchestration_v2_projection_messages
       WHERE thread_id = ? AND role IN ('user', 'assistant') AND streaming = 0
       ORDER BY created_at DESC, message_id DESC LIMIT 2000`,
    );
    const toolRows = db.prepare("PRAGMA table_info(orchestration_v2_projection_turn_items)").all()
      .length
      ? db.prepare(
          `SELECT turn_item_id, type, status, updated_at, payload_json
           FROM orchestration_v2_projection_turn_items
           WHERE thread_id = ? AND type IN ('command_execution', 'file_change', 'dynamic_tool')
             AND status IN ('completed', 'failed', 'cancelled', 'interrupted')
             AND length(payload_json) <= 262144
           ORDER BY updated_at DESC, ordinal DESC, turn_item_id DESC LIMIT 250`,
        )
      : undefined;
    const transcripts = [];
    for (const row of threads.iterate()) {
      const { thread_id: threadId, default_provider: instanceId } = row;
      if (
        typeof threadId !== "string" ||
        typeof instanceId !== "string" ||
        !instances.has(instanceId) ||
        importedThreads.has(threadId)
      ) {
        continue;
      }
      const workspace = t3Thread.safeParse(parseJson(row.payload_json));
      const cwd = workspace.success ? (workspace.data.worktreePath ?? row.workspace_root) : null;
      if (typeof cwd !== "string" || !path.isAbsolute(cwd)) continue;
      const title = typeof row.title === "string" ? row.title.slice(0, 256) : "";
      let remaining = 512_000;
      const entries: T3TranscriptEntry[] = [];
      for (const message of messages.iterate(threadId)) {
        if (remaining === 0) break;
        const entry = readTranscriptEntry(message, remaining);
        if (!entry) continue;
        remaining -= entry.text.length;
        entries.push(entry);
      }
      if (entries.length) {
        const tools = readTranscriptTools(toolRows?.iterate(threadId), entries.at(-1)!.timestamp);
        transcripts.push({
          cwd,
          instanceId,
          threadId,
          transcript: { title, messages: entries.toReversed(), ...(tools.length ? { tools } : {}) },
        });
      }
    }
    return transcripts;
  } finally {
    db.close();
  }
}

const t3Tool = z.object({
  startedAt: z.string().nullable().optional(),
  title: z.string().nullish(),
  toolName: z.string().nullish(),
  input: z.unknown().optional(),
  output: z.unknown().optional(),
  exitCode: z.number().int().nullish(),
  outputIndicatesFailure: z.boolean().optional(),
  fileName: z.string().optional(),
  diffStr: z.string().optional(),
  oldStr: z.string().optional(),
  newStr: z.string().optional(),
});

function boundedToolValue(value: unknown) {
  const encoded = JSON.stringify(value ?? null);
  return encoded.length <= 8_000
    ? (value ?? null)
    : `${encoded.slice(0, 8_000)}\n[Tool data truncated]`;
}

function transcriptToolDetail(
  type: unknown,
  data: z.infer<typeof t3Tool>,
): { name: string; detail: ToolCallDetail } | undefined {
  switch (type) {
    case "command_execution":
      if (typeof data.input !== "string") return;
      return {
        name: "shell",
        detail: {
          type: "shell",
          command: data.input.slice(0, 4_000),
          output:
            typeof data.output === "string" ? boundedToolText(data.output, 16_000) : undefined,
          exitCode: data.exitCode,
        },
      };
    case "file_change":
      if (!data.fileName) return;
      if (data.diffStr && data.diffStr.length > 24_000) {
        return {
          name: "edit",
          detail: {
            type: "plain_text",
            label: data.fileName.slice(0, 1_024),
            text: "The saved T3 patch exceeded the import size limit.",
          },
        };
      }
      return {
        name: "edit",
        detail: {
          type: "edit",
          filePath: data.fileName.slice(0, 1_024),
          unifiedDiff: data.diffStr,
          oldString: data.oldStr?.slice(0, 8_000),
          newString: data.newStr?.slice(0, 8_000),
        },
      };
    case "dynamic_tool":
      return {
        name: data.toolName?.slice(0, 256) || "tool",
        detail: {
          type: "unknown",
          input: boundedToolValue(data.input),
          output: boundedToolValue(data.output),
        },
      };
    default:
      return undefined;
  }
}

function boundedToolText(value: string, limit: number) {
  if (value.length <= limit) return value;
  return `${value.slice(0, limit)}\n[Tool data truncated]`;
}

function readTranscriptTools(
  rows: Iterable<Record<string, unknown>> | undefined,
  earliest: string,
): T3TranscriptTool[] {
  const tools: T3TranscriptTool[] = [];
  let budget = 256_000;
  for (const row of rows ?? []) {
    if (typeof row.turn_item_id !== "string" || typeof row.updated_at !== "string") continue;
    const parsed = t3Tool.safeParse(parseJson(row.payload_json));
    if (!parsed.success) continue;
    const data = parsed.data;
    const start = Date.parse(data.startedAt ?? row.updated_at);
    if (!Number.isFinite(start)) continue;
    const timestamp = new Date(start).toISOString();
    if (timestamp < earliest) continue;
    const tool = transcriptToolDetail(row.type, data);
    if (!tool) continue;
    const callId = `t3:${createHash("sha256").update(row.turn_item_id).digest("hex")}`;
    const base = { type: "tool_call" as const, callId, ...tool };
    const canceled = row.status === "cancelled" || row.status === "interrupted";
    const failed = row.status === "failed" || data.outputIndicatesFailure || !!data.exitCode;
    const item: ToolCallTimelineItem =
      failed && !canceled
        ? { ...base, status: "failed", error: data.title?.slice(0, 1_024) || "T3 tool failed." }
        : { ...base, status: canceled ? "canceled" : "completed", error: null };
    budget -= JSON.stringify(item).length;
    if (budget < 0) break;
    tools.push({ timestamp, item });
  }
  return tools.toReversed();
}

function readTranscriptEntry(
  message: Record<string, unknown>,
  remaining: number,
): T3TranscriptEntry | undefined {
  const { role, created_at: createdAt } = message;
  const parsed = transcriptMessage.safeParse(parseJson(message.payload_json));
  const timestamp = typeof createdAt === "string" ? Date.parse(createdAt) : Number.NaN;
  if ((role !== "user" && role !== "assistant") || !parsed.success || !Number.isFinite(timestamp))
    return undefined;
  const attachments: unknown[] =
    role === "user" && Array.isArray(parsed.data.attachments) ? parsed.data.attachments : [];
  const text = parsed.data.text.slice(0, Math.min(128_000, remaining));
  if (!text.trim() && attachments.length === 0) return undefined;
  return {
    role,
    text,
    timestamp: new Date(timestamp).toISOString(),
    ...(attachments.length ? { attachments } : {}),
  };
}

export async function indexT3TranscriptAttachments(stateDir: string) {
  const directory = path.join(stateDir, "attachments");
  const files = new Map<string, string[]>();
  if (!(await localEntry(directory))?.isDirectory()) return files;
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const ext = path.extname(entry.name);
    const id = entry.name.slice(0, -ext.length);
    if (!entry.isFile() || !/^\.[a-z0-9]{1,10}$/i.test(ext) || ext === ".part") continue;
    const candidates = files.get(id) ?? [];
    candidates.push(path.join(directory, entry.name));
    files.set(id, candidates);
  }
  return files;
}

export async function readT3TranscriptAttachment(
  files: ReadonlyMap<string, readonly string[]>,
  raw: unknown,
  remainingBytes: number,
): Promise<{ metadata: T3Attachment; bytes: Buffer } | undefined> {
  const parsed = t3Attachment.safeParse(raw);
  if (!parsed.success || parsed.data.sizeBytes > remainingBytes) return;
  const metadata = parsed.data;
  const candidates = files.get(metadata.id);
  if (!candidates || candidates.length !== 1) return;
  const filename = candidates[0]!;
  if (!(await localEntry(filename))?.isFile()) return;
  const flags = constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW);
  const file = await open(filename, flags);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size !== metadata.sizeBytes) return;
    const bytes = Buffer.alloc(info.size);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    return bytesRead === bytes.length ? { metadata, bytes } : undefined;
  } finally {
    await file.close();
  }
}

function parseJson(value: unknown): unknown {
  if (typeof value !== "string") return undefined;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

async function localEntry(filename: string) {
  const info = await lstat(filename).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  return info && (await realpath(filename)) === filename ? info : undefined;
}

async function ensurePrivateDirectory(directory: string) {
  if (!(await localEntry(path.dirname(directory)))?.isDirectory())
    throw new Error("An Antigravity history destination is outside the managed profile.");
  await preserveExisting(() => mkdir(directory, { mode: 0o700 }));
  if (!(await localEntry(directory))?.isDirectory()) {
    throw new Error("An Antigravity history destination is outside the managed profile.");
  }
}

async function preserveExisting(write: () => Promise<unknown>) {
  try {
    await write();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

async function copyHistoryDatabase(source: string, destination: string) {
  const original = await localEntry(source);
  if (!original?.isFile()) return false;
  const existing = await localEntry(destination);
  if (existing) return existing.isFile();
  const staging = await mkdtemp(path.join(path.dirname(destination), ".history-"));
  try {
    const { backup, DatabaseSync } = await import("node:sqlite");
    const snapshot = path.join(staging, "record.db");
    const database = new DatabaseSync(source, { readOnly: true });
    try {
      // A SQLite backup includes committed WAL pages without changing the source database.
      await backup(database, snapshot);
    } finally {
      database.close();
    }
    await chmod(snapshot, 0o600);
    await utimes(snapshot, original.atime, original.mtime);
    await preserveExisting(() => link(snapshot, destination));
    return (await localEntry(destination))?.isFile() ?? false;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function copyBrain(source: string, destination: string) {
  if (!(await localEntry(source))?.isDirectory()) return;
  await ensurePrivateDirectory(destination);
  for (const entry of await readdir(source, { withFileTypes: true })) {
    const file = path.join(source, entry.name);
    const output = path.join(destination, entry.name);
    if (entry.isDirectory()) await copyBrain(file, output);
    else if (entry.isFile() && (await localEntry(file))?.isFile())
      await preserveExisting(() => copyFile(file, output, constants.COPYFILE_EXCL));
  }
}

export async function copyT3AntigravityHistory(source: string, destination: string) {
  const available = new Set<string>();
  if (!(await localEntry(source))?.isDirectory()) return available;
  const sourceConversations = path.join(source, "conversations");
  if (!(await localEntry(sourceConversations))?.isDirectory()) return available;
  if (!(await localEntry(destination))?.isDirectory())
    throw new Error("Choose a managed Antigravity profile for history import.");
  const conversations = path.join(destination, "conversations");
  await ensurePrivateDirectory(conversations);
  await ensurePrivateDirectory(path.join(destination, "brain"));
  for (const filename of await readdir(sourceConversations)) {
    const sessionId = filename.slice(0, -3);
    if (!filename.endsWith(".db") || !nativeId.test(sessionId)) continue;
    if (
      await copyHistoryDatabase(
        path.join(sourceConversations, filename),
        path.join(conversations, filename),
      )
    ) {
      await copyBrain(
        path.join(source, "brain", sessionId),
        path.join(destination, "brain", sessionId),
      );
      available.add(sessionId);
    }
  }
  await copyHistoryDatabase(
    path.join(source, "conversation_summaries.db"),
    path.join(destination, "conversation_summaries.db"),
  );
  return available;
}
