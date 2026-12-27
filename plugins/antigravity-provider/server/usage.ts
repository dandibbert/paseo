import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { z } from "zod";
import { execCommand } from "@getpaseo/plugin/server";
import type { ProviderLaunch } from "@getpaseo/plugin/server/provider";
import {
  hashAccountKey,
  toneFromUsedPct,
  unavailable,
  windowFromUsedPct,
  type UsageSourceRegistration,
} from "@getpaseo/plugin/server/usage";

import { prepareAgyLaunch, profileDataDirectory } from "./launch.js";
import { readProfileUsage } from "./session-records.js";

const input = z.object({ launch: z.string() }).strict();
const response = z.object({
  status: z.string(),
  error: z.string().optional(),
  response: z.string().optional(),
  command: z
    .object({
      name: z.literal("usage"),
      data: z.object({
        groups: z.array(
          z.object({
            name: z.string(),
            buckets: z.array(
              z.object({
                id: z.string().min(1),
                name: z.string(),
                window: z.string().optional(),
                remaining_fraction: z.number().min(0).nullish(),
                reset_time: z.string().nullish(),
                disabled: z.boolean().optional(),
              }),
            ),
          }),
        ),
      }),
    })
    .optional(),
});

const USAGE_FETCH_FAILED_MESSAGE =
  "Antigravity usage command failed or timed out. Check that agy is signed in.";

function readFailedResponse(error: unknown): z.infer<typeof response> {
  const failure = z
    .object({ code: z.number(), killed: z.literal(false), stdout: z.string() })
    .safeParse(error);
  if (!failure.success) throw new Error(USAGE_FETCH_FAILED_MESSAGE);
  let data;
  try {
    data = response.parse(JSON.parse(failure.data.stdout));
  } catch {
    throw new Error(USAGE_FETCH_FAILED_MESSAGE);
  }
  if (data.status === "SUCCESS") throw new Error(USAGE_FETCH_FAILED_MESSAGE);
  return data;
}

function accountKey(launch: ProviderLaunch): string {
  const { env } = launch;
  const profile = profileDataDirectory(launch);
  const home = (process.platform === "win32" ? env.USERPROFILE : env.HOME) || homedir();
  const fileStorage =
    !!profile ||
    env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE === "1" ||
    !!(env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY);
  // Session launches add work-directory and MCP environment variables. The same login
  // must keep one report and one cached result across the host and session views.
  return hashAccountKey(
    JSON.stringify([
      profile ?? env.ANTIGRAVITY_HOME ?? home,
      fileStorage,
      env.GEMINI_API_KEY || null,
      env.GOOGLE_API_KEY || null,
      env.GOOGLE_APPLICATION_CREDENTIALS || null,
      env.GOOGLE_CLOUD_PROJECT || env.GCLOUD_PROJECT || null,
    ]),
  );
}

function formatWindowLabel(name: string, window: string | undefined): string {
  if (window?.trim().toLowerCase() === "5h") return "5h";
  return name.trim().replace(/(?:\s+Limit)?\s+Remaining$/i, "");
}

function shortWindow(window: string): string {
  const trimmed = window.trim();
  const normalized = trimmed.toLowerCase();
  if (normalized === "weekly") return "wk";
  if (normalized === "monthly") return "mo";
  return trimmed;
}

function windowDurationSeconds(window: string | undefined): number | undefined {
  switch (window?.trim().toLowerCase()) {
    case "5h":
      return 5 * 3600;
    case "weekly":
      return 7 * 86400;
    default:
      return undefined;
  }
}

function windowSortKey(window: string | undefined): number {
  const duration = windowDurationSeconds(window);
  if (duration !== undefined) return duration;
  if (window?.trim().toLowerCase() === "monthly") return 30 * 86400;
  return Number.POSITIVE_INFINITY;
}

// agy reports the Unix epoch as the reset time of a window nobody has used yet.
function resetTime(value: string | null | undefined): string | null {
  if (!value || Date.parse(value) <= 0) return null;
  return value;
}

// agy has no subscription quota to report when it signs in with an API key.
function isApiKeySignIn(message: string): boolean {
  return /GEMINI_API_KEY|api[ _-]?key/i.test(message);
}

function formatGroupLabel(name: string): string {
  return name
    .trim()
    .replace(/(?:^|\s+)models$/i, "")
    .trim();
}

function formatShortLabel(groupLabel: string, window: string): string {
  const period = shortWindow(window);
  return groupLabel ? `${groupLabel} ${period}` : period;
}

async function runUsage(launch: ProviderLaunch, commandTimeoutMs?: number) {
  const prepared = await prepareAgyLaunch(launch);
  const acpIndex = prepared.args.indexOf("acp");
  if (acpIndex < 0) throw new Error("Antigravity launch does not contain the acp subcommand");
  const data = profileDataDirectory(prepared);
  // Print mode uses the platform home directory and doesn't accept ACP's directory flags.
  const home = data ? await mkdtemp(path.join(tmpdir(), "paseo-agy-usage-")) : undefined;
  try {
    if (home && data) {
      const gemini = path.join(home, ".gemini");
      await mkdir(gemini, { mode: 0o700 });
      await symlink(data, path.join(gemini, "antigravity-cli"), "junction");
    }
    const result = await execCommand(
      prepared.command,
      [...prepared.args.slice(0, acpIndex), "-p", "/usage", "--output-format", "json"],
      {
        env: { ...prepared.env, ...(home ? { HOME: home, USERPROFILE: home } : {}) },
        cwd: tmpdir(),
        timeout: commandTimeoutMs ?? 18_000,
        maxBuffer: 1024 * 1024,
      },
    );
    return { ok: true as const, stdout: result.stdout };
  } catch (error) {
    // agy can print a structured error before exiting non-zero.
    return { ok: false as const, data: readFailedResponse(error) };
  } finally {
    if (home) await rm(home, { recursive: true, force: true });
  }
}

