import { describe, expect, it } from "vitest";
import { WORKSPACE_FILE_DRAG_MIME } from "@/attachments/workspace-file-drag";
import { evaluateDropIntent } from "./use-drop-listeners";

describe("evaluateDropIntent", () => {
  it("uses attachment mode for plain OS file drops and path mode when Shift is held", () => {
    const sink = {
      onFiles: () => {},
      onGenericFiles: () => {},
      onFilePaths: () => {},
    };
    const types = new Set(["Files"]);

    expect(evaluateDropIntent({ types, sink, shiftKey: false })).toEqual({
      accepts: true,
      pathMode: false,
    });
    expect(evaluateDropIntent({ types, sink, shiftKey: true })).toEqual({
      accepts: true,
      pathMode: true,
    });
  });

  it("does not enter path mode for sinks without onFilePaths (e.g. terminal pane)", () => {
    const sink = { onGenericFiles: () => {} };
    const types = new Set(["Files"]);

    expect(evaluateDropIntent({ types, sink, shiftKey: true })).toEqual({
      accepts: true,
      pathMode: false,
    });
  });

  it("allows Shift+drop path insertion even when attachment handlers are omitted", () => {
    const sink = {
      onFilePaths: () => {},
      onWorkspaceFilePath: () => {},
    };

    expect(evaluateDropIntent({ types: new Set(["Files"]), sink, shiftKey: false })).toEqual({
      accepts: false,
      pathMode: false,
    });
    expect(evaluateDropIntent({ types: new Set(["Files"]), sink, shiftKey: true })).toEqual({
      accepts: true,
      pathMode: true,
    });
    expect(
      evaluateDropIntent({ types: new Set([WORKSPACE_FILE_DRAG_MIME]), sink, shiftKey: true }),
    ).toEqual({
      accepts: true,
      pathMode: true,
    });
  });

  it("switches workspace file drags to path mode when Shift is held", () => {
    const sink = {
      onWorkspaceFile: () => {},
      onWorkspaceFilePath: () => {},
    };
    const types = new Set([WORKSPACE_FILE_DRAG_MIME]);

    expect(evaluateDropIntent({ types, sink, shiftKey: false })).toEqual({
      accepts: true,
      pathMode: false,
    });
    expect(evaluateDropIntent({ types, sink, shiftKey: true })).toEqual({
      accepts: true,
      pathMode: true,
    });
  });
});
