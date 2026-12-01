import { constants } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { AcpTransformer } from "@getpaseo/plugin/server/acp";
import type { ProviderLaunch } from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import { geminiDirectory, profileDataDirectory } from "./launch.js";

const manifestEntry = z.object({
  path: z.string(),
  include_only: z.array(z.string()).nullish(),
  exclude: z.array(z.string()).nullish(),
});
const manifest = z.object({
  entries: z.array(manifestEntry).nullish(),
  inherits: z.array(manifestEntry).nullish(),
});
const pluginManifest = z.object({
  $schema: z.string().optional(),
  skills: z.union([z.string(), z.array(z.string())]).optional(),
});
const pluginPreferences = z.object({
  plugins: z.record(z.string(), z.object({ enabled: z.boolean().optional() })).optional(),
});
const pluginManifestNames = [
  ".antigravity-plugin/plugin.json",
  ".gemini-plugin/plugin.json",
  "plugin.json",
];
type SkillFilter = z.infer<typeof manifestEntry>;
const flags =
  process.platform === "win32"
    ? constants.O_RDONLY
    : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

interface SkillRoot {
  directory: string;
  boundary: string;
  scope: "project" | "user";
  source: string;
  filters: SkillFilter[];
}

interface SkillFile {
  name: string;
  description: string;
  path: string;
  scope: SkillRoot["scope"];
  source: string;
  enabled: boolean;
  previewSupported: boolean;
}

