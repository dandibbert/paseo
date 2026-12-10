import { randomUUID } from "node:crypto";
import type { UserCommandPrompt, UserCommandPromptUpdated } from "@getpaseo/protocol/messages";
import type {
  AgentShellFinishResult,
  AgentShellRunResult,
  AgentShellService,
} from "../agent/agent-shell-service.js";

export type UserCommandStatus =
  | "completed"
  | "failed"
  | "declined"
  | "waiting"
  | "expired"
  | "canceled";

export type UserCommandResolution = Exclude<UserCommandStatus, "waiting">;

export interface UserCommandResult {
  status: UserCommandStatus;
  requestId: string;
  command: string;
  exitCode: number | null;
  output: string;
  note?: string;
}

export interface UserCommandBrokerOptions {
  agentShellService: Pick<AgentShellService, "runCommand" | "finishCommand">;
  publish: (message: UserCommandPromptUpdated) => void;
  waitWindowMs?: number;
  ttlMs?: number;
  now?: () => number;
}

interface PendingWaiter {
  resolve: (result: UserCommandResult) => void;
  waitTimer: ReturnType<typeof setTimeout>;
  abortSignal?: AbortSignal;
  abortListener?: () => void;
}

interface ActiveUserCommandRequest {
  descriptor: UserCommandPrompt;
  starting: boolean;
  pendingNote?: string;
  waiters: Set<PendingWaiter>;
  ttlTimer: ReturnType<typeof setTimeout>;
}

interface SettledEntry {
  agentId: string;
  workspaceId: string;
  result: UserCommandResult;
  expiresAt: number;
}

const DEFAULT_WAIT_WINDOW_MS = 9 * 60_000;
const DEFAULT_TTL_MS = 30 * 60_000;
const SETTLED_CACHE_TTL_MS = 5 * 60_000;
const MAX_PENDING = 32;

export class UserCommandBroker {
  private readonly agentShellService: Pick<AgentShellService, "runCommand" | "finishCommand">;
  private readonly publish: (message: UserCommandPromptUpdated) => void;
  private readonly waitWindowMs: number;
  private readonly ttlMs: number;
  private readonly now: () => number;

  private readonly pending = new Map<string, ActiveUserCommandRequest>();
  private readonly settled = new Map<string, SettledEntry>();

  constructor(options: UserCommandBrokerOptions) {
    this.agentShellService = options.agentShellService;
    this.publish = options.publish;
    this.waitWindowMs = options.waitWindowMs ?? DEFAULT_WAIT_WINDOW_MS;
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.now = options.now ?? (() => Date.now());
  }

  list(): UserCommandPrompt[] {
    return Array.from(this.pending.values(), (entry) => ({ ...entry.descriptor }));
  }

  hasPendingForAgent(agentId: string): boolean {
    for (const entry of this.pending.values()) {
      if (entry.descriptor.agentId === agentId) {
        return true;
      }
    }
    return false;
  }

  request(input: {
    agentId: string;
    workspaceId: string;
    cwd: string;
    command: string;
    reason: string;
    requestId?: string;
    signal?: AbortSignal;
  }): Promise<UserCommandResult> {
    this.pruneSettled();

    if (input.requestId) {
      return this.continueWait({
        agentId: input.agentId,
        workspaceId: input.workspaceId,
        requestId: input.requestId,
        command: input.command,
        signal: input.signal,
      });
    }

    const command = input.command.trim();
    if (!command) {
      throw new Error("Command cannot be empty");
    }
    const reason = input.reason.trim();
    if (!reason) {
      throw new Error("Reason cannot be empty");
    }
    if (this.pending.size >= MAX_PENDING) {
      throw new Error("Too many pending user command requests");
    }
    if (this.hasPendingForAgent(input.agentId)) {
      throw new Error("A user command request is already pending for this agent");
    }
    if (input.signal?.aborted) {
      return Promise.resolve({
        status: "canceled",
        requestId: randomUUID(),
        command,
        exitCode: null,
        output: "",
      });
    }

    const id = randomUUID();
    const expiresAt = this.now() + this.ttlMs;
    const descriptor: UserCommandPrompt = {
      id,
      agentId: input.agentId,
      workspaceId: input.workspaceId,
      cwd: input.cwd,
      command,
      reason,
      status: "pending",
      shareOutput: true,
      expiresAt,
    };

    const ttlTimer = setTimeout(() => {
      this.finish(id, "expired", null, "");
    }, this.ttlMs);
    ttlTimer.unref?.();

    const entry: ActiveUserCommandRequest = {
      descriptor,
      starting: false,
      waiters: new Set(),
      ttlTimer,
    };

    this.pending.set(id, entry);
    this.publishSnapshot(descriptor);

    return this.awaitWaitWindow(entry, input.signal);
  }

