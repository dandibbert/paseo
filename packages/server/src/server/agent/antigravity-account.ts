import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ProviderLaunch } from "@getpaseo/plugin/server/provider";
import type { MutableDaemonConfigPatch } from "@getpaseo/protocol/messages";
import { terminateProcess } from "@getpaseo/plugin/server";
import { spawnProcess } from "../../utils/spawn.js";

const CALLBACK = "https://antigravity.google/oauth-callback";
const LOGIN_TTL_MS = 5 * 60_000;
const activeProfiles = new Set<string>();

export type AntigravityAuthMethod =
  | "oauth-personal"
  | "oauth-business"
  | "gemini-api-key"
  | "agent-platform";

export async function createAntigravityAccount(input: {
  paseoHome: string;
  label: string;
  method: AntigravityAuthMethod;
  apiKey?: string;
  project?: string;
  location?: string;
  save(patch: MutableDaemonConfigPatch): Promise<unknown>;
}): Promise<string> {
  const label = input.label.trim();
  const acceptsKey = input.method === "gemini-api-key" || input.method === "agent-platform";
  const apiKey = acceptsKey ? input.apiKey?.trim() : undefined;
  const project = input.project?.trim();
  const location = input.location?.trim();
  if (!label) throw new Error("Enter an account name.");
  if (input.method === "gemini-api-key" && !apiKey) throw new Error("Enter a Gemini API key.");
  if (input.method === "oauth-business" || (input.method === "agent-platform" && !apiKey)) {
    if (!project || !location) throw new Error("Enter a Google Cloud project and location.");
  }
  const id = `antigravity-${randomUUID()}`;
  const profile = path.join(input.paseoHome, "antigravity", "profiles", id);
  const data = path.join(profile, "antigravity-cli");
  const keyVariable = input.method === "gemini-api-key" ? "GEMINI_API_KEY" : "GOOGLE_API_KEY";
  await mkdir(data, { recursive: true, mode: 0o700 });
  try {
    await writeFile(
      path.join(data, "settings.json"),
      JSON.stringify({
        auth: { type: input.method },
        gcp: { project, location },
      }),
      { flag: "wx", mode: 0o600 },
    );
    if (apiKey) {
      await writeFile(path.join(profile, "paseo-api-key"), apiKey, { flag: "wx", mode: 0o600 });
    }
    await input.save({
      providers: {
        [id]: {
          extends: "antigravity",
          enabled: true,
          label,
          env: {
            GEMINI_HOME: profile,
            AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
            PASEO_AGY_AUTH_METHOD: input.method,
            PASEO_AGY_API_KEY_ENV: apiKey ? keyVariable : "",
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
        },
      },
    });
  } catch (cause) {
    await rm(profile, { recursive: true, force: true });
    throw new Error("Could not save this Antigravity account.", { cause });
  }
  return id;
}

export async function saveAntigravityAccountApiKey(input: {
  paseoHome: string;
  provider: string;
  config: unknown;
  apiKey: string;
}): Promise<void> {
  const entry = input.config as { extends?: unknown; env?: Record<string, unknown> } | undefined;
  const apiKey = input.apiKey.trim();
  if (!apiKey || ["\r", "\n", "\0"].some((character) => apiKey.includes(character))) {
    throw new Error("Enter a valid API key.");
  }
  const method = entry?.env?.PASEO_AGY_AUTH_METHOD;
  const profile = entry?.env?.GEMINI_HOME;
  const root = path.join(input.paseoHome, "antigravity", "profiles");
  if (
    entry?.extends !== "antigravity" ||
    (method !== "gemini-api-key" && method !== "agent-platform") ||
    !/^antigravity-[\w-]+$/.test(input.provider) ||
    profile !== path.join(root, input.provider)
  ) {
    throw new Error("Choose an isolated Antigravity API key account.");
  }
  try {
    const resolvedRoot = await realpath(root);
    const resolvedProfile = await realpath(profile);
    if (resolvedProfile !== path.join(resolvedRoot, input.provider)) {
      throw new Error("Invalid profile path.");
    }
    const staging = await mkdtemp(path.join(resolvedProfile, ".api-key-"));
    try {
      const filename = path.join(staging, "paseo-api-key");
      await writeFile(filename, apiKey, { flag: "wx", mode: 0o600 });
      await rename(filename, path.join(resolvedProfile, "paseo-api-key"));
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  } catch (cause) {
    throw new Error("Could not save this Antigravity API key.", { cause });
  }
}

interface SignInLink {
  url: string;
  state: string;
}

function parseSignInLink(candidate: string): SignInLink | undefined {
  if (candidate.length > 8192) return;
  const url = URL.parse(candidate);
  if (
    !url ||
    url.origin !== "https://accounts.google.com" ||
    url.username ||
    url.password ||
    url.hash ||
    !["/o/oauth2/auth", "/o/oauth2/v2/auth"].includes(url.pathname)
  )
    return;
  const { searchParams } = url;
  const state = searchParams.get("state");
  if (
    !state ||
    state.length > 512 ||
    /\s/.test(state) ||
    searchParams.getAll("state").length !== 1 ||
    searchParams.getAll("redirect_uri").length !== 1 ||
    searchParams.get("redirect_uri") !== CALLBACK ||
    searchParams.getAll("response_type").length !== 1 ||
    searchParams.get("response_type") !== "code"
  )
    return;
  return { url: url.href, state };
}

function signInResponse(value: string, state: string) {
  const trimmed = value.trim();
  if (/^[\w./~-]{1,2048}$/.test(trimmed)) return trimmed;
  const url = URL.parse(trimmed);
  if (
    !url ||
    url.username ||
    url.password ||
    url.hash ||
    /\s/.test(trimmed) ||
    `${url.origin}${url.pathname}` !== CALLBACK ||
    url.searchParams.getAll("state").length !== 1 ||
    url.searchParams.get("state") !== state ||
    url.searchParams.getAll("code").length !== 1 ||
    !url.searchParams.get("code")
  ) {
    throw new Error("Paste the code or callback URL from the Antigravity sign-in page.");
  }
  return trimmed;
}

interface LoginProcess {
  child: ChildProcess;
  done: Promise<number | null>;
  link: Promise<SignInLink | undefined>;
}

async function runLogin(launch: ProviderLaunch, profile: string): Promise<LoginProcess> {
  const cwd = await mkdtemp(path.join(tmpdir(), "paseo-agy-login-"));
  const {
    DISPLAY: _display,
    WAYLAND_DISPLAY: _wayland,
    BROWSER: _browser,
    ...environment
  } = launch.env;
  try {
    const child = spawnProcess(
      launch.command,
      [...launch.args, "--gemini-dir", profile, "--login"],
      {
        cwd,
        stdio: "pipe",
        env: {
          ...environment,
          GEMINI_HOME: profile,
          AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
          AGY_CLI_DISABLE_AUTO_UPDATE: "true",
          SSH_CONNECTION: "127.0.0.1 0 127.0.0.1 0",
        },
      },
    );
    child.stdin?.on("error", () => {});
    child.stderr?.resume();
    const timer = setTimeout(
      () => void terminateProcess(child).catch(() => undefined),
      LOGIN_TTL_MS,
    );
    timer.unref();
    const done = new Promise<number | null>((resolve) => {
      child.once("error", () => resolve(null));
      child.once("close", resolve);
    }).finally(async () => {
      clearTimeout(timer);
      activeProfiles.delete(profile);
      await rm(cwd, { recursive: true, force: true }).catch(() => undefined);
    });
    const link = readSignInLink(child, done);
    return { child, done, link };
  } catch (error) {
    await rm(cwd, { recursive: true, force: true });
    throw error;
  }
}

function readSignInLink(child: ChildProcess, done: Promise<unknown>) {
  return new Promise<SignInLink | undefined>((resolve) => {
    let pending = "";
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      const lines = (pending + chunk).split("\n");
      pending = (lines.pop() ?? "").slice(-8192);
      for (const line of lines) {
        const link = parseSignInLink(line.trim());
        if (link) resolve(link);
      }
    });
    void done.then(() => resolve(undefined));
  });
}

