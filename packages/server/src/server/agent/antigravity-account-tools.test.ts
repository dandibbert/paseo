import { mkdir, readFile, writeFile } from "node:fs/promises";

import path from "node:path";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AntigravityAccountTools } from "./antigravity-account-tools.js";
import { createTempDir, removeTempDir } from "../../test-utils/temp-dir.js";

let root: string;
let providers: Record<string, unknown>;
let tools: AntigravityAccountTools;

beforeEach(async () => {
  root = await createTempDir("agy-accounts-", { cleanup: "manual" });
  const home = path.join(root, "home");
  await mkdir(path.join(home, ".gemini", "antigravity-cli", "mcp", "docs"), { recursive: true });
  await writeFile(
    path.join(home, ".gemini", "antigravity-cli", "mcp", "docs", "server.json"),
    "{}",
  );
  const imported = path.join(root, "profiles", "imported");
  const created = path.join(root, "profiles", "created");
  await mkdir(imported, { recursive: true });
  await mkdir(created, { recursive: true });
  providers = {
    claude: { enabled: true },
    imported: {
      extends: "antigravity",
      label: "Imported",
      command: ["/opt/t3/versions/abc/antigravity", "acp", "--app-data-dir", "antigravity-acp"],
      env: { GEMINI_HOME: imported },
    },
    created: { extends: "antigravity", label: "Created", env: { GEMINI_HOME: created } },
  };
  const config = {
    get: () => ({ providers }),
    patch: async (patch: { providers?: Record<string, Record<string, unknown>> }) => {
      for (const [id, entry] of Object.entries(patch.providers ?? {}))
        providers[id] = { ...(providers[id] as object), ...entry };
    },
  };
  tools = new AntigravityAccountTools(config, pino({ level: "silent" }), home);
});

afterEach(async () => {
  await removeTempDir(root);
});

describe("AntigravityAccountTools", () => {
  it("copies MCP servers into each account's own agy app data folder", async () => {
    await tools.sync();

    expect(
      await readFile(
        path.join(root, "profiles", "imported", "antigravity-acp", "mcp", "docs", "server.json"),
        "utf8",
      ),
    ).toBe("{}");
    expect(
      await readFile(
        path.join(root, "profiles", "created", "antigravity-cli", "mcp", "docs", "server.json"),
        "utf8",
      ),
    ).toBe("{}");
  });

  it("points an account at the shared agy and keeps its launch arguments", async () => {
    await tools.useSharedBinary("imported");

    expect((providers.imported as { command: string[] }).command).toEqual([
      "agy",
      "acp",
      "--app-data-dir",
      "antigravity-acp",
    ]);
    await expect(tools.useSharedBinary("claude")).rejects.toThrow(/not an Antigravity account/);
  });

  it("follows the default account's pinned agy release", async () => {
    providers.antigravity = {
      command: ["/home/me/.paseo/antigravity/versions/1.6.0-abc/agy", "acp"],
      env: { AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
    };

    await tools.useSharedBinary("created");

    expect(providers.created).toMatchObject({
      command: ["/home/me/.paseo/antigravity/versions/1.6.0-abc/agy", "acp"],
      env: { AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
    });
    expect((providers.created as { env: Record<string, string> }).env.GEMINI_HOME).toBe(
      path.join(root, "profiles", "created"),
    );
  });

  it("reports each account, flagging one pinned to a binary that does not exist", async () => {
    const status = await tools.status();

    expect(status.items).toEqual([{ key: "mcp:docs", kind: "mcp", name: "docs" }]);
    expect(status.accounts.map((account) => account.provider)).toEqual(["imported", "created"]);
    const imported = status.accounts[0];
    expect(imported.binary).toMatchObject({
      command: "/opt/t3/versions/abc/antigravity",
      path: null,
      shared: false,
    });
    expect(imported.items).toEqual([
      { key: "mcp:docs", kind: "mcp", name: "docs", state: "missing" },
    ]);
  });

  it("syncs only Antigravity accounts before launch", async () => {
    await tools.prepareLaunch("claude");
    await tools.prepareLaunch("created");

    expect(
      await readFile(
        path.join(root, "profiles", "created", "antigravity-cli", "mcp", "docs", "server.json"),
        "utf8",
      ),
    ).toBe("{}");
  });
});
