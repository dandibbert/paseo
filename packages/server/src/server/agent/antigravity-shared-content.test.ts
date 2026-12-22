import { mkdir, readFile, stat, symlink, writeFile } from "node:fs/promises";

import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  readSharedContentStatus,
  setSharedItemExcluded,
  syncSharedContent,
  type AntigravityAccountLayout,
} from "./antigravity-shared-content.js";
import { createTempDir, removeTempDir } from "../../test-utils/temp-dir.js";

let root: string;
let source: string;
let account: AntigravityAccountLayout;

async function put(file: string, content: string) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
}

function states(items: { key: string; state: string }[]) {
  return Object.fromEntries(items.map((item) => [item.key, item.state]));
}

beforeEach(async () => {
  root = await createTempDir("agy-shared-", { cleanup: "manual" });
  source = path.join(root, "gemini");
  const profile = path.join(root, "profiles", "work");
  account = { profile, appData: path.join(profile, "antigravity-acp") };
  await mkdir(profile, { recursive: true });
  await put(
    path.join(source, "config", "plugins", "agy-fast", "plugin.json"),
    '{"name":"agy-fast"}',
  );
  await put(path.join(source, "config", "plugins", "agy-fast", ".git", "HEAD"), "ref: main");
  await put(path.join(source, "config", "skills", "review", "SKILL.md"), "# Review");
  await put(path.join(source, "GEMINI.md"), "Be brief.");
  await put(path.join(source, "antigravity-cli", "mcp", "docs", "server.json"), "{}");
});

afterEach(async () => {
  await removeTempDir(root);
});

describe("Antigravity shared content", () => {
  it("copies the default account's plugins, skills, rules and MCP servers into an account", async () => {
    expect(states(await readSharedContentStatus({ sourceRoot: source, account }))).toEqual({
      "plugin:agy-fast": "missing",
      "skill:review": "missing",
      "rule:GEMINI.md": "missing",
      "mcp:docs": "missing",
    });

    await syncSharedContent({ sourceRoot: source, account });

    const profile = account.profile;
    expect(await readFile(path.join(profile, "config/plugins/agy-fast/plugin.json"), "utf8")).toBe(
      '{"name":"agy-fast"}',
    );
    await expect(stat(path.join(profile, "config/plugins/agy-fast/.git"))).rejects.toThrow();
    expect(await readFile(path.join(profile, "config/skills/review/SKILL.md"), "utf8")).toBe(
      "# Review",
    );
    expect(await readFile(path.join(profile, "GEMINI.md"), "utf8")).toBe("Be brief.");
    expect(await readFile(path.join(account.appData, "mcp/docs/server.json"), "utf8")).toBe("{}");
    expect(
      Object.values(states(await readSharedContentStatus({ sourceRoot: source, account }))),
    ).toEqual(["synced", "synced", "synced", "synced"]);
  });

  it("updates a copy after the source changes, and deletes it once the source drops it", async () => {
    await syncSharedContent({ sourceRoot: source, account });
    await put(path.join(source, "GEMINI.md"), "Be thorough.");
    expect(
      states(await readSharedContentStatus({ sourceRoot: source, account }))["rule:GEMINI.md"],
    ).toBe("outdated");

    await syncSharedContent({ sourceRoot: source, account });
    expect(await readFile(path.join(account.profile, "GEMINI.md"), "utf8")).toBe("Be thorough.");

    await removeTempDir(path.join(source, "config", "skills", "review"));
    expect(
      states(await readSharedContentStatus({ sourceRoot: source, account }))["skill:review"],
    ).toBe("removed");
    await syncSharedContent({ sourceRoot: source, account });
    await expect(stat(path.join(account.profile, "config/skills/review"))).rejects.toThrow();
  });

  it("leaves an item the account already had under the same name", async () => {
    await put(path.join(account.profile, "GEMINI.md"), "Account rules.");

    const result = await syncSharedContent({ sourceRoot: source, account });

    expect(states(result)["rule:GEMINI.md"]).toBe("local");
    expect(await readFile(path.join(account.profile, "GEMINI.md"), "utf8")).toBe("Account rules.");
  });

  it("removes an excluded copy and keeps it out until included again", async () => {
    await syncSharedContent({ sourceRoot: source, account });
    await setSharedItemExcluded(account.profile, "plugin:agy-fast", true);
    await syncSharedContent({ sourceRoot: source, account });

    await expect(stat(path.join(account.profile, "config/plugins/agy-fast"))).rejects.toThrow();
    expect(
      states(await readSharedContentStatus({ sourceRoot: source, account }))["plugin:agy-fast"],
    ).toBe("excluded");

    await setSharedItemExcluded(account.profile, "plugin:agy-fast", false);
    await syncSharedContent({ sourceRoot: source, account });
    expect((await stat(path.join(account.profile, "config/plugins/agy-fast"))).isDirectory()).toBe(
      true,
    );
  });

  it("carries the default account's plugin preference and keeps the account's other settings", async () => {
    await put(
      path.join(source, "config", "config.json"),
      JSON.stringify({ plugins: { "agy-fast": { enabled: false } } }),
    );
    await put(
      path.join(account.profile, "config", "config.json"),
      JSON.stringify({ theme: "dark" }),
    );

    await syncSharedContent({ sourceRoot: source, account });

    expect(
      JSON.parse(await readFile(path.join(account.profile, "config", "config.json"), "utf8")),
    ).toEqual({ theme: "dark", plugins: { "agy-fast": { enabled: false } } });
  });

  it("does nothing for the default account itself", async () => {
    expect(
      await syncSharedContent({
        sourceRoot: source,
        account: { profile: source, appData: source },
      }),
    ).toEqual([]);
  });

  it("refuses to write through an account folder linked into the default account", async () => {
    await mkdir(path.join(account.profile, "config"), { recursive: true });
    await symlink(
      path.join(source, "config", "skills"),
      path.join(account.profile, "config", "skills"),
    );

    const result = await syncSharedContent({ sourceRoot: source, account });

    expect(states(result)["skill:review"]).toBe("synced");
    await put(path.join(source, "config", "skills", "review", "SKILL.md"), "# Review v2");
    const second = await syncSharedContent({ sourceRoot: source, account });
    // The linked folder already shows the source, so nothing is copied or deleted through it.
    expect(states(second)["skill:review"]).toBe("synced");
    expect(await readFile(path.join(source, "config/skills/review/SKILL.md"), "utf8")).toBe(
      "# Review v2",
    );
  });
});
