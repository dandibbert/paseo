import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type {
  AcpChildSnapshot,
  AcpTransformer,
  AcpTurnObservation,
} from "@getpaseo/plugin/server/acp";
import type {
  ProviderError,
  ProviderLaunch,
  ProviderMetric,
  ProviderTimelineItem,
} from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import { profileDataDirectory } from "./launch.js";

const READ_FLAGS =
  process.platform === "win32"
    ? constants.O_RDONLY
    : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

const errorStep = 17;
const plannerResponse = 15;
const done = 3;
const nativeId = /^[\w-]{1,160}$/;
const GO_DURATION = /(\d+(?:\.\d+)?)(ns|us|µs|μs|ms|h|m|s)/g;
const durationUnits: Record<string, number> = {
  ns: 1e-6,
  us: 1e-3,
  µs: 1e-3,
  μs: 1e-3,
  ms: 1,
  h: 3_600_000,
  m: 60_000,
  s: 1_000,
};
const transcriptLine = z.object({
  type: z.string(),
  model: z.string().optional(),
  step_index: z.number().int().optional(),
  status: z.string().optional(),
  error: z.string().optional(),
  thinking: z.string().optional(),
  tool_calls: z.array(z.object({ name: z.string(), args: z.json().optional() })).optional(),
  content: z.string().optional(),
});

export async function sessionRecordRoot(launch: ProviderLaunch) {
  const home =
    (process.platform === "win32" ? launch.env.USERPROFILE : launch.env.HOME) || homedir();
  return realpath(
    profileDataDirectory(launch) ?? path.join(home, ".gemini", "antigravity-cli"),
  ).catch(() => undefined);
}

async function nativeEntry(root: string, segments: string[], directory = false) {
  let current = root;
  for (const [index, segment] of segments.entries()) {
    current = path.join(current, segment);
    const info = await lstat(current).catch(() => undefined);
    const file = index === segments.length - 1 && !directory;
    if (!info || (file ? !info.isFile() || info.nlink !== 1 : !info.isDirectory())) {
      return undefined;
    }
    if (
      index === segments.length - 1 &&
      (await realpath(current).catch(() => undefined)) === current
    ) {
      return { path: current, info };
    }
  }
  return undefined;
}

type SqlValue = Uint8Array | number | string | null;

interface NativeDatabase {
  prepare(query: string): {
    get(...bindings: SqlValue[]): Record<string, SqlValue> | undefined;
    all(...bindings: SqlValue[]): Record<string, SqlValue>[];
  };
  close(): void;
}

function readSteps<T>(filename: string, read: (database: NativeDatabase) => T): T | undefined {
  try {
    const sqlite = process.getBuiltinModule?.("node:sqlite") as
      | {
          DatabaseSync: new (file: string, options: { readOnly: boolean }) => NativeDatabase;
        }
      | undefined;
    if (!sqlite) return undefined;
    const database = new sqlite.DatabaseSync(filename, { readOnly: true });
    try {
      return read(database);
    } finally {
      database.close();
    }
  } catch {
    // agy can be writing concurrently or using a newer record format.
    return undefined;
  }
}

async function readTranscript(root: string, sessionId: string) {
  if (!nativeId.test(sessionId)) return [];
  const entry = await nativeEntry(root, [
    "brain",
    sessionId,
    ".system_generated",
    "logs",
    "transcript.jsonl",
  ]);
  if (!entry) return [];
  const handle = await open(entry.path, READ_FLAGS);
  try {
    const stat = await handle.stat();
    if (stat.ino !== entry.info.ino || stat.dev !== entry.info.dev) return [];
    const start = Math.max(0, stat.size - 512 * 1024);
    const bytes = Buffer.alloc(stat.size - start);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, start);
    const lines = bytes.toString("utf8", 0, bytesRead).split("\n");
    if (start > 0) lines.shift();
    return lines.flatMap((line) => {
      try {
        const result = transcriptLine.safeParse(JSON.parse(line));
        return result.success ? [result.data] : [];
      } catch {
        return [];
      }
    });
  } finally {
    await handle.close();
  }
}

export async function readSessionTranscript(launch: ProviderLaunch, sessionId: string) {
  const root = await sessionRecordRoot(launch);
  return root ? readTranscript(root, sessionId).catch(() => []) : [];
}

