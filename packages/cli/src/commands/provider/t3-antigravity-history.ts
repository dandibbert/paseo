import { constants } from "node:fs";
import {
  chmod,
  copyFile,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rm,
  utimes,
} from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

const nativeId = /^[\w-]{1,160}$/;
const t3Thread = z.object({ worktreePath: z.string().nullable().optional() });
const transcriptMessage = z.object({ text: z.string() });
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
      const entries: { role: "user" | "assistant"; text: string; timestamp: string }[] = [];
      for (const message of messages.iterate(threadId)) {
        if (remaining === 0) break;
        const entry = readTranscriptEntry(message, remaining);
        if (!entry) continue;
        remaining -= entry.text.length;
        entries.push(entry);
      }
      if (entries.length) {
        transcripts.push({
          cwd,
          instanceId,
          threadId,
          transcript: { title, messages: entries.toReversed() },
        });
      }
    }
    return transcripts;
  } finally {
    db.close();
  }
}

function readTranscriptEntry(message: Record<string, unknown>, remaining: number) {
  const { role, created_at: createdAt } = message;
  const parsed = transcriptMessage.safeParse(parseJson(message.payload_json));
  const timestamp = typeof createdAt === "string" ? Date.parse(createdAt) : Number.NaN;
  if (
    (role !== "user" && role !== "assistant") ||
    !parsed.success ||
    !parsed.data.text.trim() ||
    !Number.isFinite(timestamp)
  )
    return undefined;
  return {
    role,
    text: parsed.data.text.slice(0, Math.min(128_000, remaining)),
    timestamp: new Date(timestamp).toISOString(),
  } satisfies { role: "user" | "assistant"; text: string; timestamp: string };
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
