import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";
import type { ReadTextFileRequest, ReadTextFileResponse } from "@agentclientprotocol/sdk";

const READ_FLAGS =
  process.platform === "win32"
    ? constants.O_RDONLY
    : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

const MAX_BYTES = 1024 * 1024;

export async function readAcpTextFile(
  request: ReadTextFileRequest,
  roots: readonly string[],
  uploadedFiles: ReadonlySet<string>,
): Promise<ReadTextFileResponse> {
  const { line = 1, limit } = request;
  const start = line ?? 1;
  if (
    !path.isAbsolute(request.path) ||
    !Number.isSafeInteger(start) ||
    start < 1 ||
    (limit != null && (!Number.isSafeInteger(limit) || limit < 1))
  ) {
    throw new Error("Invalid ACP text file request");
  }
  const file = await realpath(request.path);
  await requireAllowedFile(file, roots, uploadedFiles);
  const handle = await open(file, READ_FLAGS);
  try {
    const stat = await handle.stat();
    const current = await lstat(file);
    if (stat.dev !== current.dev || stat.ino !== current.ino || (await realpath(file)) !== file) {
      throw new Error("ACP file changed while opening");
    }
    if (!stat.isFile() || stat.size > MAX_BYTES)
      throw new Error("ACP text file exceeds the read limit");
    const bytes = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== stat.size) throw new Error("ACP text file changed while reading");
    const content = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, bytesRead));
    if (content.includes("\0")) throw new Error("ACP text file contains binary data");
    if (start === 1 && limit == null) return { content };
    return {
      content: content
        .split("\n")
        .slice(start - 1, limit == null ? undefined : start - 1 + limit)
        .join("\n"),
    };
  } finally {
    await handle.close();
  }
}

async function requireAllowedFile(
  file: string,
  roots: readonly string[],
  uploadedFiles: ReadonlySet<string>,
): Promise<void> {
  if (uploadedFiles.has(file)) return;
  const directories = await Promise.all(roots.map((root) => realpath(root).catch(() => undefined)));
  const allowed = directories.some((root) => {
    if (!root) return false;
    const relative = path.relative(root, file);
    return (
      relative !== "" &&
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative)
    );
  });
  if (!allowed) throw new Error("ACP file is outside the session directories");
}
