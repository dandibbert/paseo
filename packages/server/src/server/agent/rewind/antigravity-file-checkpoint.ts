import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { snapshotComparisonIndex } from "../../../utils/checkout-git.js";
import { runGitCommand, runGitCommandBytes } from "../../../utils/run-git-command.js";

const MAX_PATCH_BYTES = 8 * 1024 * 1024;
const oid = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const checkpointSchema = z.object({
  messageId: z.string(),
  head: oid,
  index: oid,
  worktree: oid,
  patch: z.string().min(1),
});

export interface AntigravityWorktree {
  cwd: string;
  gitDir: string;
}

interface WorktreeSnapshot {
  head: string;
  index: string;
  worktree: string;
}

export async function resolveAntigravityWorktree(cwd: string): Promise<AntigravityWorktree | null> {
  const result = await runGitCommand(
    [
      "rev-parse",
      "--path-format=absolute",
      "--show-toplevel",
      "--absolute-git-dir",
      "--git-common-dir",
    ],
    { cwd, acceptExitCodes: [0, 128], timeout: 2_000 },
  );
  if (result.exitCode !== 0) return null;
  const [root, gitDir, commonDir, ...extra] = result.stdout.trimEnd().split("\n");
  if (!root || !gitDir || !commonDir || gitDir === commonDir || extra.length) return null;
  return { cwd: root, gitDir };
}

function checkpointPath(worktree: AntigravityWorktree, agentId: string) {
  const id = createHash("sha256").update(agentId).digest("hex");
  const directory = join(worktree.gitDir, "paseo-checkpoints");
  return { directory, file: join(directory, `${id}.json`) };
}

/** Use a private index so staging user edits, modes, and untracked files stays untouched. */
export async function snapshotAntigravityWorktree(worktree: AntigravityWorktree) {
  const { cwd } = worktree;
  const snapshot = await snapshotComparisonIndex(cwd);
  const envOverlay = { GIT_INDEX_FILE: snapshot.indexFile, GIT_OPTIONAL_LOCKS: "0" };
  try {
    const head = await readOid(["rev-parse", "--verify", "HEAD"], cwd);
    const index = await readOid(["write-tree"], cwd, envOverlay);
    await runGitCommand(["add", "-A", "--", "."], { cwd, envOverlay, timeout: 8_000 });
    const tree = await readOid(["write-tree"], cwd, envOverlay);
    return { head, index, worktree: tree } satisfies WorktreeSnapshot;
  } finally {
    await snapshot.cleanup();
  }
}

async function readOid(args: string[], cwd: string, envOverlay?: Record<string, string>) {
  const output = await runGitCommand(args, { cwd, envOverlay, timeout: 4_000 });
  return oid.parse(output.stdout.trim());
}

export async function saveAntigravityFileCheckpoint(input: {
  folder: AntigravityWorktree;
  agentId: string;
  messageId: string;
  before: WorktreeSnapshot;
}): Promise<void> {
  const { folder, agentId, messageId, before } = input;
  const after = await snapshotAntigravityWorktree(folder);
  if (
    before.head !== after.head ||
    before.index !== after.index ||
    before.worktree === after.worktree
  )
    return;
  const diff = await runGitCommandBytes(
    [
      "diff",
      "--binary",
      "--full-index",
      "--no-ext-diff",
      "--no-textconv",
      "--no-renames",
      before.worktree,
      after.worktree,
      "--",
    ],
    { cwd: folder.cwd, maxOutputBytes: MAX_PATCH_BYTES, timeout: 8_000 },
  );
  if (diff.truncated || diff.stdout.length === 0) return;

  const { directory, file } = checkpointPath(folder, agentId);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (!(await lstat(directory)).isDirectory()) throw new Error("Invalid Git checkpoint directory.");
  const staging = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(
      staging,
      JSON.stringify({ messageId, ...after, patch: diff.stdout.toString("base64") }),
      {
        flag: "wx",
        mode: 0o600,
      },
    );
    await rename(staging, file);
  } finally {
    await rm(staging, { force: true });
  }
}

export async function rewindAntigravityFiles(input: {
  folder: AntigravityWorktree;
  agentId: string;
  messageId: string;
}): Promise<void> {
  const { folder, agentId, messageId } = input;
  const { file, directory } = checkpointPath(folder, agentId);
  const info = await lstat(file).catch(() => undefined);
  if (
    !info?.isFile() ||
    info.size > Math.ceil((MAX_PATCH_BYTES * 4) / 3) + 4096 ||
    !(await lstat(directory)).isDirectory()
  ) {
    throw new Error("This chat has no Antigravity file checkpoint.");
  }
  const checkpoint = checkpointSchema.parse(JSON.parse(await readFile(file, "utf8")));
  if (checkpoint.messageId !== messageId) {
    throw new Error("Select the prompt for this chat’s most recent Antigravity file checkpoint.");
  }
  const current = await snapshotAntigravityWorktree(folder);
  if (
    checkpoint.head !== current.head ||
    checkpoint.index !== current.index ||
    checkpoint.worktree !== current.worktree
  ) {
    throw new Error("The worktree or staging area changed after the checkpoint.");
  }
  const patch = Buffer.from(checkpoint.patch, "base64");
  const options = { cwd: folder.cwd, input: patch, timeout: 8_000, acceptExitCodes: [0, 1, 128] };
  const args = ["apply", "--reverse", "--binary", "--whitespace=nowarn", "-"];
  const check = await runGitCommand([...args.slice(0, 1), "--check", ...args.slice(1)], options);
  if (check.exitCode !== 0)
    throw new Error("Git cannot safely restore the files recorded in this checkpoint.");
  const restored = await runGitCommand(args, options);
  if (restored.exitCode !== 0)
    throw new Error("Git could not restore the Antigravity file checkpoint.");
  await rm(file, { force: true });
}
