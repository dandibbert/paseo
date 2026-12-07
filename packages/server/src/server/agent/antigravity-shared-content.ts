import { createHash, randomUUID } from "node:crypto";
import {
  cp,
  lstat,
  mkdir,
  readFile,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

/**
 * Shared content for isolated Antigravity accounts.
 *
 * The default account (`~/.gemini`) is the source. Each isolated account (`GEMINI_HOME`) gets a
 * copy of the source's plugins, skills, global rules and MCP servers. Copies, never symlinks:
 * Paseo's skill reader ignores a plugin whose real path leaves the account directory.
 *
 * `paseo-shared-content.json` in each account records what Paseo copied (with the content hash it
 * copied) and what the account excludes. Paseo only replaces or deletes items it copied; an item
 * the account already had under the same name is reported as `local` and left alone.
 */

export type SharedItemKind = "plugin" | "skill" | "rule" | "mcp";
export type SharedItemState =
  | "synced"
  | "missing"
  | "outdated"
  | "local"
  | "excluded"
  | "removed"
  | "error";

export interface SharedItem {
  key: string;
  kind: SharedItemKind;
  name: string;
}

export interface SharedItemStatus extends SharedItem {
  state: SharedItemState;
  error?: string;
}

export interface AntigravityAccountLayout {
  /** The account's `GEMINI_HOME`. */
  profile: string;
  /** The account's agy app data directory (`--app-data-dir`, default `antigravity-cli`). */
  appData: string;
}

const MANIFEST = "paseo-shared-content.json";
const SOURCE_APP_DATA = "antigravity-cli";
const RULE_FILES = ["GEMINI.md", "AGENTS.md"];
const SKIPPED_NAMES = new Set([".git", ".DS_Store"]);
const MAX_ENTRIES = 20_000;
const MAX_BYTES = 256 * 1024 * 1024;

const manifestSchema = z.object({
  exclude: z.array(z.string()).default([]),
  synced: z.record(z.string(), z.string()).default({}),
});
type Manifest = z.infer<typeof manifestSchema>;

const pluginPreferencesSchema = z
  .object({ plugins: z.record(z.string(), z.unknown()).optional() })
  .passthrough();

function itemKey(kind: SharedItemKind, name: string) {
  return `${kind}:${name}`;
}

function parseKey(key: string): SharedItem | undefined {
  const index = key.indexOf(":");
  const kind = key.slice(0, index) as SharedItemKind;
  const name = key.slice(index + 1);
  if (!["plugin", "skill", "rule", "mcp"].includes(kind) || !isPlainName(name)) return undefined;
  return { key, kind, name };
}

function isPlainName(name: string) {
  return (
    name.length > 0 &&
    name.length <= 200 &&
    !name.startsWith(".") &&
    !name.includes("/") &&
    !name.includes("\\") &&
    name !== ".."
  );
}

function sourcePath(root: string, item: SharedItem) {
  switch (item.kind) {
    case "plugin":
      return path.join(root, "config", "plugins", item.name);
    case "skill":
      return path.join(root, "config", "skills", item.name);
    case "rule":
      return path.join(root, item.name);
    case "mcp":
      return path.join(root, SOURCE_APP_DATA, "mcp", item.name);
  }
}

function targetPath(account: AntigravityAccountLayout, item: SharedItem) {
  switch (item.kind) {
    case "plugin":
      return path.join(account.profile, "config", "plugins", item.name);
    case "skill":
      return path.join(account.profile, "config", "skills", item.name);
    case "rule":
      return path.join(account.profile, item.name);
    case "mcp":
      return path.join(account.appData, "mcp", item.name);
  }
}

async function exists(file: string) {
  return (await lstat(file).catch(() => undefined)) !== undefined;
}

async function listNames(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
  return entries
    .filter((entry) => isPlainName(entry.name) && !entry.isSymbolicLink())
    .map((entry) => entry.name)
    .sort();
}

/** What the default account shares, in a stable order. */
export async function listSharedItems(root: string): Promise<SharedItem[]> {
  const items: SharedItem[] = [];
  for (const name of await listNames(path.join(root, "config", "plugins")))
    items.push({ key: itemKey("plugin", name), kind: "plugin", name });
  for (const name of await listNames(path.join(root, "config", "skills")))
    items.push({ key: itemKey("skill", name), kind: "skill", name });
  for (const name of RULE_FILES) {
    const info = await lstat(path.join(root, name)).catch(() => undefined);
    if (info?.isFile()) items.push({ key: itemKey("rule", name), kind: "rule", name });
  }
  for (const name of await listNames(path.join(root, SOURCE_APP_DATA, "mcp")))
    items.push({ key: itemKey("mcp", name), kind: "mcp", name });
  return items;
}

/** A content hash of a file or directory tree. Symlinks hash by their target text. */
export async function hashTree(entry: string): Promise<string> {
  const hash = createHash("sha256");
  const budget = { entries: 0, bytes: 0 };
  async function visit(file: string, relative: string) {
    if (++budget.entries > MAX_ENTRIES) throw new Error("Too many files to copy.");
    const info = await lstat(file);
    if (info.isSymbolicLink()) {
      hash.update(`l\0${relative}\0${await readlink(file)}\0`);
    } else if (info.isDirectory()) {
      hash.update(`d\0${relative}\0`);
      const names = (await readdir(file)).filter((name) => !SKIPPED_NAMES.has(name)).sort();
      for (const name of names) await visit(path.join(file, name), `${relative}/${name}`);
    } else if (info.isFile()) {
      budget.bytes += info.size;
      if (budget.bytes > MAX_BYTES) throw new Error("Too large to copy.");
      hash.update(`f\0${relative}\0${info.mode & 0o111 ? "x" : "-"}\0`);
      hash.update(await readFile(file));
      hash.update("\0");
    }
  }
  await visit(entry, ".");
  return hash.digest("hex");
}

async function readManifest(profile: string): Promise<Manifest> {
  const text = await readFile(path.join(profile, MANIFEST), "utf8").catch(() => undefined);
  if (!text) return { exclude: [], synced: {} };
  try {
    return manifestSchema.parse(JSON.parse(text));
  } catch {
    return { exclude: [], synced: {} };
  }
}

async function writeJsonAtomic(file: string, value: unknown) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, file);
}