export class Usage {
  constructor(private readonly options: { commandTimeoutMs?: number } = {}) {}

  private readonly launches = new Map<string, ProviderLaunch>();

  registration(): UsageSourceRegistration {
    return {
      id: "antigravity",
      label: "Antigravity",
      icon: "icon.svg",
      input,
      provider: "antigravity",
      locatorEnvKeys: ["ANTIGRAVITY_HOME"],
      // Each `agy -p /usage` refreshes the quota on Google's backend, and Google publishes no safe
      // polling interval. Google's CLI maintainers ask callers to run it only when the user asks.
      refresh: "manual",
      discover: async (scope) => {
        if (scope.kind === "session" && scope.provider !== "antigravity") return [];
        if (!scope.launch) return [];
        const launch = scope.launch;
        const locator = accountKey(launch);
        this.launches.delete(locator);
        if (this.launches.size >= 512) {
          const oldest = this.launches.keys().next().value;
          if (oldest) this.launches.delete(oldest);
        }
        this.launches.set(locator, launch);
        return [{ key: locator, input: { launch: locator } }];
      },
      fetch: async (value) => {
        const { launch: locator } = input.parse(value);
        const launch = this.launches.get(locator);
        if (!launch) throw new Error("Antigravity launch no longer exists");
        const details = await readProfileUsage(launch).catch(() => []);
        try {
          const outcome = await fetchQuotaWindows(launch, this.options.commandTimeoutMs);
          if (outcome.kind === "api_key") {
            if (details.length > 0) return { status: "available", windows: [], details };
            return unavailable({
              kind: "no_quota",
              detail:
                "Antigravity reports quota only for Google sign-in. API key billing has no subscription quota.",
            });
          }
          const windows = outcome.windows;
          if (windows.length === 0 && details.length === 0)
            return unavailable({ kind: "no_quota", detail: "No usage quota reported by agy" });
          return { status: "available", windows, ...(details.length ? { details } : {}) };
        } catch (error) {
          if (details.length === 0) throw error;
          return {
            status: "available",
            windows: [],
            details: [
              { id: "quota-unavailable", label: "Account quota", value: "Unavailable" },
              ...details,
            ],
          };
        }
      },
    };
  }
}

async function fetchQuotaWindows(launch: ProviderLaunch, commandTimeoutMs?: number) {
  const result = await runUsage(launch, commandTimeoutMs);
  let data: z.infer<typeof response>;
  if (!result.ok) {
    data = result.data;
  } else {
    let output: unknown;
    try {
      output = JSON.parse(result.stdout);
    } catch {
      throw new Error(
        "Antigravity did not return JSON usage data. Check the installed CLI version.",
      );
    }
    const parsed = response.safeParse(output);
    if (!parsed.success) {
      throw new Error(
        "Antigravity could not report usage. Check the CLI version and sign-in for this profile.",
        { cause: parsed.error },
      );
    }
    data = parsed.data;
  }
  if (data.status !== "SUCCESS") {
    const message = data.error || data.response || `agy usage returned ${data.status}`;
    if (isApiKeySignIn(message)) return { kind: "api_key" as const };
    throw new Error(message);
  }
  if (!data.command) throw new Error("agy did not return usage data");
  const groups = data.command.data.groups;
  const includeGroup = groups.length > 1;
  const windows = groups.flatMap((group) => {
    const groupLabel = formatGroupLabel(group.name);
    // agy returns longer windows (weekly) before shorter ones (5h); sort shortest-first
    // within each group to match Codex and Claude usage cards and sidebar summaries.
    const buckets = [...group.buckets].sort((a, b) => {
      const left = windowSortKey(a.window);
      const right = windowSortKey(b.window);
      if (left === right) return 0;
      return left < right ? -1 : 1;
    });
    return buckets.flatMap((bucket) => {
      if (!bucket.disabled && bucket.remaining_fraction == null) return [];
      const used =
        bucket.disabled || bucket.remaining_fraction == null
          ? null
          : // agy can report more than 100% remaining on a weekly bucket.
            Math.max(0, 1 - bucket.remaining_fraction) * 100;
      return [
        windowFromUsedPct({
          id: bucket.id,
          label: [
            groupLabel,
            formatWindowLabel(bucket.name, bucket.window),
            bucket.disabled ? "Disabled" : null,
          ]
            .filter(Boolean)
            .join(" · "),
          shortLabel:
            bucket.window === undefined
              ? undefined
              : formatShortLabel(includeGroup ? groupLabel : "", bucket.window),
          summary: !bucket.disabled && bucket.window === "weekly",
          utilizationPct: used,
          durationSeconds: windowDurationSeconds(bucket.window),
          resetsAt: bucket.disabled ? null : resetTime(bucket.reset_time),
          tone: used === null ? "default" : toneFromUsedPct(used),
        }),
      ];
    });
  });
  return { kind: "windows" as const, windows };
}
