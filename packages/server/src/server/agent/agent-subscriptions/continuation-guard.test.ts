import { afterEach, describe, expect, it } from "vitest";
import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import {
  ManagedContinuationLedger,
  ManagedContinuationStore,
  type RunIdentity,
} from "../../managed-continuations/index.js";
import { AgentProjector } from "../agent-projections.js";
import { createObservationBuffer } from "./internal/observation-buffer.js";
import { guardContinuations, observeFrame } from "./internal/observation-stream.js";
import { createTempDir, removeTempDir } from "../../../test-utils/temp-dir.js";

const childProjector = new AgentProjector({
  agentManager: {
    effectiveOptionsFor: (_provider, own) => own ?? {},
    resolveCapabilitiesFor: () => null,
    getAgentBackgroundWorkSummary: () => ({ count: 0 }),
    getAgentWaitingOn: () => 0,
    getAgentLocalWaitingOn: () => 0,
  },
  providerSnapshotManager: {
    listRegisteredProviderIds: () => ["codex"],
    peek: () => ({ modes: [] }),
  },
});

function makeChildSnapshot(overrides: Partial<AgentSnapshotPayload> = {}): AgentSnapshotPayload {
  return {
    ...childProjector.projectStored({
      id: "child-1",
      provider: "codex",
      cwd: "/tmp",
      title: "Child",
      createdAt: "2026-11-19T12:00:00.000Z",
      updatedAt: "2026-11-19T12:00:00.000Z",
      lastUserMessageAt: null,
      lastStatus: "idle",
      persistence: null,
      labels: {},
    }),
    ...overrides,
  };
}

describe("Agent Subscriptions PR A2 — ContinuationLease Guard & Checkpoint Edge", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((dir) => removeTempDir(dir)));
  });

  it("suppresses premature finished while ContinuationLease is active, allows permission prompts immediately, and fires finished on idle continuation_checkpoint zero-count edge", async () => {
    const dir = await createTempDir("paseo-a2-finish-", { cleanup: "manual" });
    tempDirs.push(dir);
    const store = new ManagedContinuationStore(dir);
    const controller = new AbortController();
    const buffer = createObservationBuffer(controller.signal);
    const tracker = { lastRevision: -1 };

    const ledger = new ManagedContinuationLedger({
      store,
      daemonInstanceId: "daemon-a2-fin",
      onCheckpoint: (cp) => {
        const snapshot = makeChildSnapshot({
          status: "idle",
          pendingContinuationsCount: cp.summary.pendingContinuationsCount,
          continuationState: cp.summary.continuationState,
          continuationBlockedError: cp.summary.continuationBlockedError,
          continuationRevision: cp.summary.continuationRevision,
        });
        observeFrame(
          buffer,
          undefined,
          { kind: "state", agent: { snapshot, active: false } },
          tracker,
        );
      },
    });

    const origin: RunIdentity = { daemonInstanceId: "daemon-a2-fin", runToken: "child-run-1" };
    await ledger.scheduleOneShot({
      wakeId: "wake_1",
      leaseId: "lease_1",
      agentId: "child-1",
      workspaceId: "ws-1",
      origin,
      prompt: "Follow up later",
      afterMinutes: 5,
    });

    const activeSummary = await ledger.getAgentSummary("child-1");
    expect(activeSummary.pendingContinuationsCount).toBe(1);

    const scheduledSnapshot = makeChildSnapshot({
      status: "idle",
      pendingContinuationsCount: activeSummary.pendingContinuationsCount,
      continuationState: activeSummary.continuationState,
      continuationBlockedError: activeSummary.continuationBlockedError,
      continuationRevision: activeSummary.continuationRevision,
    });
    observeFrame(
      buffer,
      undefined,
      {
        kind: "turn_ended",
        agent: { snapshot: scheduledSnapshot, active: false },
        event: { type: "turn_completed", provider: "codex", turnId: "t1" },
      },
      tracker,
    );

    const request = {
      id: "perm-1",
      provider: "codex",
      name: "shell",
      kind: "tool" as const,
      title: "Allow tool",
    };
    const waitingSnapshot = makeChildSnapshot({
      status: "idle",
      pendingContinuationsCount: 1,
      continuationState: "waiting",
      continuationRevision: activeSummary.continuationRevision,
    });
    observeFrame(
      buffer,
      undefined,
      {
        kind: "permission_requested",
        agent: { snapshot: waitingSnapshot, active: true },
        request,
      },
      tracker,
    );
    const permEvent = await buffer.next();
    expect(permEvent.kind).toBe("permission");

    const cancelRes = await ledger.cancelOneShot("wake_1");
    expect(cancelRes).toEqual({ canceled: true, wakeId: "wake_1" });

    // Checkpoints while the continuation is pending arrive as plain state changes.
    let finalEvent = await buffer.next();
    while (finalEvent.kind === "state_change") {
      expect(finalEvent.snapshot.pendingContinuationsCount).toBe(1);
      finalEvent = await buffer.next();
    }
    expect(finalEvent.kind).toBe("outcome");
    if (finalEvent.kind !== "outcome") throw new Error("expected outcome");
    expect(finalEvent.status).toBe("idle");
    expect(finalEvent.final?.pendingContinuationsCount).toBe(0);
    buffer.dispose();
  });

  it("reports needs_attention as error (never finished) on both initial snapshot and continuation_checkpoint", async () => {
    const controller = new AbortController();
    const buffer = createObservationBuffer(controller.signal);

    const tracker = { lastRevision: -1 };
    const waiting = makeChildSnapshot({
      status: "idle",
      pendingContinuationsCount: 1,
      continuationState: "waiting",
      continuationRevision: 1,
    });
    const initial = guardContinuations(
      { kind: "outcome", status: "idle", final: waiting, error: null, fromInitial: true },
      waiting,
      tracker,
    );
    expect(initial).toBeNull();

    const blocked = makeChildSnapshot({
      status: "idle",
      pendingContinuationsCount: 0,
      continuationState: "needs_attention",
      continuationBlockedError: "wake_turn_aborted_by_daemon_restart",
      continuationRevision: 2,
    });
    observeFrame(
      buffer,
      undefined,
      { kind: "state", agent: { snapshot: blocked, active: false } },
      tracker,
    );

    const errEvent = await buffer.next();
    expect(errEvent.kind).toBe("outcome");
    if (errEvent.kind !== "outcome") throw new Error("expected outcome");
    expect(errEvent.status).toBe("error");
    expect(errEvent.error).toBe("wake_turn_aborted_by_daemon_restart");
    buffer.dispose();
  });
});
