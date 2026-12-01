import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { readDaemonInstance } from "@getpaseo/server/daemon-control";
import { editPersistedConfig, readPersistedConfig } from "@getpaseo/server/configuration";
import { z } from "zod";
import type { CommandOptions } from "../../output/index.js";
import { connectToDaemon } from "../../utils/client.js";

const run = promisify(execFile);
const repository = "google-antigravity/antigravity-cli";
const versionPattern = /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/;
const archiveLimit = 192 * 1024 * 1024;
const binaryLimit = 512 * 1024 * 1024;
const releaseSchema = z.object({
  tag_name: z.string().regex(versionPattern),
  assets: z.array(
    z.object({
      name: z.string(),
      size: z.number().int().positive(),
      digest: z.string().nullable().optional(),
    }),
  ),
});

export function antigravityReleaseAsset(
  platform: NodeJS.Platform,
  arch: string,
  musl = false,
): string {
  if (arch !== "arm64" && arch !== "x64") {
    throw new Error(`Antigravity does not publish a CLI for ${platform}/${arch}.`);
  }
  switch (platform) {
    case "linux":
      return `agy_cli_linux_${arch}${musl ? "_musl" : ""}.tar.gz`;
    case "darwin":
      return `agy_cli_mac_${arch}.tar.gz`;
    case "win32":
      return `agy_cli_windows_${arch}.zip`;
    default:
      throw new Error(`Antigravity does not publish a CLI for ${platform}.`);
  }
}

export function selectAntigravityRelease(value: unknown, name: string, requested?: string) {
  const release = releaseSchema.parse(value);
  const version = release.tag_name;
  if (requested && requested !== version)
    throw new Error("Antigravity release version did not match.");
  const asset = release.assets.find((candidate) => candidate.name === name);
  const digest = asset?.digest;
  if (!asset || asset.size > archiveLimit || !digest || !/^sha256:[a-f0-9]{64}$/.test(digest)) {
    throw new Error(`No verified Antigravity release archive is available for ${name}.`);
  }
  return { version, name, size: asset.size, digest: digest.slice(7) };
}

