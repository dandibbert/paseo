import { describe, expect, it } from "vitest";
import type { DroppedItem } from "@/components/file-drop/types";
import type { DesktopHostBridge } from "@/desktop/host";
import {
  extractDroppedLocalPaths,
  formatComposerDroppedPath,
  formatComposerDroppedPaths,
  insertDroppedPathsAtSelection,
} from "./dropped-file-paths";

function createBridge(map: Map<File, string>): DesktopHostBridge {
  return {
    webUtils: {
      getPathForFile: (file: File) => map.get(file) ?? "",
    },
  } as unknown as DesktopHostBridge;
}

describe("extractDroppedLocalPaths", () => {
  it("extracts paths from desktop-path items and Electron webUtils.getPathForFile", () => {
    const fileA = new File(["a"], "alpha.ts");
    const folder = new File([], "My Folder");
    const bridge = createBridge(
      new Map([
        [fileA, "/Users/dan/repo/alpha.ts"],
        [folder, "/Users/dan/My Folder"],
      ]),
    );
    const items: DroppedItem[] = [
      { kind: "desktop-path", path: "/Users/dan/direct.md" },
      { kind: "web-file", file: fileA },
      { kind: "web-file", file: folder },
    ];

    expect(extractDroppedLocalPaths(items, bridge)).toEqual([
      "/Users/dan/direct.md",
      "/Users/dan/repo/alpha.ts",
      "/Users/dan/My Folder",
    ]);
  });

  it("falls back to legacy Electron File.path when webUtils is unavailable", () => {
    const file = new File(["x"], "note.txt");
    Object.defineProperty(file, "path", { value: "/tmp/note.txt" });

    expect(extractDroppedLocalPaths([{ kind: "web-file", file }], null)).toEqual(["/tmp/note.txt"]);
  });

  it("returns empty array when browser File objects have no local filesystem path", () => {
    const file = new File(["x"], "plain-web.png", { type: "image/png" });

    expect(extractDroppedLocalPaths([{ kind: "web-file", file }], null)).toEqual([]);
  });
});

describe("formatComposerDroppedPath", () => {
  it("keeps plain POSIX and CJK paths unquoted", () => {
    expect(formatComposerDroppedPath("/Users/dan/repo/src/index.ts")).toBe(
      "/Users/dan/repo/src/index.ts",
    );
    expect(formatComposerDroppedPath("/Users/dan/文档/项目_v2/说明.md")).toBe(
      "/Users/dan/文档/项目_v2/说明.md",
    );
  });

  it("quotes POSIX paths containing spaces, quotes, or shell metacharacters", () => {
    expect(formatComposerDroppedPath("/Users/dan/My Folder/hello world.png")).toBe(
      "'/Users/dan/My Folder/hello world.png'",
    );
    expect(formatComposerDroppedPath("/Users/dan/it's $100 (final).txt")).toBe(
      "'/Users/dan/it'\\''s $100 (final).txt'",
    );
  });

  it("keeps plain Windows paths unquoted and double-quotes ones with spaces", () => {
    expect(formatComposerDroppedPath("C:\\Users\\dan\\app.ts")).toBe("C:\\Users\\dan\\app.ts");
    expect(formatComposerDroppedPath("C:\\Users\\dan\\My Docs\\report.pdf")).toBe(
      '"C:\\Users\\dan\\My Docs\\report.pdf"',
    );
  });

  it("joins multiple paths with spaces", () => {
    expect(formatComposerDroppedPaths(["/Users/dan/a.ts", "/Users/dan/my dir/b c.ts"])).toBe(
      "/Users/dan/a.ts '/Users/dan/my dir/b c.ts'",
    );
  });
});

describe("insertDroppedPathsAtSelection", () => {
  it("inserts at empty composer with trailing space ready for further input", () => {
    expect(
      insertDroppedPathsAtSelection({ text: "", selection: { start: 0, end: 0 } }, [
        "/Users/dan/a.ts",
      ]),
    ).toEqual({
      text: "/Users/dan/a.ts ",
      selection: { start: 16, end: 16 },
    });
  });

  it("pads leading and trailing spaces when inserting at the end of existing text", () => {
    expect(
      insertDroppedPathsAtSelection({ text: "请查看", selection: { start: 3, end: 3 } }, [
        "/Users/dan/My Folder/a.ts",
      ]),
    ).toEqual({
      text: "请查看 '/Users/dan/My Folder/a.ts' ",
      selection: { start: 32, end: 32 },
    });
  });

  it("inserts at caret mid-sentence without doubling existing spaces", () => {
    expect(
      insertDroppedPathsAtSelection({ text: "把  复制到这里", selection: { start: 2, end: 2 } }, [
        "/Users/dan/file.txt",
      ]),
    ).toEqual({
      text: "把 /Users/dan/file.txt 复制到这里",
      selection: { start: 21, end: 21 },
    });
  });

  it("pads both sides when inserting directly between non-whitespace characters", () => {
    expect(
      insertDroppedPathsAtSelection({ text: "看这里再改", selection: { start: 3, end: 3 } }, [
        "/tmp/a.txt",
      ]),
    ).toEqual({
      text: "看这里 /tmp/a.txt 再改",
      selection: { start: 15, end: 15 },
    });
  });

  it("replaces an active selection range and works cleanly in ! shell drafts", () => {
    expect(
      insertDroppedPathsAtSelection({ text: "!cat OLD", selection: { start: 5, end: 8 } }, [
        "/Users/dan/my file.log",
      ]),
    ).toEqual({
      text: "!cat '/Users/dan/my file.log' ",
      selection: { start: 30, end: 30 },
    });
  });
});
