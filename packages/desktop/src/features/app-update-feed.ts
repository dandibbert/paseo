import { readFileSync } from "node:fs";
import path from "node:path";
import { NIGHTLY_RELEASE_TAG } from "@getpaseo/protocol/release-track";
import type { AppReleaseChannel } from "./app-update-rollout.js";

const REPOSITORY = { owner: "getpaseo", repo: "paseo" } as const;

type AppUpdateFeedProvider =
  | { provider: "github"; owner: string; repo: string }
  | { provider: "generic"; url: string };

/** Where an installed app looks for its next update. */
interface AppUpdateFeed {
  /** The electron-updater provider options to read from. */
  provider: AppUpdateFeedProvider;
  /** The electron-updater channel. It names the manifest the app reads, like `nightly-mac.yml`. */
  channel: "latest" | "beta" | "nightly";
  allowPrerelease: boolean;
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

/**
 * Reads `provider: generic` + `url: ...` from the packaged `app-update.yml` when present.
 * Personal/fork builds ship a custom generic feed in `app-update.yml` signed with a separate
 * certificate, so the runtime must not overwrite it with the upstream `getpaseo/paseo` feed.
 */
function readPackagedGenericFeedUrl(configPath: string | undefined): string | null {
  if (!configPath) return null;
  let content: string;
  try {
    content = readFileSync(configPath, "utf8");
  } catch {
    return null;
  }
  let provider: string | null = null;
  let url: string | null = null;
  for (const line of content.split(/\r?\n/u)) {
    const match = /^\s*([A-Za-z0-9_-]+)\s*:\s*(.+?)\s*$/u.exec(line);
    if (!match) continue;
    const key = match[1];
    const value = unquoteYamlScalar(match[2]);
    if (key === "provider") provider = value;
    else if (key === "url") url = value;
  }
  if (provider !== "generic" || !url || !/^https?:\/\//u.test(url)) {
    return null;
  }
  return url;
}

function resolveAppUpdateConfigPath(updater: object, override?: string): string | undefined {
  if (override) return override;
  const appAdapter = Reflect.get(updater, "app");
  if (appAdapter && typeof appAdapter === "object") {
    const adapterPath = Reflect.get(appAdapter, "appUpdateConfigPath");
    if (typeof adapterPath === "string" && adapterPath.length > 0) {
      return adapterPath;
    }
  }
  const resourcesPath = Reflect.get(process, "resourcesPath");
  if (typeof resourcesPath === "string" && resourcesPath.length > 0) {
    return path.join(resourcesPath, "app-update.yml");
  }
  return undefined;
}

/**
 * Stable reads the latest GitHub release, which never includes a prerelease.
 * Nightly reads the manifests on the rolling Nightly release. Neither allows a
 * downgrade, so switching from Nightly to Stable keeps the installed build
 * until a newer Stable ships.
 */
function resolveAppUpdateFeed(
  releaseChannel: AppReleaseChannel,
  packagedGenericUrl: string | null,
): AppUpdateFeed {
  if (packagedGenericUrl) {
    return {
      provider: { provider: "generic", url: packagedGenericUrl },
      // Personal generic feeds publish stable manifests as `latest-*.yml` and
      // prerelease/test manifests as `beta-*.yml`.
      channel: releaseChannel === "nightly" ? "beta" : "latest",
      allowPrerelease: releaseChannel === "nightly",
    };
  }
  if (releaseChannel === "nightly") {
    return {
      provider: {
        provider: "generic",
        url: `https://github.com/${REPOSITORY.owner}/${REPOSITORY.repo}/releases/download/${NIGHTLY_RELEASE_TAG}`,
      },
      channel: "nightly",
      allowPrerelease: false,
    };
  }
  return {
    provider: { provider: "github", ...REPOSITORY },
    channel: "latest",
    allowPrerelease: false,
  };
}

/**
 * Configures an electron-updater instance for `releaseChannel`.
 * Applies properties in the required order: setting `channel` enables
 * downgrades inside electron-updater, so `allowDowngrade = false` must follow.
 */
export function configureAppUpdateFeed(
  updater: {
    setFeedURL(
      options:
        | { provider: "github"; owner: string; repo: string }
        | { provider: "generic"; url: string },
    ): void;
    allowPrerelease: boolean;
    channel: string | null;
    allowDowngrade: boolean;
  },
  releaseChannel: AppReleaseChannel,
  options?: { appUpdateConfigPath?: string },
): void {
  const packagedGenericUrl = readPackagedGenericFeedUrl(
    resolveAppUpdateConfigPath(updater, options?.appUpdateConfigPath),
  );
  const feed = resolveAppUpdateFeed(releaseChannel, packagedGenericUrl);
  updater.setFeedURL(feed.provider);
  // A Nightly build counts as a prerelease, which would make the GitHub reader
  // pick prereleases. Stable reads only the latest release.
  updater.allowPrerelease = feed.allowPrerelease;
  // Setting the channel allows downgrades, so turn them off afterwards.
  updater.channel = feed.channel;
  updater.allowDowngrade = false;
}