  async run(input: {
    promptId: string;
    command?: string;
    shareOutput?: boolean;
  }): Promise<{ success: boolean; prompt?: UserCommandPrompt; error: string | null }> {
    const entry = this.pending.get(input.promptId);
    if (!entry) {
      return { success: false, error: "This command request is no longer pending" };
    }
    if (entry.descriptor.status !== "pending" || entry.starting) {
      return { success: false, error: "This command request is already running" };
    }

    const effectiveCommand = (input.command ?? entry.descriptor.command).trim();
    if (!effectiveCommand) {
      return { success: false, error: "Command cannot be empty" };
    }

    const nextShareOutput = input.shareOutput ?? entry.descriptor.shareOutput;
    entry.starting = true;
    entry.descriptor = {
      ...entry.descriptor,
      executedCommand: effectiveCommand,
      shareOutput: nextShareOutput,
    };

    let runResult: AgentShellRunResult;
    try {
      runResult = await this.agentShellService.runCommand({
        agentId: entry.descriptor.agentId,
        command: effectiveCommand,
        recordTimelineItem: false,
        queuePendingContext: false,
        onComplete: (finishResult) => {
          this.handleCommandComplete(input.promptId, finishResult);
        },
      });
    } catch (error) {
      entry.starting = false;
      const message = error instanceof Error ? error.message : "Failed to run command";
      return { success: false, error: message };
    }

    entry.starting = false;
    if (!this.pending.has(input.promptId)) {
      return { success: true, prompt: { ...entry.descriptor }, error: null };
    }

    entry.descriptor = {
      ...entry.descriptor,
      status: "running",
      executedCommand: runResult.command,
      terminalId: runResult.terminalId,
      callId: runResult.callId,
      shareOutput: entry.descriptor.shareOutput,
    };
    this.publishSnapshot(entry.descriptor);
    return { success: true, prompt: { ...entry.descriptor }, error: null };
  }

  async respond(input: {
    promptId: string;
    action: "complete" | "decline" | "set_share_output";
    shareOutput?: boolean;
    note?: string;
  }): Promise<{ success: boolean; error: string | null }> {
    const entry = this.pending.get(input.promptId);
    if (!entry) {
      return { success: false, error: "This command request is no longer pending" };
    }

    if (input.action === "set_share_output") {
      entry.descriptor = {
        ...entry.descriptor,
        shareOutput: Boolean(input.shareOutput),
      };
      this.publishSnapshot(entry.descriptor);
      return { success: true, error: null };
    }

    const note = input.note?.trim() || undefined;

    if (input.action === "decline") {
      const runningCallId =
        entry.descriptor.status === "running" ? entry.descriptor.callId : undefined;
      const agentId = entry.descriptor.agentId;
      this.finish(input.promptId, "declined", null, "", note);
      if (runningCallId) {
        void this.agentShellService
          .finishCommand({ agentId, callId: runningCallId })
          .catch(() => undefined);
      }
      return { success: true, error: null };
    }

    if (entry.descriptor.status !== "running" || !entry.descriptor.callId) {
      return { success: false, error: "Command has not started running yet" };
    }

    if (input.shareOutput !== undefined) {
      entry.descriptor = {
        ...entry.descriptor,
        shareOutput: input.shareOutput,
      };
    }
    entry.pendingNote = note;

    try {
      const finishResult = await this.agentShellService.finishCommand({
        agentId: entry.descriptor.agentId,
        callId: entry.descriptor.callId,
      });
      this.handleCommandComplete(input.promptId, finishResult);
      return { success: true, error: null };
    } catch (error) {
      if (!this.pending.has(input.promptId)) {
        return { success: true, error: null };
      }
      const message = error instanceof Error ? error.message : "Failed to complete command";
      return { success: false, error: message };
    }
  }

  cancelForAgent(agentId: string): void {
    for (const [id, entry] of Array.from(this.pending.entries())) {
      if (entry.descriptor.agentId === agentId) {
        this.finish(id, "canceled", null, "");
      }
    }
  }

  dispose(): void {
    for (const id of Array.from(this.pending.keys())) {
      this.finish(id, "canceled", null, "");
    }
    this.settled.clear();
  }

