import { antigravityReleaseAsset, selectAntigravityRelease } from "./install-antigravity.js";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { importT3AntigravityProfiles } from "./import-t3-antigravity.js";
import {
  copyT3AntigravityHistory,
  indexT3TranscriptAttachments,
  readT3AntigravityHistory,
  readT3TranscriptAttachment,
  readT3AntigravityTranscripts,
} from "./t3-antigravity-history.js";

it("reads completed T3 messages and attachment-only prompts", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "paseo-import-agy-transcript-"));
  const filename = path.join(root, "statev2.sqlite");
  const db = new DatabaseSync(filename);
  try {
    db.exec(`
      CREATE TABLE projection_projects(project_id TEXT, workspace_root TEXT);
      CREATE TABLE orchestration_v2_projection_threads(
        thread_id TEXT, project_id TEXT, default_provider TEXT, title TEXT, payload_json TEXT,
        deleted_at TEXT
      );
      CREATE TABLE orchestration_v2_projection_messages(
        thread_id TEXT, message_id TEXT, role TEXT, created_at TEXT, streaming INTEGER, payload_json TEXT
      );
      CREATE TABLE orchestration_v2_projection_turn_items(
        thread_id TEXT, turn_item_id TEXT, type TEXT, status TEXT, updated_at TEXT,
        ordinal INTEGER, payload_json TEXT
      );
      INSERT INTO orchestration_v2_projection_threads VALUES ('thread', 'work', 'agy-work', 'Title', '{}', NULL);
      INSERT INTO orchestration_v2_projection_threads VALUES ('other', 'work', 'codex', 'Other', '{}', NULL);
      INSERT INTO orchestration_v2_projection_messages VALUES
        ('thread', 'reply', 'assistant', '2026-12-01T12:01:00Z', 0, '{"text":"answer"}'),
        ('thread', 'question', 'user', '2026-12-01T12:00:00Z', 0, '{"text":"question"}'),
        ('thread', 'partial', 'assistant', '2026-12-01T12:01:01Z', 1, '{"text":"in progress"}');
      INSERT INTO orchestration_v2_projection_turn_items VALUES
        ('thread', 'command', 'command_execution', 'completed', '2026-12-01T12:00:58Z', 2,
         '{"startedAt":"2026-12-01T12:00:30Z","input":"pwd","output":"/project","exitCode":0}'),
        ('thread', 'other', 'dynamic_tool', 'running', '2026-12-01T12:00:59Z', 3, '{"toolName":"working"}'),
        ('thread', 'before', 'command_execution', 'completed', '2026-12-01T11:59:00Z', 1, '{"input":"old"}');
    `);
    db.prepare("INSERT INTO projection_projects VALUES ('work', ?)").run(root);
    const attachment = {
      type: "image",
      id: "image-1",
      name: "camera.jpg",
      mimeType: "image/jpeg",
      sizeBytes: 3,
    };
    db.prepare(
      "INSERT INTO orchestration_v2_projection_messages VALUES ('thread', 'attached', 'user', '2026-12-01T12:02:00Z', 0, ?)",
    ).run(JSON.stringify({ text: "", attachments: [attachment] }));
    const instances = new Set(["agy-work"]);
    expect(await readT3AntigravityTranscripts(filename, instances, new Set())).toEqual([
      {
        cwd: root,
        instanceId: "agy-work",
        threadId: "thread",
        transcript: {
          title: "Title",
          tools: [
            {
              timestamp: "2026-12-01T12:00:30.000Z",
              item: expect.objectContaining({
                type: "tool_call",
                status: "completed",
                name: "shell",
                detail: expect.objectContaining({
                  type: "shell",
                  command: "pwd",
                  output: "/project",
                }),
              }),
            },
          ],
          messages: [
            { role: "user", text: "question", timestamp: "2026-12-01T12:00:00.000Z" },
            { role: "assistant", text: "answer", timestamp: "2026-12-01T12:01:00.000Z" },
            {
              role: "user",
              text: "",
              timestamp: "2026-12-01T12:02:00.000Z",
              attachments: [attachment],
            },
          ],
        },
      },
    ]);
    expect(await readT3AntigravityTranscripts(filename, instances, new Set(["thread"]))).toEqual(
      [],
    );
    const directory = path.join(root, "attachments");
    await mkdir(directory);
    await writeFile(path.join(directory, "image-1.jpg"), "abc");
    if (process.platform !== "win32") {
      await symlink(filename, path.join(directory, "outside.jpg"));
    }
    const files = await indexT3TranscriptAttachments(root);
    expect(await readT3TranscriptAttachment(files, attachment, 3)).toEqual({
      metadata: attachment,
      bytes: Buffer.from("abc"),
    });
    expect(await readT3TranscriptAttachment(files, attachment, 2)).toBeUndefined();
    expect(
      await readT3TranscriptAttachment(files, { ...attachment, id: "outside" }, 3),
    ).toBeUndefined();
    expect(
      await readT3TranscriptAttachment(files, { ...attachment, id: "../image-1" }, 3),
    ).toBeUndefined();
    await rm(path.join(directory, "image-1.jpg"));
    expect(await readT3TranscriptAttachment(files, attachment, 3)).toBeUndefined();
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("snapshots committed native records and keeps existing Paseo data on retry", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "paseo-import-agy-history-"));
  const state = new DatabaseSync(path.join(root, "statev2.sqlite"));
  try {
    const source = path.join(root, "t3");
    const destination = path.join(root, "paseo");
    const session = path.join("conversations", "native-session.db");
    await Promise.all([
      mkdir(path.join(source, "conversations"), { recursive: true }),
      mkdir(path.join(source, "brain", "native-session"), { recursive: true }),
      mkdir(destination),
    ]);
    await writeFile(
      path.join(source, "brain", "native-session", "transcript.jsonl"),
      "T3 transcript",
    );
    state.exec(`
      CREATE TABLE projection_projects(project_id TEXT, workspace_root TEXT);
      CREATE TABLE orchestration_v2_projection_threads(
        thread_id TEXT, project_id TEXT, payload_json TEXT, deleted_at TEXT
      );
      CREATE TABLE orchestration_v2_projection_provider_threads(
        provider_thread_id TEXT, thread_id TEXT, provider TEXT, driver TEXT,
        owner_node_id TEXT, payload_json TEXT, updated_at TEXT
      );
      INSERT INTO orchestration_v2_projection_threads VALUES ('thread', NULL, '{}', NULL);
    `);
    state.prepare("INSERT INTO projection_projects VALUES ('project', ?)").run(root);
    state.exec("UPDATE orchestration_v2_projection_threads SET project_id = 'project'");
    const insert = state.prepare(
      "INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, 'thread', 'work', 'antigravity', ?, ?, '2026-12-01')",
    );
    const payload = (nativeId: string) =>
      JSON.stringify({
        driver: "antigravity",
        providerInstanceId: "work",
        nativeThreadRef: { driver: "antigravity", nativeId, strength: "strong" },
      });
    insert.run("parent", null, payload("native-session"));
    insert.run("child", "owner", payload("another-session"));
    insert.run("broken", null, payload("../outside"));
    expect(await readT3AntigravityHistory(path.join(root, "statev2.sqlite"))).toEqual({
      sessions: [
        { threadId: "thread", instanceId: "work", sessionId: "native-session", cwd: root },
      ],
      skipped: 1,
    });

    const native = new DatabaseSync(path.join(source, session));
    try {
      native.exec("PRAGMA journal_mode = WAL; CREATE TABLE messages(text TEXT);");
      native.exec("INSERT INTO messages VALUES ('committed');");
      expect(await copyT3AntigravityHistory(source, destination)).toEqual(
        new Set(["native-session"]),
      );
      expect(
        await readFile(
          path.join(destination, "brain", "native-session", "transcript.jsonl"),
          "utf8",
        ),
      ).toBe("T3 transcript");
      const imported = new DatabaseSync(path.join(destination, session));
      try {
        expect(imported.prepare("SELECT text FROM messages").get()?.text).toBe("committed");
        imported.exec("UPDATE messages SET text = 'modified in Paseo'");
        await copyT3AntigravityHistory(source, destination);
        expect(imported.prepare("SELECT text FROM messages").get()?.text).toBe("modified in Paseo");
      } finally {
        imported.close();
      }
    } finally {
      native.close();
    }
  } finally {
    state.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("copies local T3 file logins and API keys into separate profiles without exposing them in config", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "paseo-import-agy-"));
  try {
    const stateDir = path.join(root, "t3");
    const paseoHome = path.join(root, "paseo");
    const t3Token = path.join(
      stateDir,
      "providers",
      "antigravity",
      createHash("sha256").update("google").digest("hex"),
      "antigravity-acp",
      "antigravity-oauth-token",
    );
    const secrets = path.join(stateDir, "secrets");
    const managedTools = path.join(
      root,
      "tools",
      "antigravity-acp",
      `${process.platform}-${process.arch}`,
    );
    const releaseId = "a".repeat(64);
    const managedBinary = path.join(
      managedTools,
      "versions",
      releaseId,
      process.platform === "win32" ? "agy.exe" : "antigravity",
    );
    await Promise.all([
      mkdir(path.dirname(t3Token), { recursive: true }),
      mkdir(secrets, { recursive: true }),
    ]);
    await writeFile(t3Token, "oauth-fixture");
    await mkdir(path.dirname(managedBinary), { recursive: true });
    await writeFile(managedBinary, "fake agy", { mode: 0o700 });
    await writeFile(path.join(managedTools, "active.json"), JSON.stringify({ releaseId }));
    const encoded = ["enterprise", "antigravity", "apiKey"].map((value) =>
      Buffer.from(value).toString("base64url"),
    );
    await writeFile(
      path.join(secrets, `provider-config-${encoded.join("-")}.bin`),
      "api-key-fixture",
    );
    const envKey = ["google", "EXAMPLE_SECRET"].map((value) =>
      Buffer.from(value).toString("base64url"),
    );
    await writeFile(
      path.join(secrets, `provider-env-${envKey.join("-")}.bin`),
      "secret-env-fixture",
    );
    await writeFile(
      path.join(stateDir, "settings.json"),
      JSON.stringify({
        providerInstances: {
          google: {
            driver: "antigravity",
            enabled: true,
            displayName: "Personal",
            config: {},
            environment: [
              { name: "EXAMPLE_SECRET", value: "••••••", sensitive: true },
              { name: "EXAMPLE_MODE", value: "work" },
              { name: "EXTERNAL_STORE", secret: { provider: "vault" } },
            ],
          },
          enterprise: {
            driver: "antigravity",
            enabled: false,
            displayName: "Enterprise",
            config: {
              authMethod: "agent-platform",
              apiKey: "••••••",
              gcpLocation: "us-central1",
              binaryPath: "/tools/agy",
              customModels: [{ slug: "custom-model", name: "Custom" }],
            },
          },
          other: { driver: "codex", enabled: true },
          keyring: { driver: "antigravity", enabled: true, displayName: "Keyring" },
        },
      }),
    );
    const result = await importT3AntigravityProfiles({
      stateDir,
      paseoHome,
      existingProviders: {},
    });
    const [personal, enterprise] = result.accounts;
    expect(result.accounts.map((account) => [account.label, account.result])).toEqual([
      ["Personal", "copied"],
      ["Enterprise", "copied"],
      ["Keyring", "sign-in required"],
    ]);
    const personalProvider = result.providers[personal!.id]!;
    const enterpriseProvider = result.providers[enterprise!.id]!;
    expect(personalProvider).toMatchObject({
      extends: "antigravity",
      enabled: true,
      command: [managedBinary, "acp", "--app-data-dir", "antigravity-acp"],
      env: { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" },
    });
    expect(enterpriseProvider).toMatchObject({
      extends: "antigravity",
      enabled: false,
      command: ["/tools/agy", "acp", "--app-data-dir", "antigravity-acp"],
      env: { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1", PASEO_AGY_API_KEY_ENV: "GOOGLE_API_KEY" },
      additionalModels: [{ id: "custom-model", label: "Custom" }],
    });
    expect(
      new Set(Object.values(result.providers).map((provider) => provider.env.GEMINI_HOME)).size,
    ).toBe(3);
    const copiedToken = path.join(
      personalProvider.env.GEMINI_HOME!,
      "antigravity-acp",
      "antigravity-oauth-token",
    );
    const copiedKey = path.join(enterpriseProvider.env.GEMINI_HOME!, "paseo-api-key");
    expect(await readFile(copiedToken, "utf8")).toBe("oauth-fixture");
    expect(await readFile(copiedKey, "utf8")).toBe("api-key-fixture");
    expect(
      await readFile(path.join(personal!.profile, "paseo-env.json"), "utf8").then(JSON.parse),
    ).toEqual({ EXAMPLE_SECRET: "secret-env-fixture", EXAMPLE_MODE: "work" });
    expect(personal?.unresolvedEnv).toEqual(["EXTERNAL_STORE"]);
    expect(
      await readFile(
        path.join(enterpriseProvider.env.GEMINI_HOME!, "antigravity-acp", "settings.json"),
        "utf8",
      ).then(JSON.parse),
    ).toEqual({ auth: { type: "agent-platform" }, gcp: { location: "us-central1" } });
    if (process.platform !== "win32") {
      expect((await stat(copiedKey)).mode & 0o777).toBe(0o600);
      expect((await stat(copiedToken)).mode & 0o777).toBe(0o600);
    }
    expect(JSON.stringify(result)).not.toMatch(/oauth-fixture|api-key-fixture|secret-env-fixture/);
    await writeFile(copiedToken, "refreshed-by-paseo");
    await expect(
      importT3AntigravityProfiles({
        stateDir,
        paseoHome,
        existingProviders: result.providers,
      }),
    ).resolves.toMatchObject({
      providers: {},
      accounts: result.accounts.map(({ id, label, profile }) => ({
        id,
        label,
        profile,
        result: "already imported",
      })),
    });
    expect(await readFile(copiedToken, "utf8")).toBe("refreshed-by-paseo");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("selects a pinned official archive only when its digest is available", () => {
  const name = antigravityReleaseAsset("linux", "x64", true);
  expect(name).toBe("agy_cli_linux_x64_musl.tar.gz");
  expect(antigravityReleaseAsset("win32", "arm64")).toBe("agy_cli_windows_arm64.zip");
  const digest = "f".repeat(64);
  const release = { tag_name: "1.5.21", assets: [{ name, size: 100, digest: `sha256:${digest}` }] };
  expect(selectAntigravityRelease(release, name, "1.5.21")).toMatchObject({ digest, name });
  expect(() => selectAntigravityRelease(release, name, "1.5.20")).toThrow("did not match");
  expect(() =>
    selectAntigravityRelease({ ...release, assets: [{ name, size: 100 }] }, name),
  ).toThrow("No verified");
});