function inside(root: string, file: string) {
  const relative = path.relative(root, file);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

/**
 * Refuses a target whose parent resolves outside the account, or into the source: an account
 * directory linked to `~/.gemini` must never have the source deleted under it.
 */
async function assertSafeTarget(
  account: AntigravityAccountLayout,
  sourceRoot: string,
  target: string,
) {
  const parent = path.dirname(target);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const [realParent, realProfile, realSource] = await Promise.all([
    realpath(parent),
    realpath(account.profile),
    realpath(sourceRoot).catch(() => sourceRoot),
  ]);
  if (realParent !== realProfile && !inside(realProfile, realParent))
    throw new Error("The account directory points outside the account.");
  if (realParent === realSource || inside(realSource, realParent))
    throw new Error("The account directory points into the default account.");
}

async function copyItem(source: string, target: string) {
  const temporary = path.join(
    path.dirname(target),
    `.${path.basename(target)}.${randomUUID()}.paseo`,
  );
  try {
    await cp(source, temporary, {
      recursive: true,
      verbatimSymlinks: true,
      filter: (file) => !SKIPPED_NAMES.has(path.basename(file)),
    });
    await rm(target, { recursive: true, force: true });
    await rename(temporary, target);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

/** Mirrors the default account's `config.json` entry for a plugin, such as `enabled: false`. */
async function mirrorPluginPreference(root: string, profile: string, name: string) {
  const read = async (file: string) => {
    const text = await readFile(file, "utf8").catch(() => undefined);
    if (text === undefined) return {};
    return pluginPreferencesSchema.parse(JSON.parse(text));
  };
  const source = await read(path.join(root, "config", "config.json")).catch(() => undefined);
  const preference = source?.plugins?.[name];
  if (preference === undefined) return;
  const file = path.join(profile, "config", "config.json");
  const target = await read(file);
  if (JSON.stringify(target.plugins?.[name]) === JSON.stringify(preference)) return;
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await writeJsonAtomic(file, { ...target, plugins: { ...target.plugins, [name]: preference } });
}

export interface SharedContentOptions {
  sourceRoot: string;
  account: AntigravityAccountLayout;
  /** Hashes of source items, shared across accounts in one pass. */
  sourceHashes?: Map<string, Promise<string>>;
}

function sourceHash(options: SharedContentOptions, item: SharedItem) {
  const cache = options.sourceHashes ?? new Map<string, Promise<string>>();
  options.sourceHashes = cache;
  let hash = cache.get(item.key);
  if (!hash) {
    hash = hashTree(sourcePath(options.sourceRoot, item));
    cache.set(item.key, hash);
  }
  return hash;
}

async function isSameDirectory(left: string, right: string) {
  const [a, b] = await Promise.all([
    realpath(left).catch(() => path.resolve(left)),
    realpath(right).catch(() => path.resolve(right)),
  ]);
  return a === b;
}

/** Each source item's state in one account, without changing anything. */
export async function readSharedContentStatus(
  options: SharedContentOptions,
): Promise<SharedItemStatus[]> {
  if (await isSameDirectory(options.account.profile, options.sourceRoot)) return [];
  const [items, manifest] = await Promise.all([
    listSharedItems(options.sourceRoot),
    readManifest(options.account.profile),
  ]);
  const statuses: SharedItemStatus[] = [];
  for (const item of items) {
    if (manifest.exclude.includes(item.key)) {
      statuses.push({ ...item, state: "excluded" });
      continue;
    }
    try {
      const target = targetPath(options.account, item);
      if (!(await exists(target))) {
        statuses.push({ ...item, state: "missing" });
        continue;
      }
      const [want, have] = await Promise.all([sourceHash(options, item), hashTree(target)]);
      if (want === have) statuses.push({ ...item, state: "synced" });
      else statuses.push({ ...item, state: manifest.synced[item.key] ? "outdated" : "local" });
    } catch (error) {
      statuses.push({ ...item, state: "error", error: errorMessage(error) });
    }
  }
  const shared = new Set(items.map((item) => item.key));
  for (const key of Object.keys(manifest.synced)) {
    const item = parseKey(key);
    if (item && !shared.has(key)) statuses.push({ ...item, state: "removed" });
  }
  return statuses;
}

/**
 * Brings one account up to date: copies missing and changed items, deletes copies of items the
 * default account no longer has or this account excludes, and leaves the account's own items alone.
 */
export async function syncSharedContent(
  options: SharedContentOptions,
): Promise<SharedItemStatus[]> {
  const { account, sourceRoot } = options;
  if (await isSameDirectory(account.profile, sourceRoot)) return [];
  if (!(await exists(account.profile))) throw new Error("The account directory is missing.");
  const [items, manifest] = await Promise.all([
    listSharedItems(sourceRoot),
    readManifest(account.profile),
  ]);
  const synced: Record<string, string> = { ...manifest.synced };
  const statuses: SharedItemStatus[] = [];
  const removeCopy = async (item: SharedItem) => {
    const target = targetPath(account, item);
    await assertSafeTarget(account, sourceRoot, target);
    await rm(target, { recursive: true, force: true });
    delete synced[item.key];
  };
  for (const item of items) {
    try {
      if (manifest.exclude.includes(item.key)) {
        if (synced[item.key]) await removeCopy(item);
        statuses.push({ ...item, state: "excluded" });
        continue;
      }
      const target = targetPath(account, item);
      const want = await sourceHash(options, item);
      const present = await exists(target);
      const have = present ? await hashTree(target) : undefined;
      if (have === want) {
        synced[item.key] = want;
      } else if (present && !synced[item.key]) {
        statuses.push({ ...item, state: "local" });
        continue;
      } else {
        await assertSafeTarget(account, sourceRoot, target);
        await copyItem(sourcePath(sourceRoot, item), target);
        synced[item.key] = want;
      }
      if (item.kind === "plugin")
        await mirrorPluginPreference(sourceRoot, account.profile, item.name);
      statuses.push({ ...item, state: "synced" });
    } catch (error) {
      statuses.push({ ...item, state: "error", error: errorMessage(error) });
    }
  }
  const shared = new Set(items.map((item) => item.key));
  for (const key of Object.keys(synced)) {
    if (shared.has(key)) continue;
    const item = parseKey(key);
    if (!item) {
      delete synced[key];
      continue;
    }
    try {
      await removeCopy(item);
    } catch (error) {
      statuses.push({ ...item, state: "error", error: errorMessage(error) });
    }
  }
  if (JSON.stringify(synced) !== JSON.stringify(manifest.synced))
    await writeJsonAtomic(path.join(account.profile, MANIFEST), { ...manifest, synced });
  return statuses;
}

/** Includes or excludes one shared item for an account. Takes effect on the next sync. */
export async function setSharedItemExcluded(
  profile: string,
  key: string,
  excluded: boolean,
): Promise<void> {
  if (!parseKey(key)) throw new Error("Unknown shared item.");
  const manifest = await readManifest(profile);
  const exclude = new Set(manifest.exclude);
  if (excluded) exclude.add(key);
  else exclude.delete(key);
  await writeJsonAtomic(path.join(profile, MANIFEST), {
    ...manifest,
    exclude: [...exclude].sort(),
  });
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
