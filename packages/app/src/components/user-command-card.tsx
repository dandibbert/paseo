import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { ScrollView, Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import Check from "lucide-react-native/icons/check";
import ChevronRight from "lucide-react-native/icons/chevron-right";
import ExternalLink from "lucide-react-native/icons/external-link";
import Hand from "lucide-react-native/icons/hand";
import Maximize2 from "lucide-react-native/icons/maximize-2";
import Play from "lucide-react-native/icons/play";
import Square from "lucide-react-native/icons/square";
import SquareCheck from "lucide-react-native/icons/square-check";
import Terminal from "lucide-react-native/icons/terminal";
import XCircle from "lucide-react-native/icons/circle-x";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { ToolCallDetail } from "@getpaseo/protocol/agent-types";
import type { UserCommandPrompt } from "@getpaseo/protocol/messages";
import { useDisclosureHold } from "@/agent-stream/disclosure";
import {
  formatShellComposerPrefill,
  useMarkdownShellPrefill,
} from "@/components/markdown/shell-code-action";
import {
  EmbeddedTerminalPane,
  type EmbeddedTerminalPaneProps,
} from "@/components/embedded-terminal-pane";
import {
  UserShellFullscreenModal,
  UserShellQuickInputBar,
  UserShellStatusBadge,
} from "@/components/user-shell-command-card";
import { Button } from "@/components/ui/button";
import { FormTextInput } from "@/components/ui/form-field";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { PressHighlight } from "@/components/ui/press-highlight";
import { isWeb } from "@/constants/platform";
import { usePaneContextOptional, usePaneFocusOptional } from "@/panels/pane-context";
import { useSessionStore } from "@/stores/session-store";
import type { Theme } from "@/styles/theme";
import type { WorkspaceFileOpenRequest } from "@/workspace/file-open";

const ThemedHand = withUnistyles(Hand);
const ThemedTerminal = withUnistyles(Terminal);
const ThemedChevron = withUnistyles(ChevronRight);
const ThemedCheck = withUnistyles(Check);
const ThemedSquare = withUnistyles(Square);
const ThemedSquareCheck = withUnistyles(SquareCheck);
const ThemedXCircle = withUnistyles(XCircle);
const ThemedMaximize = withUnistyles(Maximize2);
const ThemedSpinner = withUnistyles(LoadingSpinner);

const mutedColor = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const amberColor = (theme: Theme) => ({ color: theme.colors.statusWarning });
const accentColor = (theme: Theme) => ({ color: theme.colors.palette.blue[500] });
const successColor = (theme: Theme) => ({ color: theme.colors.statusSuccess });
const errorColor = (theme: Theme) => ({ color: theme.colors.statusDanger });

const EMPTY_PROMPTS: UserCommandPrompt[] = [];
const noopFileOpen = () => undefined;
const runIcon = (color: string) => <Play size={13} color={color} />;
const terminalIcon = (color: string) => <Terminal size={13} color={color} />;
const openTabIcon = (color: string) => <ExternalLink size={13} color={color} />;
const maximizeIcon = (color: string) => <Maximize2 size={13} color={color} />;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function readRecordString(value: unknown, key: string): string | undefined {
  if (!isPlainRecord(value)) {
    return undefined;
  }
  const field = Reflect.get(value, key);
  return typeof field === "string" && field.length > 0 ? field : undefined;
}

function readRecordNumber(value: unknown, key: string): number | null | undefined {
  if (!isPlainRecord(value)) {
    return undefined;
  }
  const field = Reflect.get(value, key);
  if (field === null) return null;
  return typeof field === "number" ? field : undefined;
}

function parseJsonRecord(text: string): Record<string, unknown> | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{")) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isPlainRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function extractRecordFromContentBlocks(
  blocks: readonly unknown[],
): Record<string, unknown> | undefined {
  for (const block of blocks) {
    if (!isPlainRecord(block)) continue;
    const text = readRecordString(block, "text");
    if (!text) continue;
    const parsed = parseJsonRecord(text);
    if (parsed) return parsed;
  }
  return undefined;
}

function hasUserCommandOutputFields(record: Record<string, unknown>): boolean {
  return (
    "status" in record ||
    "requestId" in record ||
    "command" in record ||
    "exitCode" in record ||
    "output" in record
  );
}

function unwrapUserCommandOutput(output: unknown): Record<string, unknown> | undefined {
  if (typeof output === "string") {
    return parseJsonRecord(output);
  }
  if (Array.isArray(output)) {
    return extractRecordFromContentBlocks(output);
  }
  if (!isPlainRecord(output)) {
    return undefined;
  }
  if (hasUserCommandOutputFields(output)) {
    return output;
  }
  const structured = Reflect.get(output, "structuredContent");
  if (isPlainRecord(structured)) {
    return structured;
  }
  const content = Reflect.get(output, "content");
  if (Array.isArray(content)) {
    return extractRecordFromContentBlocks(content);
  }
  return undefined;
}

function formatToolError(error: unknown): string | undefined {
  if (typeof error === "string") {
    const trimmed = error.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (isPlainRecord(error)) {
    const message = readRecordString(error, "message");
    if (message) return message.trim();
  }
  return undefined;
}

export interface UserCommandCardProps {
  serverId: string | null;
  agentId: string;
  detail: ToolCallDetail | undefined;
  status: "running" | "completed" | "failed" | "canceled";
  error?: unknown;
  readOnly?: boolean;
  disableOuterSpacing?: boolean;
}

interface ResolvedUserCommandData {
  livePrompt: UserCommandPrompt | undefined;
  liveStatus: "pending" | "running" | null;
  effectiveCommand: string;
  effectiveReason: string | undefined;
  effectiveCwd: string;
  effectiveTerminalId: string | undefined;
  outputStatus: string | undefined;
  outputText: string | undefined;
  outputNote: string | undefined;
  outputExitCode: number | null | undefined;
}

function findMatchingLivePrompt(params: {
  pendingPrompts: readonly UserCommandPrompt[];
  agentId: string;
  status: UserCommandCardProps["status"];
  outputStatus?: string;
  inputCommand?: string;
  requestedId?: string;
}): UserCommandPrompt | undefined {
  const { pendingPrompts, agentId, status, outputStatus, inputCommand, requestedId } = params;
  if (requestedId) {
    const byId = pendingPrompts.find((item) => item.id === requestedId);
    if (byId) return byId;
  }
  if (status !== "running" && outputStatus !== "waiting") return undefined;
  return (
    pendingPrompts.find(
      (item) => item.agentId === agentId && (!inputCommand || item.command === inputCommand),
    ) ?? pendingPrompts.find((item) => item.agentId === agentId)
  );
}

function resolveUserCommandData(params: {
  detail: ToolCallDetail | undefined;
  pendingPrompts: readonly UserCommandPrompt[];
  agentId: string;
  agentCwd?: string;
  status: UserCommandCardProps["status"];
  readOnly: boolean;
}): ResolvedUserCommandData {
  const { detail, pendingPrompts, agentId, agentCwd, status, readOnly } = params;
  const input = detail?.type === "unknown" ? detail.input : undefined;
  const rawOutput = detail?.type === "unknown" ? detail.output : undefined;
  const output = unwrapUserCommandOutput(rawOutput);
  const inputCommand = readRecordString(input, "command");
  const inputReason = readRecordString(input, "reason");
  const inputRequestId = readRecordString(input, "requestId");
  const outputStatus = readRecordString(output, "status");
  const outputRequestId = readRecordString(output, "requestId");
  const outputCommand = readRecordString(output, "command");
  const outputText = readRecordString(output, "output");
  const outputNote = readRecordString(output, "note");
  const outputExitCode = readRecordNumber(output, "exitCode");

  const livePrompt = findMatchingLivePrompt({
    pendingPrompts,
    agentId,
    status,
    outputStatus,
    inputCommand,
    requestedId: inputRequestId ?? outputRequestId,
  });

  return {
    livePrompt,
    liveStatus: livePrompt && !readOnly ? livePrompt.status : null,
    effectiveCommand:
      livePrompt?.executedCommand ?? livePrompt?.command ?? outputCommand ?? inputCommand ?? "",
    effectiveReason: livePrompt?.reason ?? inputReason,
    effectiveCwd: livePrompt?.cwd ?? agentCwd ?? "",
    effectiveTerminalId: livePrompt?.terminalId,
    outputStatus,
    outputText,
    outputNote,
    outputExitCode,
  };
}

function resolveUserCommandHeaderMeta(
  t: (key: string) => string,
  liveStatus: "pending" | "running" | null,
  awaitingPrompt: boolean,
  outputStatus: string | undefined,
  callStatus: UserCommandCardProps["status"],
) {
  if (liveStatus === "pending" || awaitingPrompt) {
    return {
      title: t("userCommand.titlePending"),
      icon: <ThemedHand size={14} uniProps={amberColor} />,
    };
  }
  if (liveStatus === "running") {
    return {
      title: t("userCommand.titleRunning"),
      icon: <ThemedTerminal size={14} uniProps={accentColor} />,
    };
  }
  if (outputStatus === "completed" || (outputStatus === undefined && callStatus === "completed")) {
    return {
      title: t("userCommand.titleCompleted"),
      icon: <ThemedCheck size={14} uniProps={successColor} />,
    };
  }
  if (outputStatus === "declined") {
    return {
      title: t("userCommand.titleDeclined"),
      icon: <ThemedXCircle size={14} uniProps={errorColor} />,
    };
  }
  if (outputStatus === "failed" || callStatus === "failed") {
    return {
      title: t("userCommand.titleFailed"),
      icon: <ThemedXCircle size={14} uniProps={errorColor} />,
    };
  }
  return {
    title: t("userCommand.titleOther"),
    icon: <ThemedXCircle size={14} uniProps={errorColor} />,
  };
}

interface ShareOutputCheckboxProps {
  checked: boolean;
  disabled: boolean;
  accent: "amber" | "blue";
  onToggle: () => void;
}

function ShareOutputCheckbox({ checked, disabled, accent, onToggle }: ShareOutputCheckboxProps) {
  const { t } = useTranslation();
  const accessibilityState = useMemo(() => ({ checked, disabled }), [checked, disabled]);
  const checkedColor = accent === "amber" ? amberColor : accentColor;

  return (
    <PressHighlight
      onPress={onToggle}
      disabled={disabled}
      accessibilityRole="checkbox"
      accessibilityState={accessibilityState}
      style={[styles.shareRow, disabled && styles.shareRowDisabled]}
      testID="user-command-share-output"
    >
      {checked ? (
        <ThemedSquareCheck size={15} uniProps={checkedColor} />
      ) : (
        <ThemedSquare size={15} uniProps={mutedColor} />
      )}
      <Text style={styles.shareLabel}>{t("userCommand.shareOutputLabel")}</Text>
    </PressHighlight>
  );
}

interface PendingCommandBodyProps {
  initialCommand: string;
  editedCommand: string;
  shareOutput: boolean;
  actionError: string | null;
  submitting: "run" | "decline" | null;
  hasClient: boolean;
  onChangeCommand: (text: string) => void;
  onToggleShareOutput: () => void;
  onDecline: () => void;
  onRun: () => void;
}

function PendingCommandBody({
  initialCommand,
  editedCommand,
  shareOutput,
  actionError,
  submitting,
  hasClient,
  onChangeCommand,
  onToggleShareOutput,
  onDecline,
  onRun,
}: PendingCommandBodyProps) {
  const { t } = useTranslation();
  const canRun = editedCommand.trim().length > 0 && submitting === null && hasClient;

  return (
    <>
      <FormTextInput
        initialValue={initialCommand}
        onChangeText={onChangeCommand}
        monospace
        multiline
        autoCapitalize="none"
        autoCorrect={false}
        spellCheck={false}
        editable={submitting === null}
        placeholder={t("userCommand.commandPlaceholder")}
        style={styles.commandInput}
        testID="user-command-input"
      />

      <ShareOutputCheckbox
        checked={shareOutput}
        disabled={submitting !== null}
        accent="amber"
        onToggle={onToggleShareOutput}
      />

      {actionError ? <Text style={styles.errorText}>{actionError}</Text> : null}

      <View style={styles.actionsRow}>
        <Button
          size="sm"
          variant="secondary"
          onPress={onDecline}
          disabled={submitting !== null || !hasClient}
          loading={submitting === "decline"}
          testID="user-command-decline"
        >
          {t("userCommand.decline")}
        </Button>

        <Button
          size="sm"
          variant="default"
          leftIcon={runIcon}
          onPress={onRun}
          disabled={!canRun}
          loading={submitting === "run"}
          testID="user-command-run"
        >
          {submitting === "run" ? t("userCommand.starting") : t("userCommand.run")}
        </Button>
      </View>
    </>
  );
}

interface RunningTerminalAreaProps {
  serverId: string | null;
  terminalId?: string;
  effectiveCwd: string;
  fullscreenOpen: boolean;
  isWorkspaceFocused: boolean;
  isPaneFocused: boolean;
  onOpenFullscreen: () => void;
  onOpenWorkspaceFile: (request: WorkspaceFileOpenRequest) => void;
}

function RunningTerminalArea({
  serverId,
  terminalId,
  effectiveCwd,
  fullscreenOpen,
  isWorkspaceFocused,
  isPaneFocused,
  onOpenFullscreen,
  onOpenWorkspaceFile,
}: RunningTerminalAreaProps) {
  const { t } = useTranslation();
  const handleOpenPath = useCallback<EmbeddedTerminalPaneProps["onOpenPath"]>(
    (target, disposition) => {
      onOpenWorkspaceFile({
        location: { path: target.path, lineStart: target.lineStart, lineEnd: target.lineEnd },
        disposition,
      });
    },
    [onOpenWorkspaceFile],
  );
  if (!serverId || !terminalId || !effectiveCwd) {
    return null;
  }
  if (fullscreenOpen) {
    return (
      <View style={styles.fullscreenPlaceholder} testID="user-command-fullscreen-placeholder">
        <Text style={styles.fullscreenPlaceholderText}>{t("agentShell.expandedPlaceholder")}</Text>
        <Button size="sm" variant="secondary" leftIcon={maximizeIcon} onPress={onOpenFullscreen}>
          {t("agentShell.expandTerminal")}
        </Button>
      </View>
    );
  }
  return (
    <View style={styles.liveTerminalBox} testID="user-command-live-terminal">
      <EmbeddedTerminalPane
        serverId={serverId}
        cwd={effectiveCwd}
        terminalId={terminalId}
        presentation="embedded"
        isWorkspaceFocused={isWorkspaceFocused}
        isPaneFocused={isPaneFocused}
        onOpenFileExplorer={noopFileOpen}
        onOpenPath={handleOpenPath}
      />
    </View>
  );
}

interface RunningCommandBodyProps {
  serverId: string | null;
  terminalId?: string;
  effectiveCwd: string;
  command: string;
  shareOutput: boolean;
  fullscreenOpen: boolean;
  readOnly: boolean;
  completing: boolean;
  togglingShare: boolean;
  hasClient: boolean;
  actionError: string | null;
  isWorkspaceFocused: boolean;
  isPaneFocused: boolean;
  hasPaneContext: boolean;
  onOpenWorkspaceFile: (request: WorkspaceFileOpenRequest) => void;
  onOpenFullscreen: () => void;
  onSendQuickInput: (data: string) => void;
  onToggleShareOutput: () => void;
  onOpenInTerminalTab: () => void;
  onComplete: () => void;
}

function RunningCommandBody({
  serverId,
  terminalId,
  effectiveCwd,
  command,
  shareOutput,
  fullscreenOpen,
  readOnly,
  completing,
  togglingShare,
  hasClient,
  actionError,
  isWorkspaceFocused,
  isPaneFocused,
  hasPaneContext,
  onOpenWorkspaceFile,
  onOpenFullscreen,
  onSendQuickInput,
  onToggleShareOutput,
  onOpenInTerminalTab,
  onComplete,
}: RunningCommandBodyProps) {
  const { t } = useTranslation();
  const canRenderLiveTerminal = Boolean(terminalId && serverId && effectiveCwd);

  return (
    <>
      <Text style={styles.commandEchoText} selectable numberOfLines={2}>
        $ {command}
      </Text>

      <RunningTerminalArea
        serverId={serverId}
        terminalId={terminalId}
        effectiveCwd={effectiveCwd}
        fullscreenOpen={fullscreenOpen}
        isWorkspaceFocused={isWorkspaceFocused}
        isPaneFocused={isPaneFocused}
        onOpenFullscreen={onOpenFullscreen}
        onOpenWorkspaceFile={onOpenWorkspaceFile}
      />

      {canRenderLiveTerminal && !readOnly ? (
        <UserShellQuickInputBar
          disabled={!hasClient || completing}
          onSendInput={onSendQuickInput}
        />
      ) : null}

      {!readOnly ? (
        <ShareOutputCheckbox
          checked={shareOutput}
          disabled={!hasClient || completing || togglingShare}
          accent="blue"
          onToggle={onToggleShareOutput}
        />
      ) : null}

      {actionError ? <Text style={styles.errorText}>{actionError}</Text> : null}

      <View style={styles.actionsRow}>
        {canRenderLiveTerminal ? (
          <Button
            size="sm"
            variant="secondary"
            leftIcon={maximizeIcon}
            onPress={onOpenFullscreen}
            testID="user-command-expand"
          >
            {t("agentShell.expandTerminal")}
          </Button>
        ) : null}

        {terminalId && hasPaneContext ? (
          <Button
            size="sm"
            variant="secondary"
            leftIcon={openTabIcon}
            onPress={onOpenInTerminalTab}
            testID="user-command-open-tab"
          >
            {t("agentShell.openTerminal")}
          </Button>
        ) : null}

        {!readOnly ? (
          <Button
            size="sm"
            variant="default"
            onPress={onComplete}
            disabled={completing || !hasClient}
            loading={completing}
            testID="user-command-complete"
          >
            {completing ? t("userCommand.completing") : t("userCommand.completeAndReturn")}
          </Button>
        ) : null}
      </View>
    </>
  );
}

interface AwaitingCommandBodyProps {
  command?: string;
  onFillInTerminal?: () => void;
}

function AwaitingCommandBody({ command, onFillInTerminal }: AwaitingCommandBodyProps) {
  const { t } = useTranslation();

  return (
    <>
      {command ? (
        <Text style={styles.commandEchoText} selectable>
          $ {command}
        </Text>
      ) : null}
      <View style={styles.syncingRow} testID="user-command-syncing">
        <ThemedSpinner size="small" uniProps={mutedColor} />
        <Text style={styles.syncingText}>{t("userCommand.syncingPrompt")}</Text>
      </View>
      {command && onFillInTerminal ? (
        <View style={styles.actionsRow}>
          <Button
            size="sm"
            variant="secondary"
            leftIcon={terminalIcon}
            onPress={onFillInTerminal}
            testID="user-command-fill-terminal"
          >
            {t("userCommand.fillInTerminal")}
          </Button>
        </View>
      ) : null}
    </>
  );
}

interface SettledCommandBodyProps {
  command?: string;
  note?: string;
  errorText?: string;
  output?: string;
  outputStatus?: string;
  onFillInTerminal?: () => void;
}

function SettledCommandBody({
  command,
  note,
  errorText,
  output,
  outputStatus,
  onFillInTerminal,
}: SettledCommandBodyProps) {
  const { t } = useTranslation();
  const hasOutput = Boolean(output && output.length > 0);
  const showEmptyOutput = !hasOutput && (outputStatus === "completed" || outputStatus === "failed");

  return (
    <>
      {command ? (
        <Text style={styles.commandEchoText} selectable>
          $ {command}
        </Text>
      ) : null}
      {errorText ? <Text style={styles.errorText}>{errorText}</Text> : null}
      {note ? <Text style={styles.noteText}>{note}</Text> : null}
      {hasOutput ? (
        <ScrollView style={styles.outputScroll} nestedScrollEnabled>
          <Text style={styles.outputText} selectable>
            {output}
          </Text>
        </ScrollView>
      ) : null}
      {showEmptyOutput ? <Text style={styles.emptyOutput}>{t("agentShell.noOutput")}</Text> : null}
      {command && onFillInTerminal ? (
        <View style={styles.actionsRow}>
          <Button
            size="sm"
            variant="secondary"
            leftIcon={terminalIcon}
            onPress={onFillInTerminal}
            testID="user-command-fill-terminal"
          >
            {t("userCommand.fillInTerminal")}
          </Button>
        </View>
      ) : null}
    </>
  );
}

function UserCommandHeaderStatus({
  liveStatus,
  settledBadgeStatus,
  outputExitCode,
}: {
  liveStatus: "pending" | "running" | null;
  settledBadgeStatus: UserCommandCardProps["status"];
  outputExitCode: number | null | undefined;
}) {
  if (liveStatus === "running") {
    return <UserShellStatusBadge status="running" />;
  }
  if (liveStatus === null && outputExitCode !== undefined) {
    return <UserShellStatusBadge status={settledBadgeStatus} exitCode={outputExitCode} />;
  }
  return null;
}

function useUserCommandCardActions(params: {
  serverId: string | null;
  client: DaemonClient | null | undefined;
  livePrompt: UserCommandPrompt | undefined;
  editedCommand: string;
  shareOutput: boolean;
  upsertUserCommandPrompt?: (serverId: string, prompt: UserCommandPrompt) => void;
  setShareOutput: React.Dispatch<React.SetStateAction<boolean>>;
  setFullscreenOpen: React.Dispatch<React.SetStateAction<boolean>>;
  t: (key: string) => string;
}) {
  const {
    serverId,
    client,
    livePrompt,
    editedCommand,
    shareOutput,
    upsertUserCommandPrompt,
    setShareOutput,
    setFullscreenOpen,
    t,
  } = params;
  const [submitting, setSubmitting] = useState<"run" | "decline" | null>(null);
  const [completing, setCompleting] = useState(false);
  const [togglingShare, setTogglingShare] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const handleTogglePendingShare = useCallback(() => {
    setShareOutput((current) => !current);
  }, [setShareOutput]);

  const handleToggleRunningShare = useCallback(async () => {
    if (!client || !livePrompt || togglingShare) return;
    const nextValue = !shareOutput;
    setShareOutput(nextValue);
    setTogglingShare(true);
    setActionError(null);
    try {
      const response = await client.respondToUserCommandPrompt({
        promptId: livePrompt.id,
        action: "set_share_output",
        shareOutput: nextValue,
      });
      if (!response.success) {
        setShareOutput(!nextValue);
        setActionError(response.error ?? t("userCommand.actionFailed"));
      }
    } catch (error) {
      setShareOutput(!nextValue);
      setActionError(error instanceof Error ? error.message : t("userCommand.actionFailed"));
    } finally {
      setTogglingShare(false);
    }
  }, [client, livePrompt, setShareOutput, shareOutput, t, togglingShare]);

  const handleRun = useCallback(async () => {
    if (!client || !livePrompt || submitting !== null) return;
    const trimmed = editedCommand.trim();
    if (!trimmed) return;
    setSubmitting("run");
    setActionError(null);
    try {
      const response = await client.runUserCommandPrompt({
        promptId: livePrompt.id,
        command: trimmed,
        shareOutput,
      });
      if (!response.success) {
        setActionError(response.error ?? t("userCommand.actionFailed"));
      } else if (response.prompt && serverId) {
        upsertUserCommandPrompt?.(serverId, response.prompt);
      }
    } catch (error) {
      setActionError(error instanceof Error ? error.message : t("userCommand.actionFailed"));
    } finally {
      setSubmitting(null);
    }
  }, [
    client,
    editedCommand,
    livePrompt,
    serverId,
    shareOutput,
    submitting,
    t,
    upsertUserCommandPrompt,
  ]);

  const handleDecline = useCallback(async () => {
    if (!client || !livePrompt || submitting !== null) return;
    setSubmitting("decline");
    setActionError(null);
    try {
      const response = await client.respondToUserCommandPrompt({
        promptId: livePrompt.id,
        action: "decline",
      });
      if (!response.success) {
        setActionError(response.error ?? t("userCommand.actionFailed"));
      }
    } catch (error) {
      setActionError(error instanceof Error ? error.message : t("userCommand.actionFailed"));
    } finally {
      setSubmitting(null);
    }
  }, [client, livePrompt, submitting, t]);

  const handleComplete = useCallback(async () => {
    if (!client || !livePrompt || completing) return;
    setCompleting(true);
    setActionError(null);
    try {
      const response = await client.respondToUserCommandPrompt({
        promptId: livePrompt.id,
        action: "complete",
        shareOutput,
      });
      if (!response.success) {
        setActionError(response.error ?? t("userCommand.actionFailed"));
      } else {
        setFullscreenOpen(false);
      }
    } catch (error) {
      setActionError(error instanceof Error ? error.message : t("userCommand.actionFailed"));
    } finally {
      setCompleting(false);
    }
  }, [client, completing, livePrompt, setFullscreenOpen, shareOutput, t]);

  return {
    submitting,
    completing,
    togglingShare,
    actionError,
    handleTogglePendingShare,
    handleToggleRunningShare,
    handleRun,
    handleDecline,
    handleComplete,
  };
}

function UserCommandCardBody(props: {
  data: ResolvedUserCommandData;
  awaitingPrompt: boolean;
  errorText?: string;
  serverId: string | null;
  readOnly: boolean;
  editedCommand: string;
  shareOutput: boolean;
  fullscreenOpen: boolean;
  submitting: "run" | "decline" | null;
  completing: boolean;
  togglingShare: boolean;
  actionError: string | null;
  hasClient: boolean;
  isWorkspaceFocused: boolean;
  isPaneFocused: boolean;
  hasPaneContext: boolean;
  onChangeCommand: (text: string) => void;
  onTogglePendingShare: () => void;
  onToggleRunningShare: () => void;
  onDecline: () => void;
  onRun: () => void;
  onOpenWorkspaceFile: (request: WorkspaceFileOpenRequest) => void;
  onOpenFullscreen: () => void;
  onSendQuickInput: (data: string) => void;
  onOpenInTerminalTab: () => void;
  onComplete: () => void;
  onFillInTerminal?: () => void;
}) {
  const { data } = props;
  if (data.liveStatus === "pending") {
    return (
      <PendingCommandBody
        key={data.livePrompt?.id ?? "pending"}
        initialCommand={data.livePrompt?.command ?? data.effectiveCommand}
        editedCommand={props.editedCommand}
        shareOutput={props.shareOutput}
        actionError={props.actionError}
        submitting={props.submitting}
        hasClient={props.hasClient}
        onChangeCommand={props.onChangeCommand}
        onToggleShareOutput={props.onTogglePendingShare}
        onDecline={props.onDecline}
        onRun={props.onRun}
      />
    );
  }
  if (data.liveStatus === "running") {
    return (
      <RunningCommandBody
        serverId={props.serverId}
        terminalId={data.effectiveTerminalId}
        effectiveCwd={data.effectiveCwd}
        command={data.effectiveCommand}
        shareOutput={props.shareOutput}
        fullscreenOpen={props.fullscreenOpen}
        readOnly={props.readOnly}
        completing={props.completing}
        togglingShare={props.togglingShare}
        hasClient={props.hasClient}
        actionError={props.actionError}
        isWorkspaceFocused={props.isWorkspaceFocused}
        isPaneFocused={props.isPaneFocused}
        hasPaneContext={props.hasPaneContext}
        onOpenWorkspaceFile={props.onOpenWorkspaceFile}
        onOpenFullscreen={props.onOpenFullscreen}
        onSendQuickInput={props.onSendQuickInput}
        onToggleShareOutput={props.onToggleRunningShare}
        onOpenInTerminalTab={props.onOpenInTerminalTab}
        onComplete={props.onComplete}
      />
    );
  }
  if (props.awaitingPrompt) {
    return (
      <AwaitingCommandBody
        command={data.effectiveCommand}
        onFillInTerminal={props.onFillInTerminal}
      />
    );
  }
  return (
    <SettledCommandBody
      command={data.effectiveCommand}
      note={data.outputNote}
      errorText={props.errorText}
      output={data.outputText}
      outputStatus={data.outputStatus}
      onFillInTerminal={props.onFillInTerminal}
    />
  );
}

function resolveCardBorderStyle(liveStatus: "pending" | "running" | null, awaitingPrompt: boolean) {
  if (liveStatus === "pending" || awaitingPrompt) return styles.cardPending;
  if (liveStatus === "running") return styles.cardRunning;
  return styles.cardSettled;
}

function UserCommandCardHeader(props: {
  liveStatus: "pending" | "running" | null;
  awaitingPrompt: boolean;
  outputStatus: string | undefined;
  status: UserCommandCardProps["status"];
  outputExitCode: number | null | undefined;
  isExpanded: boolean;
  showHeaderExpand: boolean;
  onToggleExpanded: () => void;
  onOpenFullscreen: () => void;
}) {
  const { t } = useTranslation();
  const headerMeta = resolveUserCommandHeaderMeta(
    t,
    props.liveStatus,
    props.awaitingPrompt,
    props.outputStatus,
    props.status,
  );
  const settledBadgeStatus: UserCommandCardProps["status"] =
    props.outputStatus === "failed" ? "failed" : props.status;
  const headerLocked = props.liveStatus !== null || props.awaitingPrompt;
  const headerAccessibilityState = useMemo(
    () => ({ expanded: props.isExpanded }),
    [props.isExpanded],
  );

  return (
    <View style={styles.headerRow}>
      <PressHighlight
        onPress={props.onToggleExpanded}
        disabled={headerLocked}
        accessibilityRole="button"
        accessibilityState={headerAccessibilityState}
        style={styles.header}
        testID="user-command-header"
      >
        <View style={styles.headerLeft}>
          {headerMeta.icon}
          <Text style={styles.headerTitle} numberOfLines={1}>
            {headerMeta.title}
          </Text>
        </View>
        <View style={styles.headerRight}>
          <UserCommandHeaderStatus
            liveStatus={props.liveStatus}
            settledBadgeStatus={settledBadgeStatus}
            outputExitCode={props.outputExitCode}
          />
          {!headerLocked ? (
            <View style={props.isExpanded ? styles.chevronOpen : undefined}>
              <ThemedChevron size={14} uniProps={mutedColor} />
            </View>
          ) : null}
        </View>
      </PressHighlight>

      {props.showHeaderExpand ? (
        <PressHighlight
          onPress={props.onOpenFullscreen}
          accessibilityRole="button"
          accessibilityLabel={t("agentShell.expandTerminalAccessibility")}
          style={styles.headerExpandButton}
          testID="user-command-expand-header"
        >
          <ThemedMaximize size={14} uniProps={mutedColor} />
        </PressHighlight>
      ) : null}
    </View>
  );
}

function useUserCommandSession(serverId: string | null, agentId: string) {
  const client = useSessionStore((state) => (serverId ? state.sessions[serverId]?.client : null));
  const agentCwd = useSessionStore((state) =>
    serverId ? state.sessions[serverId]?.agents.get(agentId)?.cwd : undefined,
  );
  const pendingPrompts = useSessionStore((state) =>
    serverId
      ? (state.sessions[serverId]?.pendingUserCommandPrompts ?? EMPTY_PROMPTS)
      : EMPTY_PROMPTS,
  );
  const supportsUserCommandHandoff = useSessionStore(
    (state) =>
      (serverId
        ? state.sessions[serverId]?.serverInfo?.features?.userCommandHandoff === true
        : false) || false,
  );
  const setPendingUserCommandPrompts = useSessionStore(
    (state) => state.setPendingUserCommandPrompts,
  );
  const upsertUserCommandPrompt = useSessionStore((state) => state.upsertUserCommandPrompt);
  return {
    client,
    agentCwd,
    pendingPrompts,
    supportsUserCommandHandoff,
    setPendingUserCommandPrompts,
    upsertUserCommandPrompt,
  };
}

function canExpandRunningCommand(data: ResolvedUserCommandData, serverId: string | null): boolean {
  return Boolean(
    data.liveStatus === "running" && data.effectiveTerminalId && serverId && data.effectiveCwd,
  );
}

export function UserCommandCard({
  serverId,
  agentId,
  detail,
  status,
  error,
  readOnly = false,
  disableOuterSpacing = false,
}: UserCommandCardProps) {
  const { t } = useTranslation();
  const hold = useDisclosureHold();
  const paneContext = usePaneContextOptional();
  const paneFocus = usePaneFocusOptional();
  const onPrefillShell = useMarkdownShellPrefill();
  const {
    client,
    agentCwd,
    pendingPrompts,
    supportsUserCommandHandoff,
    setPendingUserCommandPrompts,
    upsertUserCommandPrompt,
  } = useUserCommandSession(serverId, agentId);

  const data = useMemo(
    () =>
      resolveUserCommandData({
        detail,
        pendingPrompts,
        agentId,
        agentCwd,
        status,
        readOnly,
      }),
    [agentCwd, agentId, detail, pendingPrompts, readOnly, status],
  );

  const awaitingPrompt =
    data.liveStatus === null &&
    !readOnly &&
    (status === "running" || data.outputStatus === "waiting");
  const errorText = useMemo(() => formatToolError(error), [error]);

  const [editedCommand, setEditedCommand] = useState(data.effectiveCommand);
  const [shareOutput, setShareOutput] = useState(data.livePrompt?.shareOutput ?? true);
  const [fullscreenOpen, setFullscreenOpen] = useState(false);
  const [userExpanded, setUserExpanded] = useState(false);

  const livePromptId = data.livePrompt?.id;
  const livePromptCommand = data.livePrompt?.command;
  const livePromptShareOutput = data.livePrompt?.shareOutput;

  useEffect(() => {
    if (livePromptCommand !== undefined) setEditedCommand(livePromptCommand);
  }, [livePromptCommand, livePromptId]);

  useEffect(() => {
    if (livePromptShareOutput !== undefined) setShareOutput(livePromptShareOutput);
  }, [livePromptShareOutput, livePromptId]);

  // Recover the live prompt if a broadcast was missed or the host hasn't been updated yet.
  useEffect(() => {
    if (
      !awaitingPrompt ||
      !serverId ||
      !client ||
      !supportsUserCommandHandoff ||
      typeof client.listUserCommandPrompts !== "function"
    ) {
      return;
    }
    let active = true;
    void client
      .listUserCommandPrompts()
      .then(({ prompts }) => {
        if (active) setPendingUserCommandPrompts?.(serverId, prompts);
        return undefined;
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [awaitingPrompt, client, serverId, setPendingUserCommandPrompts, supportsUserCommandHandoff]);

  const actions = useUserCommandCardActions({
    serverId,
    client,
    livePrompt: data.livePrompt,
    editedCommand,
    shareOutput,
    upsertUserCommandPrompt,
    setShareOutput,
    setFullscreenOpen,
    t,
  });

  const isExpanded = data.liveStatus !== null || awaitingPrompt || userExpanded;
  const toggleExpanded = useCallback(() => {
    if (data.liveStatus !== null || awaitingPrompt) return;
    hold(() => setUserExpanded((current) => !current));
  }, [awaitingPrompt, data.liveStatus, hold]);

  const handleOpenFullscreen = useCallback(() => setFullscreenOpen(true), []);
  const handleCloseFullscreen = useCallback(() => setFullscreenOpen(false), []);

  const shellPrefillText = useMemo(
    () => (data.effectiveCommand ? formatShellComposerPrefill(data.effectiveCommand) : null),
    [data.effectiveCommand],
  );
  const handleFillInTerminal = useMemo(() => {
    if (readOnly || !onPrefillShell || !shellPrefillText) return undefined;
    return () => onPrefillShell(shellPrefillText);
  }, [onPrefillShell, readOnly, shellPrefillText]);

  const handleSendQuickInput = useCallback(
    (inputData: string) => {
      if (!client || !data.effectiveTerminalId || readOnly) return;
      client.sendTerminalInput(data.effectiveTerminalId, { type: "input", data: inputData });
    },
    [client, data.effectiveTerminalId, readOnly],
  );

  const handleOpenInTerminalTab = useCallback(() => {
    if (!paneContext || !data.effectiveTerminalId) return;
    paneContext.commands.openTab({ kind: "terminal", terminalId: data.effectiveTerminalId });
  }, [data.effectiveTerminalId, paneContext]);

  const handleOpenWorkspaceFile = useMemo(
    () => paneContext?.commands.openFileInWorkspace ?? noopFileOpen,
    [paneContext],
  );

  const showHeaderExpand = canExpandRunningCommand(data, serverId);
  const showFullscreen = fullscreenOpen && data.liveStatus === "running";
  const isWorkspaceFocused = paneFocus ? paneFocus.isWorkspaceFocused : true;
  const isPaneFocused = paneFocus ? paneFocus.isPaneFocused : true;

  return (
    <View
      style={[
        styles.card,
        resolveCardBorderStyle(data.liveStatus, awaitingPrompt),
        disableOuterSpacing && styles.cardNoOuterSpacing,
      ]}
      testID="user-command-card"
    >
      <UserCommandCardHeader
        liveStatus={data.liveStatus}
        awaitingPrompt={awaitingPrompt}
        outputStatus={data.outputStatus}
        status={status}
        outputExitCode={data.outputExitCode}
        isExpanded={isExpanded}
        showHeaderExpand={showHeaderExpand}
        onToggleExpanded={toggleExpanded}
        onOpenFullscreen={handleOpenFullscreen}
      />

      {isExpanded ? (
        <View style={styles.body}>
          {data.effectiveReason ? (
            <Text style={styles.reasonText}>{data.effectiveReason}</Text>
          ) : null}
          <UserCommandCardBody
            data={data}
            awaitingPrompt={awaitingPrompt}
            errorText={errorText}
            serverId={serverId}
            readOnly={readOnly}
            editedCommand={editedCommand}
            shareOutput={shareOutput}
            fullscreenOpen={fullscreenOpen}
            submitting={actions.submitting}
            completing={actions.completing}
            togglingShare={actions.togglingShare}
            actionError={actions.actionError}
            hasClient={Boolean(client)}
            isWorkspaceFocused={isWorkspaceFocused}
            isPaneFocused={isPaneFocused}
            hasPaneContext={Boolean(paneContext)}
            onChangeCommand={setEditedCommand}
            onTogglePendingShare={actions.handleTogglePendingShare}
            onToggleRunningShare={actions.handleToggleRunningShare}
            onDecline={actions.handleDecline}
            onRun={actions.handleRun}
            onOpenWorkspaceFile={handleOpenWorkspaceFile}
            onOpenFullscreen={handleOpenFullscreen}
            onSendQuickInput={handleSendQuickInput}
            onOpenInTerminalTab={handleOpenInTerminalTab}
            onComplete={actions.handleComplete}
            onFillInTerminal={handleFillInTerminal}
          />
        </View>
      ) : null}

      {showFullscreen ? (
        <UserShellFullscreenModal
          visible={fullscreenOpen}
          serverId={serverId}
          terminalId={data.effectiveTerminalId}
          effectiveCwd={data.effectiveCwd}
          command={data.effectiveCommand}
          status="running"
          errorText={actions.actionError}
          isRunning
          readOnly={readOnly}
          finishing={actions.completing}
          hasClient={Boolean(client)}
          completeLabel={t("userCommand.completeAndReturn")}
          onClose={handleCloseFullscreen}
          onMarkComplete={actions.handleComplete}
          onOpenWorkspaceFile={handleOpenWorkspaceFile}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  card: {
    borderWidth: theme.borderWidth[1],
    borderRadius: theme.borderRadius.lg,
    backgroundColor: theme.colors.surface0,
    overflow: "hidden",
    marginVertical: theme.spacing[2],
  },
  cardNoOuterSpacing: {
    marginVertical: 0,
  },
  cardPending: {
    borderColor: theme.colors.statusWarning,
  },
  cardRunning: {
    borderColor: theme.colors.palette.blue[500],
  },
  cardSettled: {
    borderColor: theme.colors.border,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: theme.colors.surface1,
  },
  header: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[2],
  },
  headerLeft: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  headerTitle: {
    flex: 1,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.semibold,
  },
  headerRight: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    flexShrink: 0,
  },
  headerExpandButton: {
    paddingHorizontal: theme.spacing[2],
    paddingVertical: theme.spacing[2],
    marginRight: theme.spacing[1],
    borderRadius: theme.borderRadius.md,
    alignItems: "center",
    justifyContent: "center",
  },
  chevronOpen: {
    transform: [{ rotate: "90deg" }],
  },
  body: {
    padding: theme.spacing[3],
    gap: theme.spacing[2],
    borderTopWidth: theme.borderWidth[1],
    borderTopColor: theme.colors.border,
  },
  reasonText: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    lineHeight: 20,
  },
  commandInput: {
    minHeight: 40,
    maxHeight: 140,
  },
  commandEchoText: {
    color: theme.colors.foreground,
    fontFamily: theme.fontFamily.mono,
    fontSize: theme.fontSize.code,
    backgroundColor: theme.colors.surface1,
    paddingHorizontal: theme.spacing[2],
    paddingVertical: theme.spacing[2],
    borderRadius: theme.borderRadius.md,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
  },
  shareRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingVertical: theme.spacing[1],
    borderRadius: theme.borderRadius.sm,
  },
  shareRowDisabled: {
    opacity: 0.5,
  },
  shareLabel: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    flexShrink: 1,
  },
  liveTerminalBox: {
    height: isWeb ? 260 : 280,
    borderRadius: theme.borderRadius.md,
    overflow: "hidden",
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface0,
  },
  fullscreenPlaceholder: {
    minHeight: 88,
    borderRadius: theme.borderRadius.md,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface1,
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[3],
    alignItems: "center",
    justifyContent: "center",
    gap: theme.spacing[2],
  },
  fullscreenPlaceholderText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    textAlign: "center",
  },
  actionsRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: theme.spacing[2],
    paddingTop: theme.spacing[1],
  },
  noteText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  outputScroll: {
    maxHeight: 240,
    backgroundColor: theme.colors.surface1,
    borderRadius: theme.borderRadius.md,
    padding: theme.spacing[2],
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
  },
  outputText: {
    color: theme.colors.foreground,
    fontFamily: theme.fontFamily.mono,
    fontSize: theme.fontSize.code,
    lineHeight: 18,
  },
  emptyOutput: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontStyle: "italic",
  },
  syncingRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  syncingText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  errorText: {
    color: theme.colors.statusDanger,
    fontSize: theme.fontSize.sm,
  },
}));
