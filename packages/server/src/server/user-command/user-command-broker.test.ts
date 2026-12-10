import type { UserCommandPromptUpdated } from "@getpaseo/protocol/messages";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentShellFinishResult } from "../agent/agent-shell-service.js";
import { UserCommandBroker } from "./user-command-broker.js";

function createFakeShellService() {
  let activeOnComplete: ((result: AgentShellFinishResult) => void) | undefined;
  let lastRunParams:
    | {
        agentId: string;
        command: string;
        recordTimelineItem?: boolean;
        queuePendingContext?: boolean;
        onComplete?: (result: AgentShellFinishResult) => void;
      }
    | undefined;

  const runCommand = vi.fn(async (params: NonNullable<typeof lastRunParams>) => {
    lastRunParams = params;
    activeOnComplete = params.onComplete;
    return {
      callId: "user-shell-1",
      terminalId: "term-1",
      command: params.command,
      cwd: "/tmp/repo",
      status: "running" as const,
      startedAt: new Date().toISOString(),
    };
  });

  const finishCommand = vi.fn(async (params: { agentId: string; callId?: string }) => {
    const result: AgentShellFinishResult = {
      callId: params.callId ?? "user-shell-1",
      terminalId: "term-1",
      status: "completed",
      exitCode: 0,
      entry: {
        id: params.callId ?? "user-shell-1",
        command: lastRunParams?.command ?? "sudo echo hi",
        cwd: "/tmp/repo",
        exitCode: 0,
        output: "manual-finish-output",
        outputBytes: 20,
        completedAt: new Date().toISOString(),
        terminalId: "term-1",
      },
    };
    activeOnComplete?.(result);
    return result;
  });

  return {
    service: { runCommand, finishCommand },
    runCommand,
    finishCommand,
    triggerComplete(result: Partial<AgentShellFinishResult> & { output?: string }) {
      const full: AgentShellFinishResult = {
        callId: result.callId ?? "user-shell-1",
        terminalId: result.terminalId ?? "term-1",
        status: result.status ?? "completed",
        exitCode: result.exitCode !== undefined ? result.exitCode : 0,
        entry: {
          id: result.callId ?? "user-shell-1",
          command: lastRunParams?.command ?? "sudo echo hi",
          cwd: "/tmp/repo",
          exitCode: result.exitCode !== undefined ? result.exitCode : 0,
          output: result.output ?? "hello from sudo",
          outputBytes: (result.output ?? "hello from sudo").length,
          completedAt: new Date().toISOString(),
          terminalId: result.terminalId ?? "term-1",
        },
      };
      activeOnComplete?.(full);
    },
  };
}

