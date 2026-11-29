import { describe, expect, it } from "vitest";
import { resolvePersonalServerId } from "./personal-space-store";

describe("resolvePersonalServerId", () => {
  it("opens the pinned host while it still has a personal space", () => {
    expect(
      resolvePersonalServerId({
        pinnedServerId: "mini",
        activeServerId: "m5",
        supportedServerIds: ["m5", "mini"],
      }),
    ).toBe("mini");
  });

  it("falls back to the open workspace's host, then the first host", () => {
    expect(
      resolvePersonalServerId({
        pinnedServerId: "gone",
        activeServerId: "m5",
        supportedServerIds: ["mini", "m5"],
      }),
    ).toBe("m5");
    expect(
      resolvePersonalServerId({
        pinnedServerId: null,
        activeServerId: "old-host",
        supportedServerIds: ["mini", "m5"],
      }),
    ).toBe("mini");
  });

  it("has nothing to open when no host supports a personal space", () => {
    expect(
      resolvePersonalServerId({
        pinnedServerId: "mini",
        activeServerId: null,
        supportedServerIds: [],
      }),
    ).toBeNull();
  });
});
