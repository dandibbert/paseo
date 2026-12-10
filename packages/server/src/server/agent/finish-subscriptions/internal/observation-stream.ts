import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import { getAgentStreamEventTurnId, type AgentStreamEvent } from "../../agent-sdk-types.js";
import type { HostObservation } from "../../host-operations/index.js";
import type { FinishSubscription, FinishObservationSession } from "../index.js";
import { createObservationBuffer } from "./observation-buffer.js";
import type { ReportTracker } from "./report-tracker.js";

type ObservationReportTracker = Pick<ReportTracker, "onActivity" | "isReported">;

interface ObservationScope {
  use<T>(
    serverId: string | undefined,
    action: (host: HostObservation) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T>;
}
function isTerminal(snapshot: AgentSnapshotPayload, event?: AgentStreamEvent): boolean {
  if (snapshot.status === "closed" || snapshot.status === "error") return true;
  return (
    snapshot.status === "idle" &&
    (event?.type === "turn_completed" || event?.type === "turn_canceled")
  );
}
function hasActiveContinuations(snapshot: AgentSnapshotPayload): boolean {
  return snapshot.pendingContinuationsCount !== undefined && snapshot.pendingContinuationsCount > 0;
}

function isIdleContinuationCheckpointEdge(
  snapshot: AgentSnapshotPayload,
  lastContinuationRevision: number,
): boolean {
  if (snapshot.status !== "idle") return false;
  if (snapshot.pendingContinuationsCount !== 0) return false;
  const revision = snapshot.continuationRevision;
  return revision !== undefined && revision > lastContinuationRevision;
}

function trackContinuationCheckpoint(
  snapshot: AgentSnapshotPayload,
  tracker?: { lastRevision: number },
): boolean {
  if (!tracker || snapshot.continuationRevision === undefined) return false;
  const checkpointEdge = isIdleContinuationCheckpointEdge(snapshot, tracker.lastRevision);
  tracker.lastRevision = Math.max(tracker.lastRevision, snapshot.continuationRevision);
  return checkpointEdge;
}

/** A turn ended or a continuation checkpoint landed, with no continuation still running. */
function isFinishEdge(
  snapshot: AgentSnapshotPayload,
  event: AgentStreamEvent | undefined,
  continuationTracker: { lastRevision: number } | undefined,
): boolean {
  const terminalTurn = isTerminal(snapshot, event);
  const checkpointEdge = trackContinuationCheckpoint(snapshot, continuationTracker);
  if (!terminalTurn && !checkpointEdge) return false;
  return !hasActiveContinuations(snapshot);
}

function recordActivity(
  event: AgentStreamEvent | undefined,
  reportTracker?: ObservationReportTracker,
): boolean {
  if (event?.type === "turn_started") {
    reportTracker?.onActivity({ type: "turn_started" });
    return true;
  }
  if (event?.type === "timeline" && event.item.type === "tool_call" && !event.item.agentMessage) {
    reportTracker?.onActivity({
      type: "tool_call",
      callId: event.item.callId,
      name: event.item.name,
      status: event.item.status,
    });
    return true;
  }
  return false;
}

function terminalOutcome(
  snapshot: AgentSnapshotPayload,
  event: AgentStreamEvent | undefined,
  lastMessage: string | null,
  reportTracker?: ObservationReportTracker,
  isTurnNotificationOnly?: (turnId: string) => boolean,
) {
  const cleanCompletion = snapshot.status === "idle" && event?.type === "turn_completed";
  const reportedToCaller =
    reportTracker && cleanCompletion ? reportTracker.isReported() : undefined;
  const turnId = event ? getAgentStreamEventTurnId(event) : undefined;
  const notificationOnly =
    cleanCompletion && turnId !== undefined && isTurnNotificationOnly?.(turnId) === true;
  if (cleanCompletion) reportTracker?.onActivity({ type: "turn_completed" });
  return {
    status: snapshot.status === "error" ? ("error" as const) : ("idle" as const),
    final: snapshot,
    lastMessage,
    error: snapshot.lastError ?? null,
    ...(event?.type === "turn_canceled" ? { reason: "was canceled" as const } : {}),
    ...(reportedToCaller !== undefined ? { reportedToCaller } : {}),
    ...(notificationOnly ? { notificationOnly: true as const } : {}),
  };
}

export function observeFinishState(
  buffer: ReturnType<typeof createObservationBuffer>,
  snapshot: AgentSnapshotPayload | null,
  event?: AgentStreamEvent,
  lastMessage: string | null = null,
  continuationTracker?: { lastRevision: number },
  reportTracker?: ObservationReportTracker,
  isTurnNotificationOnly?: (turnId: string) => boolean,
): void {
  if (recordActivity(event, reportTracker)) return;
  if (!snapshot) {
    buffer.push({ status: "idle", final: null, lastMessage: null, error: null });
    return;
  }
  if (event?.type === "permission_resolved") {
    buffer.resolved(event.requestId);
    return;
  }
  if (event?.type === "background_work") {
    // An idle child's work can settle without another turn.
    if (snapshot.status === "idle")
      buffer.push({
        status: "idle",
        final: snapshot,
        lastMessage,
        error: null,
        workChanged: true,
        ...(reportTracker ? { reportedToCaller: reportTracker.isReported() } : {}),
      });
    return;
  }
  if (event?.type === "permission_requested") {
    buffer.push({
      status: "permission",
      final: { ...snapshot, pendingPermissions: [event.request] },
      lastMessage,
      error: null,
    });
    return;
  }

  if (!isFinishEdge(snapshot, event, continuationTracker)) return;

  if (snapshot.continuationState === "needs_attention") {
    buffer.push({
      status: "error",
      final: snapshot,
      lastMessage,
      error: snapshot.continuationBlockedError ?? "continuation_needs_attention",
    });
    return;
  }

  buffer.push(terminalOutcome(snapshot, event, lastMessage, reportTracker, isTurnNotificationOnly));
}

/** One continuous source feeds a bounded buffer while the caller awaits dispatch. */
export async function openFinishObservation(
  resolver: ObservationScope,
  record: FinishSubscription,
  signal: AbortSignal,
  reportTracker?: ObservationReportTracker,
  isTurnNotificationOnly?: (turnId: string) => boolean,
  holdPermissionNotices?: () => boolean,
): Promise<FinishObservationSession> {
  signal.throwIfAborted();
  const controller = new AbortController();
  const lifetime = AbortSignal.any([signal, controller.signal]);
  const buffer = createObservationBuffer(lifetime, holdPermissionNotices);
  let opened!: () => void;
  let failed!: (error: unknown) => void;
  const ready = new Promise<void>((resolve, reject) => {
    opened = resolve;
    failed = reject;
  });
  const route = resolver
    .use(
      record.serverId,
      async (host) => {
        const continuationTracker = { lastRevision: -1 };
        const release = await host.observe(
          record.childAgentId,
          (snapshot, event, lastMessage) =>
            observeFinishState(
              buffer,
              snapshot,
              event,
              lastMessage,
              continuationTracker,
              reportTracker,
              isTurnNotificationOnly,
            ),
          lifetime,
          (error) => buffer.fail(error),
        );
        opened();
        // The ordinary wait supplies the initial settled snapshot and covers queued admission.
        // Continuous observation buffers checkpoints and terminal events throughout delivery.
        void host
          .wait(record.childAgentId, lifetime)
          .then((result) => {
            buffer.pushInitial(
              reportTracker && result.status === "idle" && result.final?.status === "idle"
                ? { ...result, reportedToCaller: reportTracker.isReported() }
                : result,
            );
            return undefined;
          })
          .catch((error) => buffer.fail(error));
        try {
          if (!lifetime.aborted)
            await new Promise<void>((resolve) =>
              lifetime.addEventListener("abort", () => resolve(), { once: true }),
            );
        } finally {
          await release();
        }
      },
      lifetime,
    )
    .catch((error) => {
      failed(error);
      buffer.fail(error);
    });
  try {
    await ready;
  } catch (error) {
    controller.abort();
    buffer.dispose();
    await route;
    throw error;
  }
  return {
    next: () => buffer.next(),
    async close() {
      controller.abort();
      buffer.dispose();
      await route;
    },
  };
}
