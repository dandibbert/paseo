import type { DroppedItem } from "@/components/file-drop/types";
import type { DesktopHostBridge } from "@/desktop/host";
import type { ComposerInputSnapshot } from "@/composer/input/input";
import { insertAtSelection } from "./insert-text";

const WINDOWS_PATH_PATTERN = /^(?:[A-Za-z]:[\\/]|\\\\)/;
// Characters that require quoting in POSIX shells (sh/bash/zsh). Non-ASCII paths such as
// Chinese or Japanese filenames remain bare unless they also contain whitespace or shell syntax.
const POSIX_SHELL_QUOTE_NEEDED_PATTERN = /[\s\\'"`$!&|;<>()*?[\]{}~#]/;
const WINDOWS_SHELL_QUOTE_NEEDED_PATTERN = /[\s&|<>^()%!"]/;

function getLegacyFilePath(file: File): string | null {
  const path = Reflect.get(file, "path");
  return typeof path === "string" && path.length > 0 ? path : null;
}

function getDroppedFilePath(file: File, bridge: DesktopHostBridge | null): string | null {
  const getPathForFile = bridge?.webUtils?.getPathForFile;
  if (typeof getPathForFile === "function") {
    try {
      const resolved = getPathForFile(file);
      if (typeof resolved === "string" && resolved.length > 0) {
        return resolved;
      }
    } catch {
      // Fall back to the legacy Electron File.path property when available.
    }
  }
  return getLegacyFilePath(file);
}

/**
 * Resolves native filesystem paths for dropped OS items (files and folders) without reading
 * or uploading file contents. Returns an empty array when no filesystem path is available
 * (for example, OS file drops in a plain web browser).
 */
export function extractDroppedLocalPaths(
  items: readonly DroppedItem[],
  bridge: DesktopHostBridge | null,
): string[] {
  const paths: string[] = [];
  for (const item of items) {
    if (item.kind === "desktop-path") {
      if (item.path.length > 0) {
        paths.push(item.path);
      }
      continue;
    }
    const resolved = getDroppedFilePath(item.file, bridge);
    if (resolved) {
      paths.push(resolved);
    }
  }
  return paths;
}

/**
 * Formats a dropped filesystem path for insertion into the composer. Plain paths stay unquoted
 * for clean chat prompts, while paths with whitespace or shell metacharacters are quoted so
 * they also run safely in `!` terminal command mode.
 */
export function formatComposerDroppedPath(path: string): string {
  if (WINDOWS_PATH_PATTERN.test(path)) {
    if (!WINDOWS_SHELL_QUOTE_NEEDED_PATTERN.test(path)) {
      return path;
    }
    return `"${path.replace(/"/g, '\\"')}"`;
  }
  if (!POSIX_SHELL_QUOTE_NEEDED_PATTERN.test(path)) {
    return path;
  }
  return `'${path.replace(/'/g, "'\\''")}'`;
}

export function formatComposerDroppedPaths(paths: readonly string[]): string {
  return paths
    .filter((path) => path.length > 0)
    .map(formatComposerDroppedPath)
    .join(" ");
}

/**
 * Inserts formatted paths at the current composer selection/caret, padding with spaces when
 * adjacent to non-whitespace text or at the end of the prompt (matching terminal drag-drop).
 */
export function insertDroppedPathsAtSelection(
  snapshot: ComposerInputSnapshot,
  paths: readonly string[],
): ComposerInputSnapshot | null {
  const formatted = formatComposerDroppedPaths(paths);
  if (!formatted) {
    return null;
  }
  const start = Math.min(snapshot.selection.start, snapshot.selection.end);
  const end = Math.max(snapshot.selection.start, snapshot.selection.end);
  const before = snapshot.text.slice(0, start);
  const after = snapshot.text.slice(end);
  const needsLeadingSpace = before.length > 0 && !/\s$/.test(before);
  const needsTrailingSpace = after.length === 0 || !/^\s/.test(after);
  const inserted = `${needsLeadingSpace ? " " : ""}${formatted}${needsTrailingSpace ? " " : ""}`;
  return insertAtSelection(snapshot, inserted);
}
