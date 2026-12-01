import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { ProviderContent } from "@getpaseo/plugin/server/provider";
import type { AcpTransformer } from "@getpaseo/plugin/server/acp";

const READ_FLAGS =
  process.platform === "win32"
    ? constants.O_RDONLY
    : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

const MIB = 1024 * 1024;
const textExtensions =
  /\.(?:[cm]?[jt]sx?|jsonl?|mdx?|ya?ml|toml|ini|py|rs|go|rb|php|sh|sql|css|html|xml|svg|txt|csv|log|diff|patch)$/i;
const audioTypes = new Set([
  "audio/wav",
  "audio/x-wav",
  "audio/mpeg",
  "audio/mp4",
  "audio/aac",
  "audio/ogg",
  "audio/flac",
  "audio/x-flac",
  "audio/webm",
]);

type PromptEncoder = NonNullable<AcpTransformer["prompt"]>;
type Block = Awaited<ReturnType<PromptEncoder>>[number];
type Capabilities = Parameters<PromptEncoder>[0]["capabilities"];
type Upload = Extract<ProviderContent, { type: "uploaded_file" }>;
interface EncodedUpload {
  block: Block;
  size: number;
}

function fileFormat(block: Upload, capabilities: Capabilities) {
  const mimeType = block.mimeType.split(";", 1)[0]!.trim().toLowerCase();
  if (capabilities.audio && audioTypes.has(mimeType))
    return { kind: "audio" as const, mimeType, limit: 20 * MIB };
  if (!capabilities.embeddedContext) return undefined;
  if (mimeType === "application/pdf") return { kind: "pdf" as const, mimeType, limit: 50 * MIB };
  if (mimeType.startsWith("text/") || textExtensions.test(block.fileName)) {
    return { kind: "text" as const, mimeType, limit: MIB };
  }
  return undefined;
}

async function resolveUpload(file: Upload, root: string) {
  const resolved = await realpath(file.path).catch(() => undefined);
  if (resolved) {
    const relative = path.relative(root, resolved);
    if (
      relative &&
      !path.isAbsolute(relative) &&
      relative.split(path.sep)[0] === file.id &&
      file.id !== ".."
    )
      return resolved;
  }
  throw new Error(`Could not locate uploaded file ${file.fileName}.`);
}

function decodeText(bytes: Buffer): string | undefined {
  let encoding = "utf-8";
  if (bytes[0] === 0xff && bytes[1] === 0xfe) encoding = "utf-16le";
  if (bytes[0] === 0xfe && bytes[1] === 0xff) encoding = "utf-16be";
  try {
    const text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
    return text.includes("\0") ? undefined : text;
  } catch {
    return undefined;
  }
}

async function encodeUpload(input: {
  upload: Upload;
  root?: string;
  capabilities: Capabilities;
  bytesLeft: number;
}): Promise<EncodedUpload> {
  const { upload, root, capabilities, bytesLeft } = input;
  const file = root ? await resolveUpload(upload, root) : upload.path;
  const fallback: EncodedUpload = {
    block: { type: "text", text: `Attached file: ${upload.fileName} (${file})` },
    size: 0,
  };
  const format = fileFormat(upload, capabilities);
  if (!root || !format) return fallback;
  const handle = await open(file, READ_FLAGS);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || (await realpath(file)) !== file) {
      throw new Error(`Invalid upload ${upload.fileName}.`);
    }
    const { mimeType, kind, limit } = format;
    const size = info.size;
    if (size > Math.min(bytesLeft, limit)) return fallback;
    const uri = pathToFileURL(file).href;
    if (kind === "pdf")
      return { block: { type: "resource_link", uri, name: upload.fileName, mimeType, size }, size };
    const buffer = Buffer.alloc(size + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead !== size) throw new Error(`Upload ${upload.fileName} changed while being read.`);
    const bytes = buffer.subarray(0, size);
    if (kind === "audio")
      return { block: { type: "audio", data: bytes.toString("base64"), mimeType }, size };
    const text = decodeText(bytes);
    return text === undefined
      ? fallback
      : { block: { type: "resource", resource: { uri, mimeType, text } }, size };
  } finally {
    await handle.close();
  }
}

export const encodeAntigravityPrompt: PromptEncoder = async ({
  prompt,
  capabilities,
  uploadsDirectory,
}) => {
  if (prompt.input.type === "command") {
    const { name, arguments: args } = prompt.input;
    return [{ type: "text", text: args ? `/${name} ${args}` : `/${name}` }];
  }
  const result: Block[] = [];
  const root = uploadsDirectory
    ? await realpath(uploadsDirectory).catch(() => undefined)
    : undefined;
  let bytesLeft = 50 * MIB;
  for (const block of prompt.input.content) {
    switch (block.type) {
      case "text":
        result.push({ type: "text", text: block.text });
        break;
      case "image": {
        if (capabilities.image === false)
          throw new Error("This Antigravity CLI does not accept images.");
        const size = Buffer.byteLength(block.data, "base64");
        if (size > 10 * MIB || size > bytesLeft) {
          throw new Error("Antigravity accepts up to 10 MiB per image and 50 MiB per message.");
        }
        bytesLeft -= size;
        result.push(block);
        break;
      }
      case "uploaded_file": {
        const encoded = await encodeUpload({ upload: block, root, capabilities, bytesLeft });
        bytesLeft -= encoded.size;
        result.push(encoded.block);
        break;
      }
      default:
        result.push({ type: "text", text: JSON.stringify(block) });
    }
  }
  return result;
};