export class AntigravityAccountLogin {
  private starting = false;
  private flow?: { id: string; process: LoginProcess; state: string; submitted: boolean };

  async start(launch: ProviderLaunch, profilesRoot: string, signal: AbortSignal) {
    const profile = await this.validateProfile(launch, profilesRoot);
    signal.throwIfAborted();
    if (activeProfiles.has(profile) || this.flow || this.starting)
      throw new Error("Antigravity sign-in is already in progress.");
    this.starting = true;
    activeProfiles.add(profile);
    let process: LoginProcess | undefined;
    try {
      process = await runLogin(launch, profile);
      const link = await waitFor(process.link, 12_000, signal);
      if (!link) {
        if ((await process.done) === 0) return { signedIn: true };
        throw new Error("Antigravity could not start Google sign-in.");
      }
      const id = randomUUID();
      this.flow = { id, process, state: link.state, submitted: false };
      const flow = this.flow;
      void process.done.then(() => this.clearAbandonedFlow(flow));
      return { flowId: id, authorizationUrl: link.url };
    } catch (error) {
      if (process) await terminateProcess(process.child).catch(() => undefined);
      else activeProfiles.delete(profile);
      throw error;
    } finally {
      this.starting = false;
    }
  }

  async submit(id: string, value: string, signal: AbortSignal): Promise<void> {
    const flow = this.flow;
    if (!flow || flow.id !== id || flow.submitted) throw new Error("Start Google sign-in again.");
    const { process } = flow;
    const response = signInResponse(value, flow.state);
    flow.submitted = true;
    try {
      process.child.stdin?.end(`${response}\n`);
      if ((await waitFor(process.done, 35_000, signal)) !== 0)
        throw new Error("Google sign-in failed. Start sign-in again.");
    } finally {
      await this.cancel(id);
    }
  }

