import { describe, expect, it } from "vitest";
import {
  createLongPasteTextFile,
  extractNativeLongPasteInsertion,
  LONG_PASTE_CHAR_THRESHOLD,
  nextLongPasteFileName,
  shouldAttachLongPastedText,
} from "./long-paste-attachment";

describe("long-paste-attachment", () => {
  it("matches only non-whitespace text at or above the threshold", () => {
    expect(shouldAttachLongPastedText("a".repeat(LONG_PASTE_CHAR_THRESHOLD - 1))).toBe(false);
    expect(shouldAttachLongPastedText(" ".repeat(LONG_PASTE_CHAR_THRESHOLD + 50))).toBe(false);
    expect(shouldAttachLongPastedText("a".repeat(LONG_PASTE_CHAR_THRESHOLD))).toBe(true);
  });

  it("picks unique pasted-text.txt filenames across existing attachments", () => {
    expect(nextLongPasteFileName([])).toBe("pasted-text.txt");
    expect(nextLongPasteFileName(["README.md", "pasted-text.txt"])).toBe("pasted-text-2.txt");
    expect(nextLongPasteFileName(["Pasted-Text.TXT", "pasted-text-2.txt"])).toBe(
      "pasted-text-3.txt",
    );
  });

  it("creates a UTF-8 text/plain SelectedFile for uploadSelectedFiles", async () => {
    const content = `日志输出\n${"x".repeat(LONG_PASTE_CHAR_THRESHOLD)}`;
    const file = createLongPasteTextFile(content, ["pasted-text.txt"]);
    expect(file.fileName).toBe("pasted-text-2.txt");
    expect(file.mimeType).toBe("text/plain");
    const bytes = await file.readBytes(null);
    expect(new TextDecoder().decode(bytes)).toBe(content);
  });

  it("extracts a large native insertion at the start, middle, end, or over a selection", () => {
    const payload = `Error stack:\n${"frame\n".repeat(800)}`;
    expect(payload.length).toBeGreaterThanOrEqual(LONG_PASTE_CHAR_THRESHOLD);

    expect(extractNativeLongPasteInsertion("", payload)).toEqual({
      pastedText: payload,
      restoredText: "",
    });
    expect(
      extractNativeLongPasteInsertion("please inspect: ", `please inspect: ${payload}`),
    ).toEqual({
      pastedText: payload,
      restoredText: "please inspect: ",
    });
    expect(extractNativeLongPasteInsertion("before after", `before ${payload} after`)).toEqual({
      pastedText: `${payload} `,
      restoredText: "before after",
    });
    expect(
      extractNativeLongPasteInsertion("before [sel] after", `before ${payload} after`),
    ).toEqual({
      pastedText: payload,
      restoredText: "before [sel] after",
    });
    expect(extractNativeLongPasteInsertion("hello", "hello world")).toBeNull();
  });
});
