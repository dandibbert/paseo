import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import path from "node:path";
import { z } from "zod";

const MAX_PATCH_BYTES = 256 * 1024;
const READ_FLAGS =
  process.platform === "win32"
    ? constants.O_RDONLY
    : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const chunk = z.object({
  StartLine: z.number().int().positive().optional(),
  start_line: z.number().int().positive().optional(),
  EndLine: z.number().int().positive().optional(),
  end_line: z.number().int().positive().optional(),
  TargetContent: z.string().optional(),
  target_content: z.string().optional(),
  ReplacementContent: z.string().optional(),
  replacement_content: z.string().optional(),
});
const replacementBatch = z.object({
  ReplacementChunks: z.array(chunk).optional(),
  replacement_chunks: z.array(chunk).optional(),
});

function preEditFile(filePath: string, cwd: string | undefined): string | undefined {
  if (!cwd) return undefined;
  try {
    const root = realpathSync(cwd);
    const file = realpathSync(path.resolve(root, filePath));
    const relative = path.relative(root, file);
    if (
      !relative ||
      relative === ".." ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    ) {
      return undefined;
    }
    const fd = openSync(file, READ_FLAGS);
    try {
      const info = fstatSync(fd);
      if (
        !info.isFile() ||
        info.nlink !== 1 ||
        info.size > MAX_PATCH_BYTES ||
        realpathSync(file) !== file
      )
        return undefined;
      const buffer = Buffer.alloc(info.size + 1);
      const size = readSync(fd, buffer, 0, buffer.length, 0);
      if (size !== info.size) return undefined;
      return new TextDecoder("utf-8", { fatal: true })
        .decode(buffer.subarray(0, size))
        .replaceAll("\r\n", "\n");
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

function wholeLines(text: string): string[] {
  return text.length ? text.replace(/\n$/, "").split("\n") : [];
}

function locate(
  file: string[] | undefined,
  target: string[],
  range: { start: number; end: number },
): number | undefined {
  if (!file || target.length === 0 || target.length > file.length) return undefined;
  let found: number | undefined;
  for (let offset = range.start - 1; offset < Math.min(range.end, file.length); offset += 1) {
    if (!target.every((line, index) => file[offset + index] === line)) continue;
    if (found !== undefined) return undefined;
    found = offset + 1;
  }
  return found;
}

function wholeLineEdit(before: string, after: string): boolean {
  if (!before) return false;
  if (!after) return before.endsWith("\n");
  return before.endsWith("\n") === after.endsWith("\n");
}

function replacementChunks(rawInput: unknown) {
  const batch = replacementBatch.safeParse(rawInput).data;
  const list = batch?.ReplacementChunks ?? batch?.replacement_chunks;
  if (list) return list;
  const single = chunk.safeParse(rawInput).data;
  return single ? [single] : [];
}

function readEdits(rawInput: unknown) {
  const chunks = replacementChunks(rawInput);
  if (chunks.length > 32) return "omitted";
  const edits = [];
  let totalSize = 0;
  for (const edit of chunks) {
    const target = edit.TargetContent ?? edit.target_content;
    const modified = edit.ReplacementContent ?? edit.replacement_content;
    if (target === undefined || modified === undefined) return undefined;
    totalSize += target.length + modified.length;
    if (
      totalSize > MAX_PATCH_BYTES ||
      target.startsWith("[truncated") ||
      modified.startsWith("[truncated")
    ) {
      return "omitted";
    }
    const before = target.replaceAll("\r\n", "\n");
    const after = modified.replaceAll("\r\n", "\n");
    if (!wholeLineEdit(before, after)) return "omitted";
    if (before === after) continue;
    edits.push({
      before: wholeLines(before),
      after: wholeLines(after),
      start: edit.StartLine ?? edit.start_line ?? 1,
      end: edit.EndLine ?? edit.end_line ?? Infinity,
    });
  }
  return edits;
}

export function nativeEditPatch(input: {
  rawInput: unknown;
  filePath: string;
  cwd?: string;
}): string | "omitted" | undefined {
  const { rawInput, filePath, cwd } = input;
  const edits = readEdits(rawInput);
  if (edits === "omitted") return "omitted";
  if (!edits?.length) return undefined;
  if (/\r|\n/.test(filePath)) return "omitted";
  const file = preEditFile(filePath, cwd)?.split("\n");
  const hunks = edits.map((edit) => {
    const { before, after } = edit;
    return { before, after, at: locate(file, before, edit) };
  });
  if (hunks.some((hunk) => hunk.at === undefined) && hunks.some((hunk) => hunk.at !== undefined)) {
    return "omitted";
  }
  let shift = 0;
  let previousEnd = 0;
  const lines = [`--- ${filePath}`, `+++ ${filePath}`];
  for (const hunk of hunks.sort((a, b) => (a.at ?? 0) - (b.at ?? 0))) {
    if (hunk.at !== undefined && hunk.at < previousEnd) return "omitted";
    const start = hunk.at ?? 1;
    const newStart = Math.max(
      0,
      start + (hunk.at === undefined ? 0 : shift) - (hunk.after.length === 0 ? 1 : 0),
    );
    const label = hunk.at === undefined ? " snippet, line unknown" : "";
    lines.push(`@@ -${start},${hunk.before.length} +${newStart},${hunk.after.length} @@${label}`);
    for (const line of hunk.before) lines.push(`-${line}`);
    for (const line of hunk.after) lines.push(`+${line}`);
    previousEnd = start + hunk.before.length;
    shift += hunk.after.length - hunk.before.length;
  }
  const patch = lines.join("\n") + "\n";
  return patch.length <= MAX_PATCH_BYTES ? patch : "omitted";
}
