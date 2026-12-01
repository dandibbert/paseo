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
                window: z.string(),
                remaining_fraction: z.number().min(0).max(1).nullish(),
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
      profile ?? home,
      fileStorage,
      env.GEMINI_API_KEY || null,
      env.GOOGLE_API_KEY || null,
      env.GOOGLE_APPLICATION_CREDENTIALS || null,
      env.GOOGLE_CLOUD_PROJECT || env.GCLOUD_PROJECT || null,
    ]),
  );
}

function formatWindowLabel(name: string, window: string): string {
  if (window.trim().toLowerCase() === "5h") return "5h";
  return name.trim().replace(/(?:\s+Limit)?\s+Remaining$/i, "");
}

function shortWindow(window: string): string {
  const trimmed = window.trim();
  const normalized = trimmed.toLowerCase();
  if (normalized === "weekly") return "wk";
  if (normalized === "monthly") return "mo";
  return trimmed;
}

function windowDurationSeconds(window: string): number | undefined {
  switch (window.trim().toLowerCase()) {
    case "5h":
      return 5 * 3600;
    case "weekly":
      return 7 * 86400;
    default:
      return undefined;
  }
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

async function runUsage(launch: ProviderLaunch) {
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
    return await execCommand(
      prepared.command,
      [...prepared.args.slice(0, acpIndex), "--prompt", "/usage", "--output-format", "json"],
      {
        env: { ...prepared.env, ...(home ? { HOME: home, USERPROFILE: home } : {}) },
        cwd: tmpdir(),
        timeout: 18_000,
        maxBuffer: 1024 * 1024,
      },
    );
  } catch {
    throw new Error("Antigravity usage command failed or timed out. Check that agy is signed in.");
  } finally {
    if (home) await rm(home, { recursive: true, force: true });
  }
}

export class Usage {
  private readonly launches = new Map<string, ProviderLaunch>();

  registration(): UsageSourceRegistration {
    return {
      id: "antigravity",
      label: "Antigravity",
      icon: "icon.svg",
      input,
      provider: "antigravity",
      manual: true,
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
          const windows = await fetchQuotaWindows(launch);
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

async function fetchQuotaWindows(launch: ProviderLaunch) {
  const result = await runUsage(launch);
  let output: unknown;
  try {
    output = JSON.parse(result.stdout);
  } catch {
    throw new Error("Antigravity did not return JSON usage data. Check the installed CLI version.");
  }
  const parsed = response.safeParse(output);
  if (!parsed.success || parsed.data.status !== "SUCCESS") {
    throw new Error(
      "Antigravity could not report usage. Check the CLI version and sign-in for this profile.",
    );
  }
  const data = parsed.data;
  if (!data.command) throw new Error("agy did not return usage data");
  const groups = data.command.data.groups;
  const includeGroup = groups.length > 1;
  return groups.flatMap((group) => {
    const groupLabel = formatGroupLabel(group.name);
    return group.buckets.flatMap((bucket) => {
      if (!bucket.disabled && bucket.remaining_fraction == null) return [];
      const used =
        bucket.disabled || bucket.remaining_fraction == null
          ? null
          : (1 - bucket.remaining_fraction) * 100;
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
          shortLabel: formatShortLabel(includeGroup ? groupLabel : "", bucket.window),
          summary: !bucket.disabled && bucket.window === "weekly",
          utilizationPct: used,
          durationSeconds: windowDurationSeconds(bucket.window),
          resetsAt: bucket.disabled ? null : bucket.reset_time,
          tone: used === null ? "default" : toneFromUsedPct(used),
        }),
      ];
    });
  });
}
