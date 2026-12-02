import type { SelectedFile } from "@/attachments/selected-file";

/**
 * Plain-text pastes at or above this character count are converted into a `.txt`
 * file attachment instead of flooding the composer input.
 */
export const LONG_PASTE_CHAR_THRESHOLD = 4_000;

export function shouldAttachLongPastedText(
  text: string,
  threshold: number = LONG_PASTE_CHAR_THRESHOLD,
): boolean {
  return text.length >= threshold && text.trim().length > 0;
}

export function nextLongPasteFileName(existingFileNames: Iterable<string> = []): string {
  const used = new Set<string>();
  for (const name of existingFileNames) {
    used.add(name.trim().toLowerCase());
  }
  if (!used.has("pasted-text.txt")) return "pasted-text.txt";
  for (let index = 2; index < 10_000; index += 1) {
    const candidate = `pasted-text-${index}.txt`;
    if (!used.has(candidate)) return candidate;
  }
  return `pasted-text-${Date.now()}.txt`;
}

export function createLongPasteTextFile(
  text: string,
  existingFileNames: Iterable<string> = [],
): SelectedFile {
  const fileName = nextLongPasteFileName(existingFileNames);
  return {
    fileName,
    mimeType: "text/plain",
    readBytes: async () => new TextEncoder().encode(text),
  };
}

/**
 * On native inputs, plain-text pastes arrive as a single large `onChangeText`
 * insertion rather than a file paste event. Extract the inserted slice when its
 * length meets the threshold so the input can restore its previous text and
 * attach the pasted block as a `.txt` file.
 */
export function extractNativeLongPasteInsertion(
  previousText: string,
  nextText: string,
  threshold: number = LONG_PASTE_CHAR_THRESHOLD,
): { pastedText: string; restoredText: string } | null {
  if (nextText.length < threshold) return null;

  let prefix = 0;
  const maxPrefix = Math.min(previousText.length, nextText.length);
  while (prefix < maxPrefix && previousText.charCodeAt(prefix) === nextText.charCodeAt(prefix)) {
    prefix += 1;
  }

  let suffix = 0;
  const maxSuffix = Math.min(previousText.length - prefix, nextText.length - prefix);
  while (
    suffix < maxSuffix &&
    previousText.charCodeAt(previousText.length - 1 - suffix) ===
      nextText.charCodeAt(nextText.length - 1 - suffix)
  ) {
    suffix += 1;
  }

  const pastedText = nextText.slice(prefix, nextText.length - suffix);
  if (!shouldAttachLongPastedText(pastedText, threshold)) return null;

  return {
    pastedText,
    restoredText: previousText,
  };
}