describe("UserCommandBroker", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("defaults shareOutput to true, runs edited command without timeline duplication, and auto-returns output on exit", async () => {
    const published: UserCommandPromptUpdated[] = [];
    const shell = createFakeShellService();
    const broker = new UserCommandBroker({
      agentShellService: shell.service,
      publish: (msg) => published.push(msg),
    });

    const reqPromise = broker.request({
      agentId: "agent-1",
      workspaceId: "ws-1",
      cwd: "/tmp/repo",
      command: "sudo apt update",
      reason: "Needs sudo privileges",
    });

    const prompts = broker.list();
    expect(prompts).toHaveLength(1);
    expect(prompts[0]?.status).toBe("pending");
    expect(prompts[0]?.shareOutput).toBe(true);
    const promptId = prompts[0]!.id;

    const runRes = await broker.run({
      promptId,
      command: "sudo apt-get update",
    });
    expect(runRes.success).toBe(true);
    expect(runRes.prompt?.status).toBe("running");
    expect(runRes.prompt?.executedCommand).toBe("sudo apt-get update");
    expect(shell.runCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: "agent-1",
        command: "sudo apt-get update",
        recordTimelineItem: false,
        queuePendingContext: false,
      }),
    );

    shell.triggerComplete({ exitCode: 0, output: "All packages up to date" });

    const result = await reqPromise;
    expect(result).toEqual({
      status: "completed",
      requestId: promptId,
      command: "sudo apt-get update",
      exitCode: 0,
      output: "All packages up to date",
    });
    expect(broker.list()).toHaveLength(0);
    expect(published.at(-1)?.payload.resolution).toBe("completed");
  });

  it("withholds output when user unchecks shareOutput before or during execution", async () => {
    const shell = createFakeShellService();
    const broker = new UserCommandBroker({
      agentShellService: shell.service,
      publish: () => undefined,
    });

    const reqPromise = broker.request({
      agentId: "agent-1",
      workspaceId: "ws-1",
      cwd: "/tmp/repo",
      command: "print-secret",
      reason: "Verify local token",
    });
    const promptId = broker.list()[0]!.id;

    await broker.run({ promptId, shareOutput: true });
    const toggleRes = await broker.respond({
      promptId,
      action: "set_share_output",
      shareOutput: false,
    });
    expect(toggleRes.success).toBe(true);
    expect(broker.list()[0]?.shareOutput).toBe(false);

    shell.triggerComplete({ exitCode: 0, output: "TOP_SECRET_TOKEN" });
    const result = await reqPromise;
    expect(result.status).toBe("completed");
    expect(result.output).toBe("");
  });

  it("supports manual complete with note and decline while pending", async () => {
    const shell = createFakeShellService();
    const broker = new UserCommandBroker({
      agentShellService: shell.service,
      publish: () => undefined,
    });

    const declinedPromise = broker.request({
      agentId: "agent-1",
      workspaceId: "ws-1",
      cwd: "/tmp/repo",
      command: "rm -rf /tmp/foo",
      reason: "Clean up temp dir",
    });
    const declinedId = broker.list()[0]!.id;
    const declineRes = await broker.respond({
      promptId: declinedId,
      action: "decline",
      note: "I'll do this manually later",
    });
    expect(declineRes.success).toBe(true);
    expect(await declinedPromise).toEqual({
      status: "declined",
      requestId: declinedId,
      command: "rm -rf /tmp/foo",
      exitCode: null,
      output: "",
      note: "I'll do this manually later",
    });

    const manualPromise = broker.request({
      agentId: "agent-1",
      workspaceId: "ws-1",
      cwd: "/tmp/repo",
      command: "interactive-tool",
      reason: "Complete interactive login",
    });
    const manualId = broker.list()[0]!.id;
    await broker.run({ promptId: manualId });
    const completeRes = await broker.respond({
      promptId: manualId,
      action: "complete",
      note: "Signed in",
    });
    expect(completeRes.success).toBe(true);
    expect(shell.finishCommand).toHaveBeenCalledWith({
      agentId: "agent-1",
      callId: "user-shell-1",
    });
    expect(await manualPromise).toEqual({
      status: "completed",
      requestId: manualId,
      command: "interactive-tool",
      exitCode: 0,
      output: "manual-finish-output",
      note: "Signed in",
    });
  });

  it("returns waiting on window expiry and delivers cached result on continuation", async () => {
    vi.useFakeTimers();
    const shell = createFakeShellService();
    const broker = new UserCommandBroker({
      agentShellService: shell.service,
      publish: () => undefined,
      waitWindowMs: 1000,
      ttlMs: 10_000,
    });

    const first = broker.request({
      agentId: "agent-1",
      workspaceId: "ws-1",
      cwd: "/tmp/repo",
      command: "sudo make install",
      reason: "Install binary",
    });
    const promptId = broker.list()[0]!.id;

    vi.advanceTimersByTime(1000);
    const waitingResult = await first;
    expect(waitingResult.status).toBe("waiting");
    expect(waitingResult.requestId).toBe(promptId);

    // User runs & finishes while agent is between waits.
    await broker.run({ promptId });
    shell.triggerComplete({ exitCode: 0, output: "installed" });

    const resumed = await broker.request({
      agentId: "agent-1",
      workspaceId: "ws-1",
      cwd: "/tmp/repo",
      command: "sudo make install",
      reason: "Install binary",
      requestId: promptId,
    });
    expect(resumed).toEqual({
      status: "completed",
      requestId: promptId,
      command: "sudo make install",
      exitCode: 0,
      output: "installed",
    });
  });
});