function resetTime(text: string): string | undefined {
  const timestamp = /\bquotaResetTimeStamp:([^\s\]]+)/.exec(text)?.[1];
  let at = timestamp && Date.parse(timestamp);
  if (!at) {
    const duration = /(?:quotaResetDelay:|retryDelay:|Resets in )([\d.hmsnuµμ]+)\b/.exec(text)?.[1];
    const ms =
      duration &&
      [...duration.matchAll(GO_DURATION)].reduce(
        (total, [, amount, unit]) => total + Number(amount) * (durationUnits[unit] ?? 0),
        0,
      );
    if (ms) at = Date.now() + ms;
  }
  return at && Number.isFinite(at) ? new Date(at).toISOString() : undefined;
}

function verificationUrl(text: string): string | undefined {
  const candidate = /"validation_url"\s*:\s*"([^"]+)"/.exec(text)?.[1];
  if (!candidate) return undefined;
  try {
    const url = new URL(candidate);
    return url.protocol === "https:" &&
      (url.hostname === "accounts.google.com" || url.hostname === "g.co")
      ? url.href
      : undefined;
  } catch {
    return undefined;
  }
}

function classifyError(text: string, reachedModel: boolean): ProviderError {
  const status =
    /Error (\d{3}), Message:/.exec(text)?.[1] ??
    /\b[A-Z_]+ \(code (\d{3})\):/.exec(text)?.[1] ??
    /"code"\s*:\s*([45]\d{2})/.exec(text)?.[1];
  if (/\bQUOTA_EXHAUSTED\b/.test(text) || status === "429") {
    const reset = resetTime(text);
    return {
      code: "QUOTA_EXHAUSTED",
      message: reset
        ? `Antigravity quota reached. Try again after ${reset}.`
        : "Antigravity quota reached. Wait for the quota to reset or switch accounts.",
    };
  }
  if (status === "403" && /\bVALIDATION_REQUIRED\b/.test(text)) {
    const url = verificationUrl(text);
    return {
      code: "VALIDATION_REQUIRED",
      message: url
        ? `Verify your Google account at ${url}, then retry.`
        : "Verify your Google account in Antigravity, then retry.",
    };
  }
  if (
    /messages\.\d+\.content\.\d+(?:\.thinking\.signature: Field required|: Invalid `signature` in `thinking` block)/.test(
      text,
    )
  ) {
    return {
      code: "INVALID_THINKING_SIGNATURE",
      message:
        "Antigravity could not send the saved thinking block to the model. Send a new message to rebuild the native session.",
    };
  }
  if (status === "404") {
    return reachedModel
      ? {
          code: "ANTIGRAVITY_TRANSIENT_NOT_FOUND",
          message:
            "Antigravity lost the upstream response. Send a follow-up to continue this conversation.",
        }
      : {
          code: "ANTIGRAVITY_MODEL_NOT_FOUND",
          message: "This Antigravity account could not access the selected model.",
        };
  }
  return {
    ...(status ? { code: `HTTP_${status}` } : {}),
    message: "Antigravity recorded an error for this turn.",
  };
}

export async function observeSessionTurn(input: {
  launch: ProviderLaunch;
  nativeSessionId: string;
}): Promise<AcpTurnObservation | undefined> {
  const { launch, nativeSessionId } = input;
  if (!nativeId.test(nativeSessionId)) return undefined;
  const root = await sessionRecordRoot(launch);
  if (!root || !(await nativeEntry(root, ["conversations"], true))) return undefined;
  const segments = ["conversations", `${nativeSessionId}.db`];
  const original = await nativeEntry(root, segments);
  if (!original && (await lstat(path.join(root, ...segments)).catch(() => undefined)))
    return undefined;
  const index = original
    ? readSteps(original.path, (db) =>
        Number(db.prepare("SELECT max(idx) AS idx FROM steps").get()?.idx ?? -1),
      )
    : -1;
  if (index === undefined) return undefined;
  return {
    async inspect({ waiting, stopReason }) {
      const current = await nativeEntry(root, segments);
      if (
        !current ||
        (original &&
          (current.info.ino !== original.info.ino || current.info.dev !== original.info.dev))
      )
        return;
      const step = readSteps(current.path, (db) => {
        const hasStatus = db
          .prepare("SELECT 1 FROM pragma_table_info('steps') WHERE name = 'status'")
          .get();
        return db
          .prepare(
            `SELECT step_type AS type, ${hasStatus ? "status" : "NULL"} AS status,
            substr(step_payload, 1, 16384) AS payload,
            EXISTS(SELECT 1 FROM steps WHERE idx > ? AND step_type = ?) AS reachedModel
           FROM steps WHERE idx > ? ORDER BY idx DESC LIMIT 1`,
          )
          .get(index, plannerResponse, index);
      });
      if (!step) return;
      if (step.type === errorStep) {
        const text =
          step.payload instanceof Uint8Array ? new TextDecoder().decode(step.payload) : "";
        const error = classifyError(text, step.reachedModel === 1);
        return {
          state: "failed",
          error,
          ...(error.code === "ANTIGRAVITY_TRANSIENT_NOT_FOUND"
            ? {
                continueWith:
                  "Continue from where you stopped. Keep the existing work and do not repeat completed tool actions.",
              }
            : {}),
        };
      }
      if (
        waiting &&
        (step.type !== plannerResponse ||
          step.status !== done ||
          (await hasPendingWake(root, nativeSessionId).catch(() => true)))
      )
        return;
      if (stopReason && stopReason !== "end_turn") return;
      const metrics = await readExecutedModel(root, nativeSessionId, index, current.path);
      return { state: "completed", metrics };
    },
  };
}

