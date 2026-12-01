import { createHash } from "node:crypto";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { UploadedFileAttachment } from "@getpaseo/protocol/messages";
import { readDaemonInstance } from "@getpaseo/server/daemon-control";
import { editPersistedConfig, readPersistedConfig } from "@getpaseo/server/configuration";
import { z } from "zod";
import type { CommandOptions } from "../../output/index.js";
import { connectToDaemon } from "../../utils/client.js";
import {
  copyT3AntigravityHistory,
  indexT3TranscriptAttachments,
  readT3AntigravityHistory,
  readT3TranscriptAttachment,
  readT3AntigravityTranscripts,
} from "./t3-antigravity-history.js";

const authMethod = z.enum(["oauth-personal", "oauth-business", "gemini-api-key", "agent-platform"]);
const instanceConfig = z.object({
  enabled: z.boolean().optional(),
  authMethod: authMethod.default("oauth-personal"),
  apiKey: z.unknown().optional(),
  binaryPath: z.string().trim().optional(),
  gcpProject: z.string().trim().optional(),
  gcpLocation: z.string().trim().optional(),
  customModels: z
    .array(
      z.union([
        z.string().trim().min(1),
        z.object({ slug: z.string().trim().min(1), name: z.string().trim().optional() }),
      ]),
    )
    .optional(),
});
const antigravityInstance = z.object({
  displayName: z.string().trim().optional(),
  enabled: z.boolean().optional(),
  config: instanceConfig.default({ authMethod: "oauth-personal" }),
  environment: z
    .array(
      z.object({
        name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
        value: z.unknown().optional(),
        secret: z.unknown().optional(),
      }),
    )
    .default([]),
});
const t3Settings = z.object({
  providerInstances: z.record(z.string(), z.unknown()).optional(),
  providers: z.object({ antigravity: z.unknown().optional() }).optional(),
});

const appDataDir = "antigravity-acp";
const tokenFilename = "antigravity-oauth-token";
const legacyTokenFilename = "acp_token.json";
const t3Redacted = "••••••";
const missingCredentialByMethod = {
  "oauth-personal": "sign-in required",
  "oauth-business": "sign-in required",
  "gemini-api-key": "configure key",
  "agent-platform": "uses Google Cloud sign-in",
} as const;

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

async function readPrivateSource(file: string): Promise<Buffer | undefined> {
  const info = await lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!info) return undefined;
  if (!info.isFile() || info.size > 1024 * 1024) {
    throw new Error("A T3 Antigravity credential is not a supported regular file.");
  }
  return readFile(file);
}

async function t3ApiKey(stateDir: string, instanceId: string, value: unknown) {
  if (typeof value !== "string") return undefined;
  if (value !== t3Redacted) return value.trim() || undefined;
  const parts = [instanceId, "antigravity", "apiKey"].map((segment) =>
    Buffer.from(segment).toString("base64url"),
  );
  const stored = await readPrivateSource(
    path.join(stateDir, "secrets", `provider-config-${parts.join("-")}.bin`),
  );
  return stored?.toString("utf8").trim() || undefined;
}

const managedProfileEnv = new Set([
  "GEMINI_HOME",
  "PASEO_AGY_API_KEY_ENV",
  "PASEO_AGY_IMPORTED_PROFILE",
  "PASEO_AGY_AUTH_METHOD",
  "PASEO_AGY_T3_RECORDS_DIR",
  "AGY_CLI_FORCE_FILE_TOKEN_STORAGE",
  "AGY_ACP_FORCE_FILE_STORAGE",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  "GOOGLE_CLOUD_QUOTA_PROJECT",
  "GOOGLE_GENAI_USE_VERTEXAI",
  "GCLOUD_PROJECT",
  "CLOUDSDK_CORE_PROJECT",
]);

async function t3Environment(
  stateDir: string,
  instanceId: string,
  entries: z.infer<typeof antigravityInstance>["environment"],
) {
  const env: Record<string, string> = {};
  const unresolved: string[] = [];
  for (const entry of entries) {
    const { name, value, secret } = entry;
    if (managedProfileEnv.has(name.toUpperCase())) continue;
    if (secret !== undefined || typeof value !== "string") {
      unresolved.push(name);
    } else if (value === t3Redacted) {
      const parts = [instanceId, name].map((segment) => Buffer.from(segment).toString("base64url"));
      const stored = await readPrivateSource(
        path.join(stateDir, "secrets", `provider-env-${parts.join("-")}.bin`),
      );
      if (stored) env[name] = stored.toString("utf8");
      else unresolved.push(name);
    } else {
      env[name] = value;
    }
  }
  return { env, unresolved };
}