  async cancel(id?: string): Promise<void> {
    const flow = this.flow;
    if (!flow || (id && id !== flow.id)) return;
    this.flow = undefined;
    await terminateProcess(flow.process.child).catch(() => undefined);
  }

  private clearAbandonedFlow(flow: NonNullable<AntigravityAccountLogin["flow"]>): void {
    if (this.flow === flow && !flow.submitted) this.flow = undefined;
  }

  private async validateProfile(launch: ProviderLaunch, profilesRoot: string): Promise<string> {
    const profile = launch.env.GEMINI_HOME;
    if (!profile || !path.isAbsolute(profile) || !launch.args.includes("acp"))
      throw new Error("Choose an isolated Antigravity account profile.");
    const root = await realpath(profilesRoot);
    const resolved = await realpath(profile);
    if (
      path.dirname(resolved) !== root ||
      launch.args.some((arg) => /^--gemini[-_]dir(?:=|$)|^--login(?:=|$)/.test(arg))
    )
      throw new Error("Open this profile from the host terminal to sign in.");
    const dataDir = loginDataDirectory(launch.args);
    if (!["antigravity-cli", "antigravity-acp"].includes(dataDir))
      throw new Error("Open this profile from the host terminal to sign in.");
    const directory = path.join(resolved, dataDir);
    const filename = path.join(directory, "settings.json");
    if ((await realpath(filename)) !== filename)
      throw new Error("Open this profile from the host terminal to sign in.");
    const raw = await readFile(filename, "utf8");
    const settings: { auth?: { type?: string } } = JSON.parse(raw);
    const method = settings.auth?.type;
    if (method !== "oauth-personal" && method !== "oauth-business")
      throw new Error("This profile uses a different sign-in method.");
    return resolved;
  }
}

function loginDataDirectory(args: readonly string[]): string {
  const index = args.findLastIndex((arg) => /^--app[-_]data[-_]dir(?:=|$)/.test(arg));
  if (index < 0) return "antigravity-cli";
  const argument = args[index]!;
  const separator = argument.indexOf("=");
  return (separator >= 0 ? argument.slice(separator + 1) : args[index + 1]) ?? "";
}

async function waitFor<T>(
  operation: Promise<T>,
  duration: number,
  signal: AbortSignal,
): Promise<T> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(duration)]);
  deadline.throwIfAborted();
  let abort: () => void = () => {};
  const expired = new Promise<never>((_resolve, reject) => {
    abort = () => reject(new Error("Antigravity sign-in stopped or timed out."));
    deadline.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([operation, expired]);
  } finally {
    deadline.removeEventListener("abort", abort);
  }
}