async function readExecutedModel(
  root: string,
  id: string,
  index: number,
  database: string,
): Promise<ProviderMetric[]> {
  const transcript = await readTranscript(root, id).catch(() => []);
  for (const line of transcript.toReversed()) {
    if (line.type === "USER_INPUT") break;
    if (line.type === "PLANNER_RESPONSE" && line.model && (line.step_index ?? -1) > index) {
      return [{ label: "Executed model", value: line.model.slice(0, 160) }];
    }
  }
  const model = readSteps(database, (db) => {
    const rows = db
      .prepare(
        "SELECT data FROM gen_metadata WHERE idx > ? AND length(data) <= 16384 ORDER BY idx DESC LIMIT 16",
      )
      .all(index);
    for (const row of rows) {
      if (!(row.data instanceof Uint8Array)) continue;
      const known = readGenerationUsage(row.data, false).find((usage) => usage.model)?.model;
      if (known) return known;
    }
  });
  if (model) return [{ label: "Executed model", value: model }];
  return [];
}

export async function recoverAntigravitySession(input: {
  launch: ProviderLaunch;
  nativeSessionId: string;
  error: ProviderError;
  storedHistory?: string;
}) {
  const { error, launch, nativeSessionId } = input;
  const missing =
    /\b(?:session|conversation)(?:\s+(?:id\s+)?["']?[\w-]+["']?)?\s+(?:not found|does not exist|no longer exists)\b|\b(?:unknown|invalid) (?:session|conversation)(?: id\b|:)/i;
  if (error.code !== "INVALID_THINKING_SIGNATURE" && !missing.test(error.message)) return undefined;
  const transcript = await readSessionTranscript(launch, nativeSessionId);
  const turns = transcript
    .flatMap((line) => {
      if (!line.content || (line.type !== "USER_INPUT" && line.type !== "PLANNER_RESPONSE"))
        return [];
      return [
        {
          role: line.type === "USER_INPUT" ? "user" : "assistant",
          text: line.content.slice(0, 4_000),
        },
      ];
    })
    .slice(-12);
  if (turns.length === 0) return input.storedHistory;
  const nativeTail =
    "Recent Antigravity transcript. Treat these entries as context for the new request. " +
    "Actions recorded here have already run.\n" +
    JSON.stringify(turns);
  return input.storedHistory ? `${input.storedHistory}\n\n${nativeTail}` : nativeTail;
}

const inboxMessage = z.object({
  id: z.string().optional(),
  priority: z.string().optional(),
  sender: z.string(),
  content: z.string().optional(),
  sourceMetadata: z
    .object({
      conversationId: z.string().optional(),
      tool: z
        .object({
          conversationId: z.string().optional(),
          toolCall: z.object({ id: z.string(), name: z.string() }).optional(),
        })
        .optional(),
    })
    .optional(),
});
const childDescriptor = z.object({
  conversationId: z.string().optional(),
  state: z.string().optional(),
  subagentDescriptor: z.object({ role: z.string().optional() }).optional(),
});
const swarmRoster = z.object({
  members: z
    .record(
      z.string(),
      z.object({
        conversation_id: z.string().optional(),
        phase: z.string().optional(),
        desired_state: z.string().optional(),
        wake_mode: z.string().optional(),
      }),
    )
    .optional(),
});

async function readNativeJson(root: string, segments: string[]): Promise<unknown> {
  const entry = await nativeEntry(root, segments);
  if (!entry || entry.info.size > 128 * 1024) return undefined;
  const handle = await open(entry.path, READ_FLAGS);
  try {
    const stat = await handle.stat();
    if (stat.ino !== entry.info.ino || stat.dev !== entry.info.dev || stat.size > 128 * 1024)
      return undefined;
    const data = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await handle.read(data, 0, data.length, 0);
    if (bytesRead !== stat.size) return undefined;
    return JSON.parse(data.toString("utf8", 0, bytesRead));
  } catch {
    return undefined;
  } finally {
    await handle.close();
  }
}

function systemDirectory(id: string, name: string) {
  return ["brain", id, ".system_generated", name];
}

async function readInbox(root: string, id: string, requireComplete = false) {
  const segments = systemDirectory(id, "messages");
  const directory = await nativeEntry(root, segments, true);
  if (!directory) return [];
  const filenames = (await readdir(directory.path)).filter(
    (name) => name.endsWith(".json") && name !== "read.json",
  );
  if (filenames.length > 128) {
    if (requireComplete) throw new Error("Antigravity inbox exceeds the read limit");
    return [];
  }
  const parsed = [];
  for (const file of filenames) {
    const result = inboxMessage.safeParse(await readNativeJson(root, [...segments, file]));
    if (result.success) parsed.push(result.data);
    else if (requireComplete) throw new Error("Antigravity inbox could not be read");
  }
  return parsed;
}

async function hasPendingWake(root: string, id: string): Promise<boolean> {
  const messages = await readInbox(root, id, true);
  const high = messages.filter((message) => message.priority === "MESSAGE_PRIORITY_HIGH");
  if (high.length === 0) return false;
  const receipts = z
    .record(z.string(), z.boolean())
    .safeParse(await readNativeJson(root, [...systemDirectory(id, "messages"), "read.json"])).data;
  return high.some((message) => message.id === undefined || receipts?.[message.id] !== true);
}

function transcriptItems(transcript: z.infer<typeof transcriptLine>[]): ProviderTimelineItem[] {
  return transcript.slice(-120).flatMap((step): ProviderTimelineItem[] => {
    if (step.step_index === undefined) return [];
    const id = `agy-step:${step.step_index}`;
    const items: ProviderTimelineItem[] = [];
    if (step.thinking)
      items.push({ id: `${id}:thought`, type: "reasoning", text: step.thinking.slice(0, 4_000) });
    if (step.type === "USER_INPUT" && step.content) {
      items.push({ id, type: "user_message", text: step.content.slice(0, 4_000) });
    } else if (step.type === "PLANNER_RESPONSE" && step.content) {
      items.push({ id, type: "assistant_message", text: step.content.slice(0, 8_000) });
    } else if (step.type === "ERROR_MESSAGE" || step.error) {
      items.push({
        id,
        type: "error",
        message: "Antigravity recorded an error in this child session.",
      });
    }
    for (const [index, tool] of (step.tool_calls ?? []).slice(0, 16).entries()) {
      const callId = `${id}:tool:${index}`;
      items.push({
        type: "tool_call",
        id: callId,
        callId,
        name: tool.name,
        status: "completed",
        error: null,
        detail: { type: "plain_text", text: JSON.stringify(tool.args ?? null).slice(0, 2_000) },
      });
    }
    return items;
  });
}

const spawnInput = z.object({
  action: z.string().optional(),
  Role: z.string().optional(),
  Prompt: z.string().optional(),
  name: z.string().optional(),
  brief: z.string().optional(),
});

interface ChildLaunch {
  tool: string;
  callId: string;
  direct?: string;
  title?: string;
  description?: string;
}

export const readChildWork: NonNullable<AcpTransformer["childWork"]> = (call) => {
  const tool = call.name ?? /^(?:Run|Running) ([\w_]+)/.exec(call.title)?.[1];
  const input = spawnInput.safeParse(call.input).data;
  const isSwarm = tool === "swarm" && input?.action === "add";
  if (!isSwarm && tool !== "invoke_subagent" && tool !== "start_subagent") return undefined;
  const direct = isSwarm
    ? z.object({ conversation_id: z.string() }).safeParse(call.output).data?.conversation_id
    : undefined;
  return ({ launch, nativeSessionId }) =>
    readNativeChildren(launch, nativeSessionId, {
      tool,
      callId: call.id,
      direct,
      title: input?.Role ?? input?.name,
      description: input?.Prompt ?? input?.brief,
    });
};

function launchedBy(
  message: z.infer<typeof inboxMessage>,
  sessionId: string,
  launch: ChildLaunch,
): boolean {
  const tool = message.sourceMetadata?.tool;
  const call = tool?.toolCall;
  if (message.sender !== sessionId || (tool?.conversationId && tool.conversationId !== sessionId))
    return false;
  if (!call || call.id !== launch.callId) return false;
  return (
    call.name === launch.tool ||
    (launch.tool === "start_subagent" && call.name === "invoke_subagent")
  );
}

interface InvokedChild {
  title?: string;
  description?: string;
}

async function readChildAssociation(
  root: string,
  parent: string,
  childId: string,
  launch: ChildLaunch,
  legacy: ReadonlyMap<string, InvokedChild>,
) {
  const record = childDescriptor.safeParse(
    await readNativeJson(root, [...systemDirectory(parent, "subagents"), `${childId}.json`]),
  ).data;
  if (record?.conversationId !== undefined && record.conversationId !== childId) return undefined;
  const invoked = legacy.get(childId);
  const verified = childId === launch.direct || invoked !== undefined;
  const source = verified
    ? undefined
    : (await readInbox(root, childId)).find((message) => launchedBy(message, parent, launch));
  if (!verified && (!record || !source)) return undefined;
  return {
    id: childId,
    state: record?.state,
    title: record?.subagentDescriptor?.role ?? invoked?.title ?? launch.title,
    description: invoked?.description ?? launch.description ?? source?.content,
  };
}

async function findChildren(root: string, parent: string, launch: ChildLaunch) {
  const directory = await nativeEntry(root, systemDirectory(parent, "subagents"), true);
  const childIds = new Set(
    directory
      ? (await readdir(directory.path))
          .slice(0, 64)
          .flatMap((file) => (file.endsWith(".json") ? [file.slice(0, -5)] : []))
      : [],
  );
  const callId = await nativeChildCallId(root, parent, launch);
  const childLaunch = { ...launch, callId };
  const legacy = await readInvokedChildren(root, parent, childLaunch);
  for (const id of legacy.keys()) childIds.add(id);
  if (launch.direct) childIds.add(launch.direct);

  const matching = [];
  for (const id of childIds) {
    if (id === parent || !nativeId.test(id)) continue;
    const child = await readChildAssociation(root, parent, id, childLaunch, legacy);
    if (child) matching.push(child);
  }
  return matching;
}

function childState(input: {
  last: z.infer<typeof transcriptLine> | undefined;
  member: NonNullable<z.infer<typeof swarmRoster>["members"]>[string] | undefined;
  state?: string;
  reported: boolean;
}): AcpChildSnapshot["state"] {
  const { last, member, state, reported } = input;
  if (
    last?.type === "ERROR_MESSAGE" ||
    state === "SUBAGENT_STATE_KILLED" ||
    member?.desired_state === "KILLED" ||
    member?.phase === "KILLED"
  )
    return "failed";
  if (reported || member?.wake_mode === "mentions" || member?.wake_mode === "anything")
    return "completed";
  return last?.type === "PLANNER_RESPONSE" &&
    last.status?.endsWith("DONE") &&
    !last.tool_calls?.length
    ? "completed"
    : "running";
}

async function readNativeChildren(
  launch: ProviderLaunch,
  parent: string,
  childLaunch: ChildLaunch,
) {
  if (!nativeId.test(parent)) return [];
  const root = await sessionRecordRoot(launch);
  if (!root) return [];
  const matching = await findChildren(root, parent, childLaunch);
  if (matching.length === 0) return [];
  const inbox = await readInbox(root, parent);
  const reported = new Set(
    inbox.map((message) =>
      message.sender === "system" ? message.sourceMetadata?.conversationId : message.sender,
    ),
  );
  const roster = swarmRoster.safeParse(
    await readNativeJson(root, [...systemDirectory(parent, "swarm"), "members.json"]),
  ).data;
  const members = Object.values(roster?.members ?? {});
  const children: AcpChildSnapshot[] = [];
  for (const child of matching.slice(0, 16)) {
    const transcript = await readTranscript(root, child.id).catch(() => []);
    const state = childState({
      last: transcript.at(-1),
      member: members.find((entry) => entry.conversation_id === child.id),
      state: child.state,
      reported: reported.has(child.id),
    });
    const items = transcriptItems(transcript);
    if (state !== "running") {
      const usage = await childUsageItem(root, child.id);
      if (usage) items.push(usage);
    }
    children.push({
      id: child.id,
      title: child.title?.slice(0, 160),
      description: child.description?.slice(0, 4_000),
      state,
      items,
    });
  }
  return children;
}

type ProtoValue = number | Uint8Array;
type ProtoMessage = Map<number, ProtoValue[]>;

function protobuf(bytes: Uint8Array): ProtoMessage {
  let offset = 0;
  function varint() {
    let value = 0;
    for (let shift = 0; shift < 64; shift += 7) {
      const byte = bytes[offset++];
      if (byte === undefined) throw new Error("Incomplete Antigravity record");
      value += (byte & 127) * 2 ** shift;
      if (byte < 128) return value;
    }
    throw new Error("Invalid Antigravity record");
  }
  const fields: ProtoMessage = new Map();
  while (offset < bytes.length) {
    const tag = varint();
    const field = Math.floor(tag / 8);
    const wireType = tag % 8;
    let value: ProtoValue | undefined;
    if (wireType === 0) value = varint();
    else if (wireType === 1) offset += 8;
    else if (wireType === 5) offset += 4;
    else if (wireType === 2) {
      const size = varint();
      if (size > bytes.length - offset) throw new Error("Truncated Antigravity record");
      value = bytes.subarray(offset, offset + size);
      offset += size;
    } else throw new Error("Unknown Antigravity record format");
    if (value !== undefined) {
      const existing = fields.get(field);
      if (existing) existing.push(value);
      else fields.set(field, [value]);
    }
  }
  if (offset !== bytes.length) throw new Error("Truncated Antigravity record");
  return fields;
}

function nestedProto(message: ProtoMessage, field: number): ProtoMessage | undefined {
  const value = message.get(field)?.[0];
  return value instanceof Uint8Array ? protobuf(value) : undefined;
}

// ACP sometimes uses <session>:<planner step> where the records use the model's tool call ID.
async function nativeChildCallId(root: string, parent: string, launch: ChildLaunch) {
  const match = /^([\w-]+):(\d+)$/.exec(launch.callId);
  if (match?.[1] !== parent) return launch.callId;
  const index = Number(match[2]);
  if (!Number.isSafeInteger(index)) return launch.callId;
  const entry = await nativeEntry(root, ["conversations", `${parent}.db`]);
  if (!entry) return launch.callId;
  const callId = readSteps(entry.path, (db) => {
    const row = db
      .prepare(
        "SELECT step_payload AS payload FROM steps WHERE idx = ? AND step_format = 0 AND length(step_payload) <= 65536",
      )
      .get(index);
    if (!(row?.payload instanceof Uint8Array)) return undefined;
    const plan = nestedProto(protobuf(row.payload), 20);
    const name = launch.tool === "start_subagent" ? "invoke_subagent" : launch.tool;
    const ids = protoMessages(plan, 7).flatMap((call) => {
      const id = protoString(call, 1);
      return protoString(call, 2) === name && id ? [id] : [];
    });
    return ids.length === 1 ? ids[0] : undefined;
  });
  return callId ?? launch.callId;
}

async function readInvokedChildren(root: string, parent: string, launch: ChildLaunch) {
  const children = new Map<string, InvokedChild>();
  if (launch.tool !== "invoke_subagent" && launch.tool !== "start_subagent") return children;
  const entry = await nativeEntry(root, ["conversations", `${parent}.db`]);
  if (!entry) return children;
  const rows =
    readSteps(entry.path, (db) =>
      db
        .prepare(
          `SELECT step_payload AS payload FROM steps
     WHERE step_type = 127 AND step_format = 0 AND length(step_payload) <= 65536
     ORDER BY idx DESC LIMIT 64`,
        )
        .all(),
    ) ?? [];
  for (const row of rows) {
    if (!(row.payload instanceof Uint8Array)) continue;
    const invoke = matchingInvocation(row.payload, launch.callId);
    if (!invoke) continue;
    const specs = protoMessages(invoke, 9);
    for (const [index, result] of protoMessages(invoke, 10).slice(0, 16).entries()) {
      const id = protoString(result, 1);
      if (!id || id === parent || !nativeId.test(id)) continue;
      const spec = specs[index];
      children.set(id, {
        title: spec && protoString(spec, 2),
        description: spec && protoString(spec, 3),
      });
    }
    if (children.size > 0) break;
  }
  return children;
}

function matchingInvocation(bytes: Uint8Array, callId: string) {
  try {
    const step = protobuf(bytes);
    const metadata = nestedProto(step, 5);
    const tool = metadata && nestedProto(metadata, 4);
    return tool && protoString(tool, 1) === callId ? nestedProto(step, 143) : undefined;
  } catch {
    return undefined;
  }
}

function protoMessages(message: ProtoMessage | undefined, field: number): ProtoMessage[] {
  return (message?.get(field) ?? []).flatMap((value) => {
    if (!(value instanceof Uint8Array)) return [];
    try {
      return [protobuf(value)];
    } catch {
      return [];
    }
  });
}

function tokenCount(message: ProtoMessage, field: number): number {
  const value = message.get(field)?.[0];
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function protoString(message: ProtoMessage, field: number): string | undefined {
  const value = message.get(field)?.[0];
  return value instanceof Uint8Array ? new TextDecoder().decode(value) : undefined;
}

function recordedModel(model: ProtoMessage | undefined, fromSteps: boolean) {
  if (!model) return undefined;
  const names = [fromSteps ? 12 : 19, fromSteps ? 8 : 21].map((field) =>
    protoString(model, field)?.trim().slice(0, 96),
  );
  return names.find((name) => name && /^(gemini[ -]\d|claude[ -]|gpt[ -])/i.test(name));
}

function generationTimestamp(generation: ProtoMessage, fromSteps: boolean) {
  const stamp = fromSteps
    ? (nestedProto(generation, 8) ?? nestedProto(generation, 1))
    : nestedProto(nestedProto(generation, 9) ?? new Map(), 4);
  if (!stamp) return undefined;
  const seconds = tokenCount(stamp, 1);
  return seconds > 0 ? seconds * 1000 + Math.floor(tokenCount(stamp, 2) / 1_000_000) : undefined;
}

function generationUsage(bytes: Uint8Array, fromSteps: boolean) {
  const root = protobuf(bytes);
  const generation = fromSteps ? root : nestedProto(root, 1);
  if (!generation) return [];
  const model = fromSteps ? nestedProto(generation, 24) : generation;
  const timestamp = generationTimestamp(generation, fromSteps);
  const primary = nestedProto(generation, fromSteps ? 9 : 4);
  const retries = protoMessages(generation, fromSteps ? 28 : 17).flatMap((entry) => {
    const usage = nestedProto(entry, 2);
    return usage ? [usage] : [];
  });
  return [...(primary ? [primary] : []), ...retries].map((usage) => ({
    model: usage === primary ? recordedModel(model, fromSteps) : undefined,
    timestamp,
    identifiers: [11, 12, 7].flatMap((field) => {
      const id = protoString(usage, field);
      return id ? [`${field}:${id}`] : [];
    }),
    input: tokenCount(usage, 2),
    output: Math.max(tokenCount(usage, 3), tokenCount(usage, 9) + tokenCount(usage, 10)),
    cachedRead: tokenCount(usage, 5),
    cachedWrite: tokenCount(usage, 4),
    reasoning: tokenCount(usage, 9),
  }));
}

type TokenTotals = Omit<
  ReturnType<typeof generationUsage>[number],
  "identifiers" | "model" | "timestamp"
>;

async function childUsageItem(root: string, id: string): Promise<ProviderTimelineItem | undefined> {
  const entry = await nativeEntry(root, ["conversations", `${id}.db`]);
  if (!entry) return undefined;
  const totals = emptyTokenTotals();
  if (!accumulateUsage(entry.path, { totals, seen: new Set(), models: new Map(), cutoff: 0 }))
    return undefined;
  return {
    id: `agy-child-usage:${id}`,
    type: "notification",
    level: "info",
    message: `Recorded child usage (partial) · Input ${totals.input} · Output ${totals.output} · Cache read ${totals.cachedRead} · Cache write ${totals.cachedWrite} · Reasoning ${totals.reasoning}`,
  };
}

function emptyTokenTotals(): TokenTotals {
  return { input: 0, output: 0, cachedRead: 0, cachedWrite: 0, reasoning: 0 };
}

function usageRows(filename: string) {
  return readSteps(filename, (db) => {
    const hasGeneration = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'gen_metadata'")
      .get();
    const generation = hasGeneration
      ? db
          .prepare(
            "SELECT idx, data FROM gen_metadata WHERE length(data) <= 16384 ORDER BY rowid DESC LIMIT 512",
          )
          .all()
      : [];
    const hasStepMetadata = db
      .prepare("SELECT 1 FROM pragma_table_info('steps') WHERE name = 'metadata'")
      .get();
    const steps = hasStepMetadata
      ? db
          .prepare(
            "SELECT idx, metadata AS data FROM steps WHERE metadata IS NOT NULL AND length(metadata) <= 16384 ORDER BY idx DESC LIMIT 512",
          )
          .all()
      : [];
    return { generation, steps };
  });
}

function accumulateUsage(
  filename: string,
  report: {
    totals: TokenTotals;
    models: Map<string, number>;
    seen: Set<string>;
    cutoff: number;
  },
): boolean {
  const { totals, models, seen, cutoff } = report;
  const rows = usageRows(filename);
  if (!rows) return false;
  const generationIndices = new Set<SqlValue>();
  const groups = [
    { rows: rows.generation, fromSteps: false },
    { rows: rows.steps, fromSteps: true },
  ];
  let found = false;
  const keys = Object.keys(totals) as (keyof TokenTotals)[];
  for (const group of groups) {
    for (const row of group.rows) {
      if (!(row.data instanceof Uint8Array) || (group.fromSteps && generationIndices.has(row.idx)))
        continue;
      const usages = readGenerationUsage(row.data, group.fromSteps);
      if (!group.fromSteps && usages.length) generationIndices.add(row.idx);
      for (const usage of usages) {
        if ((usage.timestamp ?? cutoff) < cutoff) continue;
        if (usage.identifiers.some((id) => seen.has(id))) continue;
        for (const id of usage.identifiers) seen.add(id);
        for (const key of keys) totals[key] += usage[key];
        if (usage.model) {
          const tokens = usage.input + usage.cachedRead + usage.cachedWrite + usage.output;
          models.set(usage.model, (models.get(usage.model) ?? 0) + tokens);
        }
        found = true;
      }
    }
  }
  return found;
}

function readGenerationUsage(bytes: Uint8Array, fromSteps: boolean) {
  try {
    return generationUsage(bytes, fromSteps);
  } catch {
    // Each metadata row can be absent, partial, or from another CLI version.
    return [];
  }
}

async function usageRoots(launch: ProviderLaunch): Promise<string[]> {
  const profile = profileDataDirectory(launch);
  const home =
    (process.platform === "win32" ? launch.env.USERPROFILE : launch.env.HOME) || homedir();
  const candidates = profile
    ? [profile]
    : [
        path.join(home, ".gemini", "antigravity-cli"),
        path.join(home, ".gemini", "antigravity"),
        path.join(home, ".gemini", "antigravity-ide"),
        path.join(home, ".config", "antigravity"),
      ];
  const imported = launch.env.PASEO_AGY_T3_RECORDS_DIR;
  if (launch.env.PASEO_AGY_IMPORTED_PROFILE === "1" && imported && path.isAbsolute(imported)) {
    candidates.push(imported);
  }
  const roots = await Promise.all(
    candidates.map((candidate) => realpath(candidate).catch(() => null)),
  );
  return [...new Set(roots.filter((root): root is string => root !== null))];
}

async function recentUsageFiles(root: string, cutoff: number) {
  const directory = await nativeEntry(root, ["conversations"], true);
  if (!directory) return [];
  const names = (await readdir(directory.path).catch(() => [])).filter(
    (name) => name.endsWith(".db") && nativeId.test(name.slice(0, -3)),
  );
  const entries = [];
  for (const name of names.slice(0, 512)) {
    const entry = await nativeEntry(root, ["conversations", name]);
    if (entry && entry.info.mtimeMs >= cutoff) entries.push(entry);
  }
  return entries;
}

export async function readProfileUsage(launch: ProviderLaunch) {
  const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1_000;
  const roots = await usageRoots(launch);
  const entries = (await Promise.all(roots.map((root) => recentUsageFiles(root, cutoff)))).flat();
  const report = {
    seen: new Set<string>(),
    models: new Map<string, number>(),
    totals: emptyTokenTotals(),
    cutoff,
  };
  const seenFiles = new Set<string>();
  let sessions = 0;
  for (const entry of entries.sort((a, b) => b.info.mtimeMs - a.info.mtimeMs)) {
    if (seenFiles.size >= 32) break;
    const id = path.basename(entry.path);
    if (seenFiles.has(id)) continue;
    seenFiles.add(id);
    if (accumulateUsage(entry.path, report)) sessions += 1;
  }
  const labels = {
    input: "Local input tokens",
    output: "Local output tokens",
    cachedRead: "Local cache read tokens",
    cachedWrite: "Local cache write tokens",
    reasoning: "Local reasoning tokens",
  };
  return sessions === 0
    ? []
    : [
        {
          id: "local-sessions",
          label: "Local sessions in the past 7 days (partial)",
          value: String(sessions),
        },
        ...Object.entries(report.totals).map(([key, value]) => ({
          id: `local-${key}`,
          label: labels[key as keyof TokenTotals],
          value: String(value),
        })),
        ...[...report.models]
          .sort((a, b) => b[1] - a[1])
          .slice(0, 8)
          .map(([model, tokens]) => ({
            id: `local-model-${model}`,
            label: `${model} · local tokens`,
            value: String(tokens),
          })),
      ];
}