async function t3Token(stateDir: string, instanceId: string) {
  const directory = path.join(stateDir, "providers", "antigravity", hash(instanceId), appDataDir);
  return (
    (await readPrivateSource(path.join(directory, tokenFilename))) ??
    (await readPrivateSource(path.join(directory, legacyTokenFilename)))
  );
}

async function t3ManagedBinary(stateDir: string): Promise<string | undefined> {
  const tools = path.join(
    path.dirname(stateDir),
    "tools",
    "antigravity-acp",
    `${process.platform}-${process.arch}`,
  );
  const active = await readPrivateSource(path.join(tools, "active.json"));
  if (!active) return undefined;
  try {
    const { releaseId } = z
      .object({ releaseId: z.string().regex(/^[a-f0-9]{64}$/) })
      .parse(JSON.parse(active.toString("utf8")));
    const binary = path.join(
      tools,
      "versions",
      releaseId,
      process.platform === "win32" ? "agy.exe" : "antigravity",
    );
    const info = await lstat(binary);
    if (info.isFile() && (process.platform === "win32" || (info.mode & 0o111) !== 0)) return binary;
  } catch {
    // An incomplete managed installation can still use agy from PATH.
  }
  return undefined;
}

type CredentialStatus =
  | "copied"
  | "sign-in required"
  | "configure key"
  | "uses Google Cloud sign-in";
interface ImportedProvider extends Record<string, unknown> {
  extends: "antigravity";
  label: string;
  enabled: boolean;
  command: string[];
  env: Record<string, string>;
  additionalModels?: { id: string; label: string }[];
}