  private continueWait(input: {
    agentId: string;
    workspaceId: string;
    requestId: string;
    command: string;
    signal?: AbortSignal;
  }): Promise<UserCommandResult> {
    const active = this.pending.get(input.requestId);
    if (active) {
      if (
        active.descriptor.agentId !== input.agentId ||
        active.descriptor.workspaceId !== input.workspaceId
      ) {
        throw new Error("User command request does not match this agent");
      }
      if (input.signal?.aborted) {
        this.finish(active.descriptor.id, "canceled", null, "");
        return Promise.resolve({
          status: "canceled",
          requestId: active.descriptor.id,
          command: active.descriptor.executedCommand ?? active.descriptor.command,
          exitCode: null,
          output: "",
        });
      }
      return this.awaitWaitWindow(active, input.signal);
    }

    const cached = this.settled.get(input.requestId);
    if (cached) {
      if (cached.agentId !== input.agentId || cached.workspaceId !== input.workspaceId) {
        throw new Error("User command request does not match this agent");
      }
      this.settled.delete(input.requestId);
      return Promise.resolve(cached.result);
    }

    return Promise.resolve({
      status: "expired",
      requestId: input.requestId,
      command: input.command.trim(),
      exitCode: null,
      output: "",
    });
  }

  private awaitWaitWindow(
    entry: ActiveUserCommandRequest,
    signal?: AbortSignal,
  ): Promise<UserCommandResult> {
    const remainingTtl = Math.max(0, entry.descriptor.expiresAt - this.now());
    if (remainingTtl === 0) {
      this.finish(entry.descriptor.id, "expired", null, "");
      return Promise.resolve({
        status: "expired",
        requestId: entry.descriptor.id,
        command: entry.descriptor.executedCommand ?? entry.descriptor.command,
        exitCode: null,
        output: "",
      });
    }
    const windowMs = Math.min(this.waitWindowMs, remainingTtl);

    return new Promise<UserCommandResult>((resolve) => {
      const waiter: PendingWaiter = {
        resolve,
        waitTimer: setTimeout(() => {
          this.removeWaiter(entry, waiter);
          if (!this.pending.has(entry.descriptor.id)) {
            return;
          }
          if (entry.descriptor.expiresAt <= this.now()) {
            this.finish(entry.descriptor.id, "expired", null, "");
            return;
          }
          resolve({
            status: "waiting",
            requestId: entry.descriptor.id,
            command: entry.descriptor.executedCommand ?? entry.descriptor.command,
            exitCode: null,
            output: "",
          });
        }, windowMs),
        abortSignal: signal,
      };
      waiter.waitTimer.unref?.();

      if (signal) {
        waiter.abortListener = () => {
          this.finish(entry.descriptor.id, "canceled", null, "");
        };
        signal.addEventListener("abort", waiter.abortListener, { once: true });
      }

      entry.waiters.add(waiter);
      if (signal?.aborted) {
        this.finish(entry.descriptor.id, "canceled", null, "");
      }
    });
  }

  private handleCommandComplete(promptId: string, result: AgentShellFinishResult): void {
    const entry = this.pending.get(promptId);
    if (!entry) {
      return;
    }
    const status: UserCommandResolution = result.status === "failed" ? "failed" : "completed";
    const output = entry.descriptor.shareOutput ? result.entry.output : "";
    this.finish(promptId, status, result.exitCode, output, entry.pendingNote);
  }

  private removeWaiter(entry: ActiveUserCommandRequest, waiter: PendingWaiter): void {
    entry.waiters.delete(waiter);
    clearTimeout(waiter.waitTimer);
    if (waiter.abortListener) {
      waiter.abortSignal?.removeEventListener("abort", waiter.abortListener);
    }
  }

  private finish(
    id: string,
    status: UserCommandResolution,
    exitCode: number | null,
    output: string,
    note?: string,
  ): void {
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    clearTimeout(entry.ttlTimer);

    const result: UserCommandResult = {
      status,
      requestId: id,
      command: entry.descriptor.executedCommand ?? entry.descriptor.command,
      exitCode,
      output,
      ...(note ? { note } : {}),
    };

    const hadWaiters = entry.waiters.size > 0;
    for (const waiter of Array.from(entry.waiters)) {
      this.removeWaiter(entry, waiter);
      waiter.resolve(result);
    }

    if (!hadWaiters) {
      this.settled.set(id, {
        agentId: entry.descriptor.agentId,
        workspaceId: entry.descriptor.workspaceId,
        result,
        expiresAt: this.now() + SETTLED_CACHE_TTL_MS,
      });
    }

    this.publishSnapshot(entry.descriptor, status);
  }

  private pruneSettled(): void {
    const now = this.now();
    for (const [id, item] of this.settled) {
      if (item.expiresAt <= now) {
        this.settled.delete(id);
      }
    }
  }

  private publishSnapshot(
    changedPrompt: UserCommandPrompt,
    resolution?: UserCommandResolution,
  ): void {
    this.publish({
      type: "user_command_prompt_updated",
      payload: {
        prompts: this.list(),
        changedPrompt: { ...changedPrompt },
        ...(resolution ? { resolution } : {}),
      },
    });
  }
}
