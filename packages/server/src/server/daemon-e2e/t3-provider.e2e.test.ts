import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";

import path from "node:path";
import { expect, test } from "vitest";
import { prepareAgyLaunch } from "../../../../../plugins/antigravity-provider/server/launch.js";
import { FakeT3, run, turnItem } from "../../../../../plugins/t3-provider/test/fake-t3.js";
import { BuiltinPluginLoader } from "../plugins/builtin/index.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { runGitCommand } from "../../utils/run-git-command.js";
import { createTempDir, removeTempDir } from "../../test-utils/temp-dir.js";

test("an agent on Antigravity via T3 runs its prompt through the T3 server", async () => {
  const root = await createTempDir("paseo-t3-e2e-", { cleanup: "manual" });
  const cwd = path.join(root, "project");
  await mkdir(cwd);
  const t3 = await new FakeT3().start();
  const daemon = await createTestPaseoDaemon({
    agentClients: {},
    mcpEnabled: false,
    builtinPlugins: new BuiltinPluginLoader(undefined, ["t3-provider"]),
    providerOverrides: {
      "antigravity-t3": {
        // Any resolvable executable: the pairing URL means `t3 pair` never runs.
        command: [process.execPath],
        env: { T3_PAIRING_URL: t3.pairingUrl, PASEO_HOME: path.join(root, "paseo-home") },
      },
    },
  });
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${daemon.port}/ws`,
    appVersion: "0.17.1",
  });
  try {
    await client.connect();
    await client.fetchAgents({ subscribe: {} });
    await client.patchDaemonConfig({ providers: { "antigravity-t3": { enabled: false } } });
    await expect
      .poll(
        async () =>
          (await client.getProvidersSnapshot({ cwd: root })).entries.find(
            (entry) => entry.provider === "antigravity-t3",
          )?.enabled,
        { timeout: 10_000 },
      )
      .toBe(false);
    await client.patchDaemonConfig({ providers: { "antigravity-t3": { enabled: true } } });
    await client.refreshProvidersSnapshot({ cwd: root, providers: ["antigravity-t3"] });
    const snapshot = await client.getProvidersSnapshot({ cwd: root });
    const entry = snapshot.entries.find((candidate) => candidate.provider === "antigravity-t3");
    expect(entry?.status, entry?.error ?? "T3 provider did not become ready").toBe("ready");

    const agent = await client.createAgent({ provider: "antigravity-t3", cwd, title: "T3 E2E" });
    expect(agent.model).toBe("antigravity::gemini-4-pro");
    await client.sendMessage(agent.id, "Say hi");

    const deadline = Date.now() + 10_000;
    while (!t3.requests.some((request) => request.tag === "orchestration.subscribeThread")) {
      if (Date.now() > deadline) throw new Error("Paseo never subscribed to the T3 thread");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const launch = t3.requests.find((request) => request.tag === "orchestration.launchThread");
    if (!launch) throw new Error("Paseo never launched a T3 thread");
    const messageId = (launch.payload.initialMessage as { messageId: string }).messageId;
    t3.emit("run.updated", run({ userMessageId: messageId, status: "running" }));
    t3.emit(
      "turn-item.updated",
      turnItem({
        id: "a1",
        type: "assistant_message",
        messageId: "m2",
        text: "T3_E2E_OK",
        streaming: false,
        ordinal: 2,
      }),
    );
    t3.emit("provider-turn.updated", {
      id: "pt-1",
      runAttemptId: "attempt-1",
      status: "completed",
      tokenUsage: { usedTokens: 52_000, maxTokens: 1_000_000, updatedAt: "2026-11-22T00:00:01Z" },
      turnTokenUsage: {
        usageScope: "main_agent",
        usageStatus: "complete",
        hasSubagents: false,
        inputTokens: 40_000,
        cachedInputTokens: 30_000,
        outputTokens: 1_200,
      },
    });
    t3.emit(
      "run.updated",
      run({ userMessageId: messageId, status: "completed", activeAttemptId: "attempt-1" }),
    );

    const result = await client.waitForFinish(agent.id, 15_000);
    expect(result.status).toBe("idle");
    // Better Paseo and Paseo's own usage read this when the turn ends.
    expect(result.final?.lastUsage).toEqual({
      inputTokens: 10_000,
      cachedInputTokens: 30_000,
      outputTokens: 1_200,
      contextWindowUsedTokens: 52_000,
      contextWindowMaxTokens: 1_000_000,
    });
    const timeline = await client.fetchAgentTimeline(agent.id, { limit: 100 });
    expect(
      timeline.entries.some(
        (row) => row.item.type === "assistant_message" && row.item.text.includes("T3_E2E_OK"),
      ),
    ).toBe(true);
    expect(t3.tokenRequests.map((request) => request.get("client_label"))).toEqual(["Paseo"]);
  } finally {
    await client.close();
    await daemon.close();
    await t3.stop();
    await removeTempDir(root);
  }
}, 60_000);

test("native AGY profiles hand off a chat and only query quota on demand", async () => {
  const root = await createTempDir("paseo-agy-accounts-e2e-", { cleanup: "manual" });
  const script = path.join(root, "agy.cjs");
  const personal = path.join(root, "personal");
  const work = path.join(root, "work");
  const outsideDirectory = await createTempDir("paseo-agy-outside-", { cleanup: "manual" });
  const capture = path.join(root, "agy.ndjson");
  await Promise.all([mkdir(personal), mkdir(work)]);
  await writeFile(
    script,
    `
    const { appendFileSync } = require("node:fs");
    const { createInterface } = require("node:readline");
    const path = require("node:path");
    const args = process.argv.slice(2);
    const label = path.basename(process.env.GEMINI_HOME);
    const capture = (operation, details) =>
      appendFileSync(process.env.AGY_CAPTURE, JSON.stringify({ label, operation, details }) + "\\n");
    if (args.includes("--version")) {
      console.log("1.5.20");
      process.exit(0);
    }
    if (process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE !== "1") process.exit(2);
    if (args.includes("--prompt")) {
      capture("usage", args);
      console.log(JSON.stringify({
        status: "SUCCESS",
        command: { name: "usage", data: { groups: [{ name: "Gemini", buckets: [{
          id: "weekly", name: "Weekly", window: "weekly", remaining_fraction: label === "personal" ? 0.25 : 0.75,
        }] }] } },
      }));
      process.exit(0);
    }
    if (!args.includes(process.env.GEMINI_HOME)) process.exit(3);
    const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
    let sessions = 0;
    const modes = { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] };
    const configOptions = [{
      id: "model", name: "Model", category: "model", type: "select", currentValue: "gemini",
      options: [{ value: "gemini", name: "Gemini" }],
    }];
    createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method, params } = JSON.parse(line);
      const update = (update) => send({ method: "session/update", params: { sessionId: params.sessionId, update } });
      if (method === "initialize") send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
      if (method === "session/new") {
        const sessionId = label + "-" + (++sessions);
        send({ id, result: {
          sessionId,
          modes,
          configOptions,
        } });
        send({ method: "session/update", params: { sessionId, update: {
          sessionUpdate: "available_commands_update", availableCommands: [],
        } } });
      }
      if (method === "session/load") {
        if (params.sessionId === "imported-native-session") {
          update({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "Imported original prompt" } });
          update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Imported original answer" } });
        }
        send({ id, result: { configOptions, modes } });
        update({ sessionUpdate: "available_commands_update", availableCommands: [] });
      }
      if (method === "session/set_config_option") send({ id, result: { configOptions } });
      if (method === "session/set_mode" || method === "session/close") send({ id, result: {} });
      if (method === "session/prompt") {
        capture("prompt", params.prompt);
        if (params.prompt.some((block) => block.text === "Edit the checkpoint fixture")) {
          require("node:fs").writeFileSync("fixture.txt", "after the test turn\\n");
        }
        update({ sessionUpdate: "session_info_update", title: "Native " + label, updatedAt: "2026-12-01T12:00:00.000Z" });
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Reply from " + label } });
        update({ sessionUpdate: "agent_message_chunk", content: {
          type: "image", mimeType: "image/png", data: "Zml4dHVyZQ=="
        } });
        update({ sessionUpdate: "agent_message_chunk", content: {
          type: "resource_link", uri: "https://example.com/guide", name: "Guide"
        } });
        send({ id, result: {
          stopReason: "end_turn",
          usage: { inputTokens: 10, outputTokens: 4, totalTokens: 14, thoughtTokens: 2, cachedWriteTokens: 3 },
        } });
      }
    });
  `,
  );
  const daemon = await createTestPaseoDaemon({
    agentClients: {},
    mcpEnabled: false,
    builtinPlugins: new BuiltinPluginLoader(undefined, ["antigravity-provider"]),
  });
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  try {
    await client.connect();
    await client.fetchAgents({ subscribe: {} });
    await client.patchDaemonConfig({
      providers: {
        "agy-personal": {
          extends: "antigravity",
          label: "Personal",
          command: [process.execPath, script, "acp"],
          env: { GEMINI_HOME: personal, AGY_CAPTURE: capture },
        },
        "agy-work": {
          extends: "antigravity",
          label: "Work",
          command: [process.execPath, script, "acp"],
          env: { GEMINI_HOME: work, AGY_CAPTURE: capture },
        },
      },
    });
    await client.refreshProvidersSnapshot({ cwd: root, providers: ["agy-personal", "agy-work"] });
    const agent = await client.createAgent({
      provider: "agy-personal",
      cwd: root,
      title: "AGY handoff",
    });
    await client.sendMessage(agent.id, "Remember the first account.");
    expect((await client.waitForFinish(agent.id, 15_000)).status).toBe("idle");
    await expect(
      client.switchAgentProvider(agent.id, {
        provider: "agy-work",
        model: "gemini",
        text: "Continue on the work account.",
      }),
    ).resolves.toMatchObject({ agent: { id: agent.id, provider: "agy-work" } });
    expect((await client.waitForFinish(agent.id, 15_000)).status).toBe("idle");
    const running = (await client.fetchAgents({})).entries.find(
      (entry) => entry.agent.id === agent.id,
    );
    expect(running?.agent).toMatchObject({
      title: "AGY handoff",
      runtimeInfo: { extra: { providerTitle: "Native work" } },
    });
    const rendered = await client.fetchAgentTimeline(agent.id, { limit: 100 });
    const assistantText = rendered.entries
      .flatMap((row) => (row.item.type === "assistant_message" ? [row.item.text] : []))
      .join("");
    expect(assistantText).toContain("![Antigravity attachment.png](<file://");
    expect(assistantText).toContain("[Guide](<https://example.com/guide>)");

    const calls = await readFile(capture, "utf8");
    expect(calls).toContain("Reply from personal");
    expect(calls).toContain("Continue on the work account.");

    const skill = path.join(root, ".agents", "skills", "workspace-guide");
    const outside = path.join(outsideDirectory, "SKILL.md");
    await mkdir(skill, { recursive: true });
    await writeFile(
      path.join(skill, "SKILL.md"),
      "---\nname: workspace-guide\n---\nUse the guide.",
    );
    await writeFile(outside, "Outside the work profile.");
    await symlink(
      path.dirname(outside),
      path.join(root, ".agents", "skills", "outside"),
      "junction",
    );
    const discovered = await client.listProviderSkills(agent.id);
    expect(discovered.skills).toEqual([
      expect.objectContaining({ name: "workspace-guide", previewSupported: true }),
    ]);
    const preview = await client.listProviderSkills(agent.id, {
      previewPath: discovered.skills[0]!.path!,
    });
    expect(preview.skills[0]?.preview).toContain("Use the guide.");
    const invalid = await client.listProviderSkills(agent.id, { previewPath: outside });
    expect(invalid.error).toBeTruthy();

    const cut = randomUUID();
    await client.sendMessage(agent.id, "This line must be removed.", { messageId: cut });
    expect((await client.waitForFinish(agent.id, 15_000)).status).toBe("idle");
    await client.rewindAgent(agent.id, cut, "conversation");
    await daemon.daemon.agentManager.reloadAgentSession(agent.id);
    await client.sendMessage(agent.id, "Continue the retained conversation.");
    expect((await client.waitForFinish(agent.id, 15_000)).status).toBe("idle");
    const afterRewind = await readFile(capture, "utf8");
    const replacement = afterRewind.trim().split("\n").at(-1);
    expect(replacement).toContain("Continue on the work account.");
    expect(replacement).not.toContain("This line must be removed.");
    expect(replacement).toContain("Continue the retained conversation.");

    await daemon.daemon.agentManager.reloadAgentSession(agent.id);
    await client.sendMessage(agent.id, "Do not re-send the saved context.");
    expect((await client.waitForFinish(agent.id, 15_000)).status).toBe("idle");
    const callsAfterReload = await readFile(capture, "utf8");
    expect(callsAfterReload.trim().split("\n").at(-1)).not.toContain("chat-history-summary");

    const passive = await client.listUsageReports();
    expect(
      passive.reports.map((entry) => [entry.account.label, entry.report.status]).sort(),
    ).toEqual([
      ["Personal", "unavailable"],
      ["Work", "unavailable"],
    ]);
    expect(await readFile(capture, "utf8")).toBe(callsAfterReload);
    const agentUsage = await client.listUsageReports({ agentId: agent.id, forceRefresh: true });
    expect(agentUsage.reports.map((entry) => entry.report.windows?.[0]?.usedPct)).toEqual([25]);
    const cached = await client.listUsageReports();
    expect(cached.reports.find((entry) => entry.account.label === "Work")?.report).toMatchObject({
      status: "available",
      windows: [{ usedPct: 25 }],
    });
    const refreshed = await client.listUsageReports({ forceRefresh: true });
    expect(
      refreshed.reports
        .map((entry) => [entry.account.label, entry.report.windows?.[0]?.usedPct])
        .sort(),
    ).toEqual([
      ["Personal", 75],
      ["Work", 25],
    ]);
    const nativeImport = {
      providerId: "agy-work",
      providerHandleId: 'plugin:{"version":1,"data":{"sessionId":"imported-native-session"}}',
      cwd: root,
      labels: { "t3.threadId": "t3-source-thread" },
    };
    const imported = await client.importAgent(nativeImport);
    const importedTimeline = await client.fetchAgentTimeline(imported.id, { limit: 100 });
    expect(importedTimeline.entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          item: expect.objectContaining({
            type: "assistant_message",
            text: "Imported original answer",
          }),
        }),
      ]),
    );
    await expect(client.importAgent(nativeImport)).rejects.toThrow("already imported");
    const { file: importedFile } = await client.uploadFile({
      fileName: "t3-reference.txt",
      mimeType: "text/plain",
      bytes: Buffer.from("T3 file contents"),
    });
    expect(importedFile).not.toBeNull();
    const { file: importedImage } = await client.uploadFile({
      fileName: "t3-screen.png",
      mimeType: "image/png",
      bytes: Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a2k0AAAAASUVORK5CYII=",
        "base64",
      ),
    });
    expect(importedImage).not.toBeNull();
    const transcriptImport = {
      providerId: "agy-work",
      providerHandleId: `t3-transcript:${"a".repeat(64)}`,
      cwd: root,
      antigravityTranscript: {
        title: "Original T3 title",
        tools: [
          {
            timestamp: "2026-12-01T12:00:30.000Z",
            item: {
              type: "tool_call" as const,
              status: "completed" as const,
              callId: "t3:tool",
              name: "shell",
              detail: { type: "shell" as const, command: "pwd", output: "T3 saved output" },
              error: null,
            },
          },
        ],
        messages: [
          {
            role: "user" as const,
            text: "Original T3 prompt",
            timestamp: "2026-12-01T12:00:00.000Z",
            attachments: [importedFile!, { ...importedImage!, role: "image" as const }],
          },
          {
            role: "assistant" as const,
            text: "Original T3 reply",
            timestamp: "2026-12-01T12:01:00.000Z",
          },
        ],
      },
    };
    await expect(
      client.importAgent({
        ...transcriptImport,
        antigravityTranscript: {
          ...transcriptImport.antigravityTranscript,
          messages: [
            {
              role: "user",
              text: "Invalid uploaded file reference",
              timestamp: "2026-12-01T12:00:00.000Z",
              attachments: [{ ...importedFile!, path: capture }],
            },
          ],
        },
      }),
    ).rejects.toThrow("missing from Paseo uploads");
    const fromTranscript = await client.importAgent(transcriptImport);
    expect(fromTranscript.title).toBe("Original T3 title");
    const transcriptTimeline = await client.fetchAgentTimeline(fromTranscript.id, { limit: 100 });
    expect(transcriptTimeline.entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          item: expect.objectContaining({
            type: "user_message",
            files: [expect.objectContaining({ path: importedFile!.path })],
            images: [expect.objectContaining({ path: importedImage!.path })],
          }),
        }),
        expect.objectContaining({
          item: expect.objectContaining({ type: "assistant_message", text: "Original T3 reply" }),
        }),
        expect.objectContaining({
          item: expect.objectContaining({
            type: "tool_call",
            callId: "t3:tool",
            detail: expect.objectContaining({ output: "T3 saved output" }),
          }),
        }),
      ]),
    );
    await expect(client.importAgent(transcriptImport)).rejects.toThrow("already imported");
    await client.sendMessage(fromTranscript.id, "Continue the migrated conversation");
    await expect
      .poll(() => readFile(capture, "utf8"), { timeout: 10_000 })
      .toContain("Original T3 reply");
    await expect
      .poll(() => readFile(capture, "utf8"), { timeout: 10_000 })
      .toContain("t3-reference.txt");

    const repo = path.join(root, "checkpoint-repo");
    const worktree = path.join(root, "checkpoint-worktree");
    await mkdir(repo);
    await runGitCommand(["init"], { cwd: repo });
    await writeFile(path.join(repo, "fixture.txt"), "committed\n");
    await runGitCommand(["add", "fixture.txt"], { cwd: repo });
    await runGitCommand(
      ["-c", "user.name=Fixture", "-c", "user.email=test@local", "commit", "-m", "Fixture"],
      { cwd: repo },
    );
    await runGitCommand(["worktree", "add", "--detach", worktree], { cwd: repo });
    const file = path.join(worktree, "fixture.txt");
    await writeFile(file, "uncommitted before the turn\n");
    const checkpointAgent = await client.createAgent({ provider: "agy-work", cwd: worktree });
    const messageId = randomUUID();
    await client.sendMessage(checkpointAgent.id, "Edit the checkpoint fixture", {
      messageId,
    });
    await expect
      .poll(() => readFile(file, "utf8"), { timeout: 10_000 })
      .toBe("after the test turn\n");
    await expect
      .poll(
        async () => {
          const gitDir = (
            await runGitCommand(["rev-parse", "--absolute-git-dir"], { cwd: worktree })
          ).stdout.trim();
          const filename = createHash("sha256").update(checkpointAgent.id).digest("hex") + ".json";
          return readFile(path.join(gitDir, "paseo-checkpoints", filename), "utf8").catch(() => "");
        },
        { timeout: 10_000 },
      )
      .toContain(messageId);
    await writeFile(file, "user edits after the turn\n");
    await expect(client.rewindAgent(checkpointAgent.id, messageId, "files")).rejects.toThrow(
      "changed after the checkpoint",
    );
    expect(await readFile(file, "utf8")).toBe("user edits after the turn\n");
    await writeFile(file, "after the test turn\n");
    await client.rewindAgent(checkpointAgent.id, messageId, "files");
    expect(await readFile(file, "utf8")).toBe("uncommitted before the turn\n");
    expect(
      (await runGitCommand(["diff", "--cached", "--name-only"], { cwd: worktree })).stdout,
    ).toBe("");
  } finally {
    await client.close();
    await daemon.close();
    await Promise.all([root, outsideDirectory].map((dir) => removeTempDir(dir)));
  }
}, 60_000);

test("daemon saves a replacement API key in an imported AGY profile", async () => {
  const daemon = await createTestPaseoDaemon({
    agentClients: {},
    mcpEnabled: false,
    builtinPlugins: new BuiltinPluginLoader(undefined, ["antigravity-provider"]),
  });
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  const provider = "antigravity-t3-api-key";
  const profile = path.join(daemon.paseoHome, "antigravity", "profiles", provider);
  const filename = path.join(profile, "paseo-api-key");
  const env = {
    GEMINI_HOME: profile,
    PASEO_AGY_AUTH_METHOD: "agent-platform",
    PASEO_AGY_API_KEY_ENV: "",
    PASEO_AGY_IMPORTED_PROFILE: "1",
  };
  try {
    await mkdir(path.join(profile, "antigravity-acp"), { recursive: true });
    await writeFile(filename, "old-fixture-key");
    await writeFile(path.join(profile, "paseo-env.json"), "{}");
    await client.connect();
    await client.patchDaemonConfig({
      providers: {
        [provider]: {
          extends: "antigravity",
          label: "Imported test account",
          env,
        },
      },
    });
    const before = await client.getDaemonConfig();
    const apiKey = "replacement-fixture-key";
    expect(
      await client.configureAntigravityAccount({ operation: "save-api-key", provider, apiKey }),
    ).toMatchObject({ provider, error: null });
    expect(await readFile(filename, "utf8")).toBe(apiKey);
    expect((await client.getDaemonConfig()).config).toEqual(before.config);
    const launch = await prepareAgyLaunch({
      command: "agy",
      args: ["acp", "--app-data-dir", "antigravity-acp"],
      env,
    });
    expect(launch.env.GOOGLE_API_KEY).toBe(apiKey);
    expect(
      await client.configureAntigravityAccount({
        operation: "save-api-key",
        provider: "antigravity",
        apiKey,
      }),
    ).toMatchObject({ error: "Choose an isolated Antigravity API key account." });
  } finally {
    await client.close();
    await daemon.close();
  }
}, 30_000);

test.each(["oauth-personal", "oauth-business"] as const)(
  "daemon creates an isolated AGY account for %s and completes a manual Google sign-in",
  async (method) => {
    const root = await createTempDir("paseo-agy-login-e2e-", { cleanup: "manual" });
    const script = path.join(root, "agy-login.cjs");
    await writeFile(
      script,
      `
    const args = process.argv.slice(2);
    if (args.includes("--version")) {
      console.log("1.5.20");
      process.exit(0);
    }
    if (!args.includes("--login")) process.exit(1);
    if (process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE !== "1") process.exit(2);
    if (!args.includes(process.env.GEMINI_HOME)) process.exit(3);
    console.log("https://accounts.google.com/o/oauth2/v2/auth?state=fixture&response_type=code&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback");
    const { createInterface } = require("node:readline");
    createInterface({ input: process.stdin }).once("line", (line) => {
      if (line !== "google-code") process.exit(4);
      process.exit(0);
    });
    `,
    );
    const daemon = await createTestPaseoDaemon({
      agentClients: {},
      mcpEnabled: false,
      builtinPlugins: new BuiltinPluginLoader(undefined, ["antigravity-provider"]),
      providerOverrides: { antigravity: { command: [process.execPath, script, "acp"] } },
    });
    const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
    try {
      await client.connect();
      const created = await client.configureAntigravityAccount({
        operation: "create",
        label: "Google Test",
        method,
        ...(method === "oauth-business" ? { project: "test-project", location: "global" } : {}),
      });
      expect(created.error).toBeNull();
      expect(created.provider).toMatch(/^antigravity-/);
      const settings = path.join(
        daemon.paseoHome,
        "antigravity",
        "profiles",
        created.provider!,
        "antigravity-cli",
        "settings.json",
      );
      expect(JSON.parse(await readFile(settings, "utf8"))).toMatchObject({
        auth: { type: method },
      });
      const challenge = await client.configureAntigravityAccount({
        operation: "start",
        provider: created.provider!,
      });
      expect(challenge.error).toBeNull();
      expect(challenge.authorizationUrl).toMatch(/^https:\/\/accounts.google.com\//);
      const rejected = await client.configureAntigravityAccount({
        operation: "submit",
        flowId: challenge.flowId!,
        code: "https://antigravity.google/oauth-callback?state=other&code=google-code",
      });
      expect(rejected.error).toContain("Paste the code");
      const done = await client.configureAntigravityAccount({
        operation: "submit",
        flowId: challenge.flowId!,
        code: "google-code",
      });
      expect(done).toMatchObject({ signedIn: true, error: null });
    } finally {
      await client.close();
      await daemon.close();
      await removeTempDir(root);
    }
  },
  60_000,
);