async function prepareProfile(input: {
  stateDir: string;
  profile: string;
  instanceId: string;
  config: z.infer<typeof instanceConfig>;
  environment: Record<string, string>;
}): Promise<CredentialStatus> {
  const { stateDir, profile, instanceId, config } = input;
  const parent = path.dirname(profile);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const existing = await lstat(profile).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  const usesKey = config.authMethod === "gemini-api-key" || config.authMethod === "agent-platform";
  const credentialFile = usesKey ? "paseo-api-key" : path.join(appDataDir, tokenFilename);
  const missingCredential =
    config.authMethod === "agent-platform" && config.apiKey
      ? "configure key"
      : missingCredentialByMethod[config.authMethod];
  if (existing) {
    if (!existing.isDirectory())
      throw new Error("The destination Antigravity profile is not a directory.");
    const stored = await readPrivateSource(path.join(profile, credentialFile));
    return stored?.length ? "copied" : missingCredential;
  }

  const credential = usesKey
    ? await t3ApiKey(stateDir, instanceId, config.apiKey)
    : await t3Token(stateDir, instanceId);
  const staging = await mkdtemp(path.join(parent, ".import-"));
  try {
    const data = path.join(staging, appDataDir);
    await mkdir(data, { mode: 0o700 });
    const gcp = {
      ...(config.gcpProject ? { project: config.gcpProject } : {}),
      ...(config.gcpLocation ? { location: config.gcpLocation } : {}),
    };
    await writeFile(
      path.join(data, "settings.json"),
      JSON.stringify({
        auth: { type: config.authMethod },
        ...(Object.keys(gcp).length ? { gcp } : {}),
      }),
      { mode: 0o600 },
    );
    if (credential?.length) {
      await writeFile(path.join(staging, credentialFile), credential, { mode: 0o600 });
    }
    await writeFile(path.join(staging, "paseo-env.json"), JSON.stringify(input.environment), {
      mode: 0o600,
    });
    await rename(staging, profile);
    return credential?.length ? "copied" : missingCredential;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function readT3Instances(stateDir: string) {
  const settings = await readFile(path.join(stateDir, "settings.json"), "utf8");
  let raw: unknown;
  try {
    raw = JSON.parse(settings);
  } catch {
    throw new Error("T3 settings.json is not valid JSON.");
  }
  const parsed = t3Settings.safeParse(raw);
  if (!parsed.success) throw new Error("T3 settings have an unsupported format.");
  const instances = { ...parsed.data.providerInstances };
  if (
    !Object.hasOwn(instances, "antigravity") &&
    parsed.data.providers?.antigravity !== undefined
  ) {
    instances.antigravity = { driver: "antigravity", config: parsed.data.providers.antigravity };
  }
  return Object.entries(instances).flatMap(([instanceId, value]) => {
    if (
      !value ||
      typeof value !== "object" ||
      !("driver" in value) ||
      value.driver !== "antigravity"
    )
      return [];
    const instance = antigravityInstance.safeParse(value);
    if (!instance.success) throw new Error("A T3 Antigravity instance has unsupported settings.");
    return [[instanceId, instance.data] as const];
  });
}

function providerFromT3(input: {
  instance: z.infer<typeof antigravityInstance>;
  label: string;
  profile: string;
  result: CredentialStatus;
  binary: string;
  records: string;
}): ImportedProvider {
  const { instance, label, profile, result, binary } = input;
  const { config } = instance;
  let keyVariable = "";
  if (config.authMethod === "gemini-api-key") keyVariable = "GEMINI_API_KEY";
  if (config.authMethod === "agent-platform" && result !== "uses Google Cloud sign-in")
    keyVariable = "GOOGLE_API_KEY";
  const models = config.customModels?.map((model) =>
    typeof model === "string"
      ? { id: model, label: model }
      : { id: model.slug, label: model.name || model.slug },
  );
  return {
    extends: "antigravity",
    label,
    enabled:
      instance.enabled !== false &&
      config.enabled !== false &&
      (instance.enabled ?? config.enabled ?? false),
    command: [binary, "acp", "--app-data-dir", appDataDir],
    env: {
      GEMINI_HOME: profile,
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
      PASEO_AGY_API_KEY_ENV: keyVariable,
      PASEO_AGY_IMPORTED_PROFILE: "1",
      PASEO_AGY_AUTH_METHOD: config.authMethod,
      PASEO_AGY_T3_RECORDS_DIR: input.records,
      // Match T3's auth selection when a daemon has unrelated Google credentials in its env.
      GEMINI_API_KEY: "",
      GOOGLE_API_KEY: "",
      GOOGLE_APPLICATION_CREDENTIALS: "",
      GOOGLE_CLOUD_PROJECT: "",
      GOOGLE_CLOUD_LOCATION: "",
      GOOGLE_CLOUD_QUOTA_PROJECT: "",
      GOOGLE_GENAI_USE_VERTEXAI: "",
      GCLOUD_PROJECT: "",
      CLOUDSDK_CORE_PROJECT: "",
    },
    ...(models?.length ? { additionalModels: models } : {}),
  };
}

export async function importT3AntigravityProfiles(input: {
  stateDir: string;
  paseoHome: string;
  existingProviders: object;
}) {
  const { paseoHome, existingProviders } = input;
  const stateDir = await realpath(input.stateDir);
  const instances = await readT3Instances(stateDir);
  const managedBinary = await t3ManagedBinary(stateDir);
  const providers: Record<string, ImportedProvider> = {};
  const profileByInstance = new Map<string, { id: string; profile: string; records: string }>();
  const accounts: {
    id: string;
    label: string;
    profile: string;
    unresolvedEnv?: string[];
    result: CredentialStatus | "already imported";
  }[] = [];
  for (const [instanceId, instance] of instances) {
    const { config, displayName } = instance;
    const id = `antigravity-t3-${hash(JSON.stringify([stateDir, instanceId])).slice(0, 16)}`;
    const label =
      displayName || (instanceId === "antigravity" ? "Antigravity (imported)" : instanceId);
    const profile = path.join(paseoHome, "antigravity", "profiles", id);
    const records = path.join(stateDir, "providers", "antigravity", hash(instanceId), appDataDir);
    profileByInstance.set(instanceId, { id, profile, records });
    if (Object.hasOwn(existingProviders, id)) {
      accounts.push({ id, label, profile, result: "already imported" });
      continue;
    }
    const { env, unresolved } = await t3Environment(stateDir, instanceId, instance.environment);
    const result = await prepareProfile({
      stateDir,
      profile,
      instanceId,
      config,
      environment: env,
    });
    const binary = config.binaryPath || managedBinary || "agy";
    providers[id] = providerFromT3({ instance, label, profile, result, binary, records });
    accounts.push({
      id,
      label,
      profile,
      result,
      ...(unresolved.length ? { unresolvedEnv: unresolved } : {}),
    });
  }
  return { providers, accounts, profileByInstance };
}

export async function runImportT3Antigravity(
  options: CommandOptions & { t3StateDir?: string; withHistory?: boolean },
) {
  const target = options.daemonTarget;
  if (target.kind !== "instance") throw new Error("Import Antigravity on the local daemon host.");
  const stateDir = await realpath(
    path.resolve(
      options.t3StateDir ??
        path.join(process.env.T3CODE_HOME || path.join(homedir(), ".t3"), "userdata"),
    ),
  );
  const { home } = target;
  const instance = await readDaemonInstance(home);
  const client = instance ? await connectToDaemon({ target, instance }) : undefined;
  try {
    if (options.withHistory && !client) {
      throw new Error("Start the local Paseo daemon before importing Antigravity history.");
    }
    const history = options.withHistory
      ? await readT3AntigravityHistory(path.join(stateDir, "statev2.sqlite")).catch((cause) => {
          throw new Error("Could not read T3 history from statev2.sqlite.", { cause });
        })
      : undefined;
    const existing = client
      ? (await client.getDaemonConfig()).config.providers
      : readPersistedConfig(home).agents?.providers;
    const { providers, accounts, profileByInstance } = await importT3AntigravityProfiles({
      stateDir,
      paseoHome: home,
      existingProviders: existing ?? {},
    });
    if (accounts.length === 0)
      throw new Error("No Antigravity instances were found in T3 settings.");
    if (Object.keys(providers).length > 0) {
      if (client) await client.patchDaemonConfig({ providers });
      else {
        const current = readPersistedConfig(home).agents?.providers ?? {};
        editPersistedConfig(home, "agents.providers", { value: { ...providers, ...current } });
      }
    }
    const historyResult =
      client && history
        ? await importHistory(client, profileByInstance, history, stateDir)
        : undefined;
    return {
      type: "single" as const,
      data: { accounts, ...(historyResult ? { history: historyResult } : {}) },
      schema: {
        idField: () => "antigravity",
        columns: [],
        renderHuman: () =>
          [
            ...accounts.map(({ id, label, profile, result, unresolvedEnv }) =>
              [
                `${label} (${id}) — ${result}`,
                `  ${profile}`,
                ...(unresolvedEnv?.length
                  ? [
                      `  Configure these environment variables separately: ${unresolvedEnv.join(", ")}`,
                    ]
                  : []),
              ].join("\n"),
            ),
            ...(historyResult
              ? [
                  `Native history: ${historyResult.imported} imported, ${historyResult.alreadyImported} already imported, ${historyResult.skipped} skipped.`,
                  `T3 transcripts: ${historyResult.transcripts.imported} imported, ${historyResult.transcripts.alreadyImported} already imported, ${historyResult.transcripts.skipped} skipped.`,
                  ...historyResult.issues.map(({ threadId, reason }) => `  ${threadId}: ${reason}`),
                ]
              : []),
          ].join("\n"),
      },
    };
  } finally {
    await client?.close();
  }
}

type MigrationClient = Awaited<ReturnType<typeof connectToDaemon>>;
type MigrationConfig = Awaited<ReturnType<MigrationClient["getDaemonConfig"]>>["config"];
type MigrationProfiles = Awaited<
  ReturnType<typeof importT3AntigravityProfiles>
>["profileByInstance"];

interface HistoryImport {
  client: MigrationClient;
  config: MigrationConfig;
  profiles: MigrationProfiles;
  stateDir: string;
  importedThreads: Set<string>;
}

function resolveHistoryProfile(
  profile: ReturnType<MigrationProfiles["get"]>,
  config: MigrationConfig,
) {
  const entry = profile && config.providers[profile.id];
  const env = entry?.env as Record<string, unknown> | undefined;
  if (
    !profile ||
    entry?.extends !== "antigravity" ||
    entry.enabled === false ||
    env?.GEMINI_HOME !== profile.profile ||
    env.PASEO_AGY_T3_RECORDS_DIR !== profile.records
  )
    return undefined;
  return profile;
}

async function importHistory(
  client: MigrationClient,
  profiles: MigrationProfiles,
  history: Awaited<ReturnType<typeof readT3AntigravityHistory>>,
  stateDir: string,
) {
  const { config } = await client.getDaemonConfig();
  const input = { client, profiles, config, stateDir, importedThreads: new Set<string>() };
  const { existingTranscripts, issues, ...native } = await importNativeHistory(input, history);
  const { issues: transcriptIssues, ...transcripts } = await importTranscriptHistory(input);
  transcripts.alreadyImported += existingTranscripts;
  return { ...native, transcripts, issues: [...issues, ...transcriptIssues] };
}

async function importNativeHistory(
  { client, profiles, config, stateDir, importedThreads }: HistoryImport,
  history: Awaited<ReturnType<typeof readT3AntigravityHistory>>,
) {
  const available = new Map<string, Set<string>>();
  const result = {
    imported: 0,
    alreadyImported: 0,
    skipped: history.skipped,
    issues: [] as { threadId: string; reason: string }[],
    existingTranscripts: 0,
  };
  for (const { instanceId, sessionId, threadId, cwd } of history.sessions) {
    const profile = resolveHistoryProfile(profiles.get(instanceId), config);
    const skip = (reason: string) => {
      result.issues.push({ threadId, reason });
      result.skipped++;
    };
    if (!profile) {
      skip("Enable the matching native account to import the AGY session.");
      continue;
    }
    try {
      const labels = {
        "t3.threadId": threadId,
        "t3.nativeSession": `${profile.id}/${sessionId}`,
      };
      const existing = await client.fetchAgents({
        filter: {
          labels: { "t3.nativeSession": labels["t3.nativeSession"] },
          includeArchived: true,
        },
      });
      if (existing.entries.length > 0) {
        result.alreadyImported++;
        importedThreads.add(threadId);
        continue;
      }
      const existingTranscript = await client.fetchAgents({
        filter: {
          labels: { "t3.transcriptId": transcriptImportId(stateDir, threadId) },
          includeArchived: true,
        },
      });
      if (existingTranscript.entries.length > 0) {
        result.existingTranscripts++;
        importedThreads.add(threadId);
        continue;
      }
      let sessions = available.get(instanceId);
      if (!sessions) {
        sessions = await copyT3AntigravityHistory(
          profile.records,
          path.join(profile.profile, appDataDir),
        );
        available.set(instanceId, sessions);
      }
      if (!sessions.has(sessionId)) {
        skip("The original AGY session file is unavailable.");
        continue;
      }
      if (!(await stat(cwd).catch(() => undefined))?.isDirectory()) {
        skip("The original working directory is unavailable.");
        continue;
      }
      const providerHandleId = `plugin:${JSON.stringify({ version: 1, data: { sessionId } })}`;
      await client.importAgent({
        providerId: profile.id,
        providerHandleId,
        cwd,
        labels,
      });
      result.imported++;
      importedThreads.add(threadId);
    } catch (error) {
      if (
        error instanceof Error &&
        error.message.startsWith("Provider session is already imported:")
      ) {
        result.alreadyImported++;
        importedThreads.add(threadId);
      } else {
        skip("Could not copy or load the AGY session. Check the profile and sign-in.");
      }
    }
  }
  return result;
}

async function importTranscriptHistory({
  client,
  profiles,
  config,
  stateDir,
  importedThreads,
}: HistoryImport) {
  const result = {
    imported: 0,
    alreadyImported: 0,
    skipped: 0,
    issues: [] as { threadId: string; reason: string }[],
  };
  const transcripts = await readT3AntigravityTranscripts(
    path.join(stateDir, "statev2.sqlite"),
    new Set(profiles.keys()),
    importedThreads,
  );
  const features = client.getLastServerInfoMessage()?.features;
  let sourceFiles: Awaited<ReturnType<typeof indexT3TranscriptAttachments>> | undefined;
  for (const { threadId, instanceId, cwd, transcript } of transcripts) {
    const profile = resolveHistoryProfile(profiles.get(instanceId), config);
    const skip = (reason: string) => {
      result.skipped++;
      result.issues.push({ threadId, reason });
    };
    if (!profile) {
      skip("Enable the matching native account to import the T3 transcript.");
      continue;
    }
    if (!(await stat(cwd).catch(() => undefined))?.isDirectory()) {
      skip("The T3 transcript's working directory is unavailable.");
      continue;
    }
    try {
      const providerHandleId = transcriptImportId(stateDir, threadId);
      const existing = await client.fetchAgents({
        filter: { labels: { "t3.transcriptId": providerHandleId }, includeArchived: true },
      });
      if (existing.entries.length > 0) {
        result.alreadyImported++;
        continue;
      }
      if (!features?.antigravityTranscriptImport) {
        skip("Update the Paseo daemon to import T3 transcripts.");
        continue;
      }
      const hasAttachments = transcript.messages.some((message) => message.attachments?.length);
      // COMPAT(antigravityTranscriptDetails): added after v0.18.2, remove after 2027-06-01.
      if ((hasAttachments || transcript.tools?.length) && !features.antigravityTranscriptDetails) {
        skip("Update the Paseo daemon to import T3 transcript attachments and tool history.");
        continue;
      }
      if (hasAttachments) {
        sourceFiles ??= await indexT3TranscriptAttachments(stateDir).catch(() => new Map());
      }
      const { messages, skippedAttachments } = await uploadTranscriptAttachments(
        client,
        transcript.messages,
        sourceFiles,
      );
      if (skippedAttachments > 0) {
        result.issues.push({
          threadId,
          reason: `${skippedAttachments} T3 transcript attachments were unavailable or exceeded the import limits.`,
        });
      }
      if (messages.length === 0) {
        skip("The transcript has no saved text or readable attachments.");
        continue;
      }
      await client.importAgent({
        providerId: profile.id,
        providerHandleId,
        cwd,
        labels: { "t3.threadId": threadId },
        antigravityTranscript: { ...transcript, messages },
      });
      result.imported++;
    } catch (error) {
      if (
        error instanceof Error &&
        error.message.startsWith("Provider session is already imported:")
      ) {
        result.alreadyImported++;
      } else {
        skip(
          "Could not start a native AGY conversation for the T3 transcript. Check the account and daemon version.",
        );
      }
    }
  }
  return result;
}

async function uploadTranscriptAttachments(
  client: Pick<MigrationClient, "uploadFile">,
  messages: Awaited<
    ReturnType<typeof readT3AntigravityTranscripts>
  >[number]["transcript"]["messages"],
  sourceFiles: Awaited<ReturnType<typeof indexT3TranscriptAttachments>> | undefined,
) {
  let remainingBytes = 50 * 1024 * 1024;
  let skippedAttachments = 0;
  const result = [];
  for (const { attachments, ...message } of messages) {
    const uploaded: UploadedFileAttachment[] = [];
    for (const raw of (attachments ?? []).slice(0, 32)) {
      const source =
        sourceFiles &&
        (await readT3TranscriptAttachment(sourceFiles, raw, remainingBytes).catch(() => undefined));
      if (!source) continue;
      const { metadata, bytes } = source;
      const { file } = await client.uploadFile({
        fileName: metadata.name,
        mimeType: metadata.mimeType,
        bytes,
      });
      if (!file) continue;
      remainingBytes -= bytes.length;
      uploaded.push({
        ...file,
        ...(metadata.type === "image" && metadata.mimeType.toLowerCase().startsWith("image/")
          ? { role: "image" }
          : {}),
      });
    }
    skippedAttachments += (attachments?.length ?? 0) - uploaded.length;
    if (message.text.trim() || uploaded.length) {
      result.push({
        ...message,
        text: message.text || " ",
        ...(uploaded.length ? { attachments: uploaded } : {}),
      });
    }
  }
  return { messages: result, skippedAttachments };
}

function transcriptImportId(stateDir: string, threadId: string) {
  return `t3-transcript:${hash(JSON.stringify([stateDir, threadId]))}`;
}