async function getRelease(requested?: string) {
  if (requested && !versionPattern.test(requested))
    throw new Error("Enter a version such as 1.5.20.");
  const glibc = process.report.getReport() as { header?: { glibcVersionRuntime?: string } };
  const name = antigravityReleaseAsset(
    process.platform,
    process.arch,
    !glibc.header?.glibcVersionRuntime,
  );
  const route = requested ? `tags/${encodeURIComponent(requested)}` : "latest";
  const response = await fetch(`https://api.github.com/repos/${repository}/releases/${route}`, {
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`Antigravity release lookup returned HTTP ${response.status}.`);
  return selectAntigravityRelease(await response.json(), name, requested);
}

async function downloadArchive(
  release: Awaited<ReturnType<typeof getRelease>>,
  destination: string,
) {
  const signal = AbortSignal.timeout(5 * 60_000);
  const response = await fetch(
    `https://github.com/${repository}/releases/download/${release.version}/${release.name}`,
    { signal },
  );
  if (!response.ok || !response.body)
    throw new Error(`Antigravity release download returned HTTP ${response.status}.`);
  const hash = createHash("sha256");
  let size = 0;
  await pipeline(
    Readable.fromWeb(response.body),
    async function* (chunks: AsyncIterable<Buffer>) {
      for await (const chunk of chunks) {
        size += chunk.length;
        if (size > release.size)
          throw new Error("Antigravity release exceeded the published size.");
        hash.update(chunk);
        yield chunk;
      }
    },
    createWriteStream(destination, { flags: "wx", mode: 0o600 }),
    { signal },
  );
  if (size !== release.size || hash.digest("hex") !== release.digest) {
    throw new Error("Antigravity release failed SHA-256 verification.");
  }
}

async function extractBinary(archive: string, destination: string): Promise<void> {
  const { stdout } = await run("tar", ["-tf", archive], { timeout: 45_000, maxBuffer: 65_536 });
  const filename = stdout
    .split(/\r?\n/)
    .find((entry) =>
      process.platform === "win32"
        ? /^(?:\.\/)?(?:agy|antigravity)\.exe$/.test(entry)
        : /^(?:\.\/)?(?:agy|antigravity)$/.test(entry),
    );
  if (!filename) throw new Error("The Antigravity archive has no CLI executable.");
  const signal = AbortSignal.timeout(60_000);
  const child = spawn("tar", ["-xOf", archive, filename], {
    stdio: ["ignore", "pipe", "ignore"],
    signal,
    windowsHide: true,
  });
  const closed = new Promise<number | null>((resolve) => {
    child.once("error", () => resolve(null));
    child.once("close", resolve);
  });
  let size = 0;
  try {
    await pipeline(
      child.stdout,
      async function* (chunks: AsyncIterable<Buffer>) {
        for await (const chunk of chunks) {
          size += chunk.length;
          if (size > binaryLimit)
            throw new Error("Antigravity executable exceeded the extraction limit.");
          yield chunk;
        }
      },
      createWriteStream(destination, { flags: "wx", mode: 0o700 }),
      { signal },
    );
    if ((await closed) !== 0 || size === 0) throw new Error("Could not extract Antigravity.");
    await chmod(destination, 0o700);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
}

async function isInstalled(binary: string): Promise<boolean> {
  try {
    const file = await lstat(binary);
    return file.isFile() && file.size > 0;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function installRelease(home: string, release: Awaited<ReturnType<typeof getRelease>>) {
  const name = process.platform === "win32" ? "agy.exe" : "agy";
  const root = path.join(home, "antigravity", "versions");
  const directory = path.join(root, `${release.version}-${release.digest.slice(0, 16)}`);
  const binary = path.join(directory, name);
  if (await isInstalled(binary)) return binary;
  await mkdir(root, { recursive: true, mode: 0o700 });
  const staging = await mkdtemp(path.join(root, ".install-"));
  try {
    const archive = path.join(staging, release.name);
    await downloadArchive(release, archive);
    await extractBinary(archive, path.join(staging, name));
    await rm(archive);
    try {
      await rename(staging, directory);
    } catch (error) {
      // Another install of the same verified artifact may have published it first.
      if (!(await isInstalled(binary))) throw error;
    }
    return binary;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

function releaseCommand(binary: string, previous: unknown): string[] {
  const command = z.array(z.string()).safeParse(previous).data ?? [];
  const acp = command.indexOf("acp");
  return [binary, ...(acp >= 0 ? command.slice(acp) : ["acp"])];
}

function saveLocalSelection(
  home: string,
  provider: string,
  patch: { command: string[]; enabled: boolean; env: Record<string, string> },
): void {
  const providers = readPersistedConfig(home).agents?.providers ?? {};
  const current = providers[provider];
  editPersistedConfig(home, "agents.providers", {
    value: {
      ...providers,
      [provider]: { ...current, ...patch, env: { ...current?.env, ...patch.env } },
    },
  });
}

export async function runInstallAntigravity(
  id: string | undefined,
  options: CommandOptions & { release?: string },
) {
  const provider = id ?? "antigravity";
  const target = options.daemonTarget;
  if (target.kind !== "instance") throw new Error("Install Antigravity on the local daemon host.");
  const { home } = target;
  const instance = await readDaemonInstance(home);
  const client = instance ? await connectToDaemon({ target, instance }) : undefined;
  try {
    const providers = client
      ? (await client.getDaemonConfig()).config.providers
      : readPersistedConfig(home).agents?.providers;
    const previous = z
      .object({
        extends: z.string().optional(),
        enabled: z.boolean().optional(),
        command: z.unknown().optional(),
      })
      .safeParse(providers?.[provider]).data;
    if (provider !== "antigravity" && previous?.extends !== "antigravity") {
      throw new Error("Choose Antigravity or one of its native account profiles.");
    }
    const release = await getRelease(options.release);
    const binary = await installRelease(home, release);
    const patch = {
      command: releaseCommand(binary, previous?.command),
      enabled: previous?.enabled ?? true,
      env: { AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
    };
    if (client) {
      await client.patchDaemonConfig({ providers: { [provider]: patch } });
    } else {
      saveLocalSelection(home, provider, patch);
    }
    return {
      type: "single" as const,
      data: { provider, version: release.version, binary },
      schema: {
        idField: () => provider,
        columns: [],
        renderHuman: () => `Antigravity ${release.version} selected for ${provider}\n${binary}`,
      },
    };
  } finally {
    await client?.close();
  }
}
