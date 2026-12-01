import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ContentBlock } from "@agentclientprotocol/sdk";
import type { ProviderTimelineFile } from "../provider.js";

const MAX_MEDIA_BYTES = 10 * 1024 * 1024;
const extensions = new Map([
  ["image/png", "png"],
  ["image/jpeg", "jpg"],
  ["image/webp", "webp"],
  ["image/gif", "gif"],
  ["audio/wav", "wav"],
  ["audio/mpeg", "mp3"],
  ["audio/ogg", "ogg"],
  ["audio/mp4", "m4a"],
  ["audio/flac", "flac"],
  ["application/pdf", "pdf"],
]);

type NonTextContent = Exclude<ContentBlock, { type: "text" }>;

export function describeResource(content: NonTextContent, markdown: boolean): string {
  if (content.type === "resource" && "text" in content.resource) {
    const { text } = content.resource;
    return text.length <= 64 * 1024
      ? `\n\n${text}\n\n`
      : `\n\n${text.slice(0, 64 * 1024)}\n\n[Resource truncated]\n\n`;
  }
  if (content.type === "resource_link") {
    const label = (content.title || content.name).replace(/[\r\n]/g, " ").slice(0, 160);
    const target = URL.parse(content.uri);
    if (target?.protocol === "https:" && !target.username && !target.password && markdown) {
      return `\n\n[${label.replace(/[\\[\]]/g, "\\$&")}](<${target.href}>)\n\n`;
    }
    return `\n\n[Resource: ${label}]\n\n`;
  }
  return "\n\n[Attachment unavailable]\n\n";
}

function mediaPayload(content: NonTextContent) {
  if (content.type === "image" || content.type === "audio") return content;
  if (content.type === "resource" && "blob" in content.resource)
    return { data: content.resource.blob, mimeType: content.resource.mimeType };
  return undefined;
}

async function existingUpload(
  content: Extract<NonTextContent, { type: "resource_link" }>,
  uploadsDirectory: string,
): Promise<ProviderTimelineFile | undefined> {
  const source = URL.parse(content.uri);
  if (source?.protocol !== "file:" || source.host || source.search || source.hash) return;
  const mimeType = content.mimeType?.toLowerCase();
  if (!mimeType || (!extensions.has(mimeType) && !mimeType.startsWith("text/"))) return;
  try {
    const root = await realpath(uploadsDirectory);
    const path = await realpath(fileURLToPath(source));
    const inside = relative(root, path);
    if (!inside || isAbsolute(inside) || inside === ".." || inside.startsWith(`..${sep}`)) return;
    const info = await lstat(path);
    if (!info.isFile() || info.nlink !== 1 || info.size > MAX_MEDIA_BYTES) return;
    return {
      id: createHash("sha256").update(inside).digest("hex"),
      fileName: basename(path)
        .replace(/[\r\n]/g, " ")
        .slice(0, 200),
      mimeType,
      size: info.size,
      path,
    };
  } catch {
    return undefined;
  }
}

export async function storeContentAttachment(
  content: NonTextContent,
  uploadsDirectory: string | undefined,
): Promise<ProviderTimelineFile | undefined> {
  if (content.type === "resource_link" && uploadsDirectory)
    return existingUpload(content, uploadsDirectory);
  const payload = mediaPayload(content);
  const mimeType = payload?.mimeType?.toLowerCase();
  const extension = mimeType && extensions.get(mimeType);
  if (!uploadsDirectory || !payload || !mimeType || !extension) return;
  if (payload.data.length > Math.ceil(MAX_MEDIA_BYTES / 3) * 4) return;
  if (/[^a-zA-Z0-9+/=]/.test(payload.data)) return;
  const bytes = Buffer.from(payload.data, "base64");
  if (!bytes.length || bytes.length > MAX_MEDIA_BYTES) return;
  const id = createHash("sha256").update(bytes).digest("hex");
  const fileName = `Antigravity attachment.${extension}`;
  try {
    const directory = join(uploadsDirectory, "acp");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    if ((await realpath(directory)) !== join(await realpath(uploadsDirectory), "acp")) return;
    const path = join(directory, `${id}.${extension}`);
    const existing = await lstat(path).catch(() => undefined);
    if (existing && (!existing.isFile() || existing.size !== bytes.length)) return;
    if (!existing) {
      const temporary = join(directory, `.pending-${randomUUID()}`);
      try {
        await writeFile(temporary, bytes, { mode: 0o600, flag: "wx" });
        await rename(temporary, path);
      } finally {
        await rm(temporary, { force: true });
      }
    }
    return { id, fileName, mimeType, size: bytes.length, path };
  } catch {
    return undefined;
  }
}

export function attachmentMarkdown(file: ProviderTimelineFile): string {
  const source = pathToFileURL(file.path).href;
  const prefix = file.mimeType.startsWith("image/") ? "!" : "";
  const label = file.fileName.replace(/[\\[\]]/g, "\\$&");
  return `\n\n${prefix}[${label}](<${source}>)\n\n`;
}