function inside(root: string, file: string) {
  const relative = path.relative(root, file);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function readSkillFile(file: string, limit: number, preview = false) {
  const entry = await lstat(file);
  if (!entry.isFile() || entry.nlink !== 1 || (preview && entry.size > limit)) return undefined;
  const handle = await open(file, flags);
  try {
    const info = await handle.stat();
    if (info.dev !== entry.dev || info.ino !== entry.ino || (await realpath(file)) !== file)
      return undefined;
    const bytes = Buffer.alloc(Math.min(info.size, limit));
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    const content = bytes.toString("utf8", 0, bytesRead);
    return content.includes("\0") ? undefined : content;
  } finally {
    await handle.close();
  }
}

async function skillFiles(root: SkillRoot, signal: AbortSignal) {
  const rootPath = await realpath(root.directory).catch(() => undefined);
  if (!rootPath || !inside(root.boundary, rootPath)) return [];
  if (path.basename(rootPath).toLowerCase() === "skill.md") return [rootPath];
  const files: string[] = [];
  let entries = 0;
  async function scan(directory: string, depth: number): Promise<void> {
    const stream = await opendir(directory).catch(() => undefined);
    if (!stream) return;
    for await (const entry of stream) {
      signal.throwIfAborted();
      if (++entries > 240 || files.length >= 64) break;
      const candidate = path.join(directory, entry.name);
      if (entry.name.toLowerCase() === "skill.md") {
        files.push(candidate);
      } else if (depth < 2 && (entry.isDirectory() || entry.isSymbolicLink())) {
        const target = await realpath(candidate).catch(() => undefined);
        if (target && inside(root.boundary, target)) await scan(target, depth + 1);
      }
    }
  }
  await scan(rootPath, 0);
  return files.toSorted();
}

function headerValue(header: string, field: string) {
  const value = new RegExp(`^${field}:\\s*([^\\r\\n]+)`, "m").exec(header)?.[1]?.trim();
  return value?.replace(/^(["'])(.*)\1$/, "$2");
}

async function describeSkill(file: string, root: SkillRoot): Promise<SkillFile | undefined> {
  const resolved = await realpath(file).catch(() => undefined);
  if (
    !resolved ||
    !inside(root.boundary, resolved) ||
    path.basename(resolved).toLowerCase() !== "skill.md"
  )
    return;
  const text = await readSkillFile(resolved, 8192).catch(() => undefined);
  if (!text) return;
  const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)?.[1] ?? "";
  const name = headerValue(header, "name") || path.basename(path.dirname(file));
  if (!/^[\w.:-]{1,128}$/.test(name)) return;
  const enabled = root.filters.every(
    (filter) =>
      (!filter.include_only || filter.include_only.includes(name)) &&
      !filter.exclude?.includes(name),
  );
  return {
    name,
    description: headerValue(header, "description")?.slice(0, 1024) ?? "",
    path: resolved,
    scope: root.scope,
    source: root.source,
    enabled,
    previewSupported: true,
  };
}

async function addManifestRoots(input: {
  file: string;
  base: string;
  boundary: string;
  scope: SkillRoot["scope"];
  roots: SkillRoot[];
  visited: Set<string>;
  filters: SkillFilter[];
  depth: number;
  budget: { manifests: number };
  signal: AbortSignal;
}): Promise<void> {
  input.signal.throwIfAborted();
  if (input.depth > 4 || input.roots.length >= 32 || input.budget.manifests-- <= 0) return;
  const file = await realpath(input.file).catch(() => undefined);
  if (!file || !inside(input.boundary, file) || input.visited.has(file)) return;
  const branch = new Set(input.visited).add(file);
  const config = await readSkillFile(file, 65_536, true)
    .then((text) => (text ? manifest.safeParse(JSON.parse(text)).data : undefined))
    .catch(() => undefined);
  if (!config) return;
  for (const entry of (config.entries ?? []).slice(0, 24)) {
    if (input.roots.length >= 32) break;
    input.roots.push({
      directory: path.resolve(input.base, entry.path),
      boundary: input.boundary,
      scope: input.scope,
      source: "skills.json",
      filters: [...input.filters, entry],
    });
  }
  for (const entry of (config.inherits ?? []).slice(0, 12)) {
    const configPath = path.resolve(input.base, entry.path);
    await addManifestRoots({
      ...input,
      file: configPath,
      base: path.dirname(configPath),
      visited: branch,
      depth: input.depth + 1,
      filters: [...input.filters, entry],
    });
  }
}

async function readSkillJson(filename: string): Promise<unknown> {
  try {
    const source = await readSkillFile(filename, 65_536, true);
    return source ? JSON.parse(source.replace(/^\uFEFF/, "")) : undefined;
  } catch {
    return undefined;
  }
}

async function readPluginRoots(directory: string): Promise<string[]> {
  for (const name of pluginManifestNames) {
    const file = path.join(directory, name);
    if (!(await lstat(file).catch(() => undefined))?.isFile()) continue;
    const result = pluginManifest.safeParse(await readSkillJson(file));
    if (!result.success) return [];
    const { skills, $schema } = result.data;
    const extra = $schema?.startsWith("https://agent-plugins.org/schemas/") ? [] : (skills ?? []);
    return ["skills", ...[extra].flat().slice(0, 8)];
  }
  return [];
}

async function addPluginRoots(profile: string, roots: SkillRoot[], signal: AbortSignal) {
  const config = path.join(profile, "config");
  const stream = await opendir(path.join(config, "plugins")).catch(() => undefined);
  if (!stream) return;
  const preferences = pluginPreferences.safeParse(
    await readSkillJson(path.join(config, "config.json")),
  ).data;
  let visited = 0;
  for await (const entry of stream) {
    signal.throwIfAborted();
    if (++visited > 48 || roots.length >= 48) break;
    if (preferences?.plugins?.[entry.name]?.enabled === false) continue;
    const directory = await realpath(path.join(config, "plugins", entry.name)).catch(
      () => undefined,
    );
    if (!directory || !inside(profile, directory)) continue;
    for (const name of await readPluginRoots(directory)) {
      roots.push({
        directory: path.resolve(directory, name),
        boundary: directory,
        scope: "user",
        source: entry.name,
        filters: [],
      });
    }
  }
}

async function skillRoots(launch: ProviderLaunch, cwd: string, signal: AbortSignal) {
  const workspace = await realpath(cwd);
  const userHome =
    (process.platform === "win32" ? launch.env.USERPROFILE : launch.env.HOME) || homedir();
  const gemini = geminiDirectory(launch);
  const cli = profileDataDirectory(launch) ?? path.join(gemini, "antigravity-cli");
  const profile = await realpath(gemini).catch(() => gemini);
  const roots: SkillRoot[] = [".gemini", ".agents", ".agent"].map((name) => ({
    directory: path.join(workspace, name, "skills"),
    boundary: workspace,
    scope: "project",
    source: `${name}/skills`,
    filters: [],
  }));
  const shared = await realpath(path.join(userHome, ".gemini")).catch(() => undefined);
  for (const [directory, source, boundary] of [
    [path.join(profile, "config", "skills"), "Profile config", profile],
    [path.join(profile, path.relative(gemini, cli), "skills"), "Antigravity profile", profile],
  ]) {
    const relative = path.relative(profile, directory);
    const target = await realpath(directory).catch(() => undefined);
    const sharedBoundary =
      shared && inside(profile, directory) && target === path.join(shared, relative)
        ? shared
        : boundary;
    roots.push({ directory, boundary: sharedBoundary, scope: "user", source, filters: [] });
  }
  const budget = { manifests: 32 };
  for (const [base, boundary, scope] of [
    [workspace, workspace, "project"],
    [path.join(profile, "config"), profile, "user"],
  ] as const) {
    const directories = scope === "project" ? [".agents", ".agent"] : [""];
    for (const directory of directories) {
      await addManifestRoots({
        file: path.join(base, directory, "skills.json"),
        base,
        boundary,
        scope,
        roots,
        visited: new Set(),
        filters: [],
        depth: 0,
        budget,
        signal,
      });
    }
  }
  await addPluginRoots(profile, roots, signal);
  return roots;
}

export const listAntigravitySkills: NonNullable<AcpTransformer["skills"]> = async ({
  launch,
  cwd,
  previewPath,
  signal,
}) => {
  const roots = await skillRoots(launch, cwd, signal);
  const skills = new Map<string, SkillFile>();
  for (const root of roots) {
    for (const file of await skillFiles(root, signal)) {
      const skill = await describeSkill(file, root);
      if (skill && (!skills.has(skill.name) || !skills.get(skill.name)?.enabled))
        skills.set(skill.name, skill);
      if (skills.size >= 128) break;
    }
    if (skills.size >= 128) break;
  }
  if (!previewPath)
    return [...skills.values()].map(
      (skill): Record<string, string | boolean> => ({
        name: skill.name,
        description: skill.description,
        path: skill.path,
        scope: skill.scope,
        source: skill.source,
        enabled: skill.enabled,
        previewSupported: skill.previewSupported,
      }),
    );
  const skill = [...skills.values()].find((entry) => entry.path === previewPath);
  if (!skill) throw new Error("The skill is no longer available in this Antigravity profile");
  const preview = await readSkillFile(skill.path, 96 * 1024, true);
  if (!preview) throw new Error("The skill file cannot be previewed");
  return [{ ...skill, preview }];
};
