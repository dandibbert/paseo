import { useCallback, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Modal, ScrollView, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import Check from "lucide-react-native/icons/check";
import ChevronRight from "lucide-react-native/icons/chevron-right";
import ExternalLink from "lucide-react-native/icons/external-link";
import Keyboard from "lucide-react-native/icons/keyboard";
import Maximize2 from "lucide-react-native/icons/maximize-2";
import Send from "lucide-react-native/icons/send";
import Terminal from "lucide-react-native/icons/terminal";
import XCircle from "lucide-react-native/icons/circle-x";
import { useDisclosureHold } from "@/agent-stream/disclosure";
import { Button } from "@/components/ui/button";
import { FormTextInput } from "@/components/ui/form-field";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { PressHighlight } from "@/components/ui/press-highlight";
import type { EditingTextInputHandle } from "@/components/ui/text-input";
import {
  EmbeddedTerminalPane,
  type EmbeddedTerminalPaneProps,
} from "@/components/embedded-terminal-pane";
import { isWeb } from "@/constants/platform";
import { usePaneContextOptional, usePaneFocusOptional } from "@/panels/pane-context";
import { useSessionStore } from "@/stores/session-store";
import type { Theme } from "@/styles/theme";
import type { WorkspaceFileOpenRequest } from "@/workspace/file-open";

const ThemedTerminal = withUnistyles(Terminal);
const ThemedChevron = withUnistyles(ChevronRight);
const ThemedCheck = withUnistyles(Check);
const ThemedXCircle = withUnistyles(XCircle);
const ThemedSpinner = withUnistyles(LoadingSpinner);
const ThemedMaximize = withUnistyles(Maximize2);
const ThemedKeyboard = withUnistyles(Keyboard);

const mutedColor = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const foregroundColor = (theme: Theme) => ({ color: theme.colors.foreground });
const accentColor = (theme: Theme) => ({ color: theme.colors.palette.blue[500] });
const successColor = (theme: Theme) => ({ color: theme.colors.statusSuccess });
const errorColor = (theme: Theme) => ({ color: theme.colors.statusDanger });

const noopFileOpen = () => undefined;
const externalLinkIcon = (color: string) => <ExternalLink size={13} color={color} />;
const maximizeIcon = (color: string) => <Maximize2 size={13} color={color} />;
const sendIcon = (color: string) => <Send size={13} color={color} />;

const MODAL_LIVE_SAFE_AREA_EDGES = ["top", "left", "right"] as const;
const MODAL_STATIC_SAFE_AREA_EDGES = ["top", "left", "right", "bottom"] as const;

export interface UserShellCommandCardProps {
  serverId: string | null;
  agentId: string;
  callId: string;
  command: string;
  cwd?: string;
  output?: string;
  exitCode?: number | null;
  terminalId?: string;
  status: "running" | "completed" | "failed" | "canceled";
  error?: unknown;
  readOnly?: boolean;
  disableOuterSpacing?: boolean;
}

export interface UserShellStatusBadgeProps {
  status: UserShellCommandCardProps["status"];
  exitCode?: number | null;
}

export function UserShellStatusBadge({ status, exitCode }: UserShellStatusBadgeProps) {
  const { t } = useTranslation();

  if (status === "running") {
    return (
      <View style={styles.statusBadge}>
        <ThemedSpinner size="small" uniProps={mutedColor} />
        <Text style={styles.statusTextRunning}>{t("agentShell.running")}</Text>
      </View>
    );
  }

  const exitLabel =
    exitCode !== undefined && exitCode !== null
      ? t("agentShell.exitCode", { code: exitCode })
      : null;

  if (status === "completed") {
    return (
      <View style={styles.statusBadge}>
        <ThemedCheck size={12} uniProps={successColor} />
        <Text style={styles.statusTextSuccess}>{exitLabel ?? t("terminalControl.doneLabel")}</Text>
      </View>
    );
  }

  return (
    <View style={styles.statusBadge}>
      <ThemedXCircle size={12} uniProps={errorColor} />
      <Text style={styles.statusTextError}>{exitLabel ?? t("paneFind.failed")}</Text>
    </View>
  );
}

export interface UserShellQuickInputBarProps {
  disabled: boolean;
  onSendInput: (data: string) => void;
}

export function UserShellQuickInputBar({ disabled, onSendInput }: UserShellQuickInputBarProps) {
  const { t } = useTranslation();
  const [replyOpen, setReplyOpen] = useState(false);
  const [replyText, setReplyText] = useState("");
  const inputRef = useRef<EditingTextInputHandle>(null);

  const sendYes = useCallback(() => onSendInput("y\r"), [onSendInput]);
  const sendNo = useCallback(() => onSendInput("n\r"), [onSendInput]);
  const sendEnter = useCallback(() => onSendInput("\r"), [onSendInput]);
  const sendInterrupt = useCallback(() => onSendInput("\x03"), [onSendInput]);
  const toggleReply = useCallback(() => setReplyOpen((current) => !current), []);

  const submitReply = useCallback(() => {
    if (disabled) return;
    onSendInput(`${replyText}\r`);
    setReplyText("");
    inputRef.current?.reset();
  }, [disabled, onSendInput, replyText]);

  const handleSendButton = useCallback(() => {
    if (disabled || replyText.length === 0) return;
    submitReply();
  }, [disabled, replyText.length, submitReply]);

  const replyToggleAccessibilityState = useMemo(() => ({ expanded: replyOpen }), [replyOpen]);

  return (
    <View style={styles.quickInputContainer} testID="user-shell-quick-input">
      <View style={styles.quickKeyRow}>
        <PressHighlight
          onPress={sendYes}
          disabled={disabled}
          accessibilityRole="button"
          accessibilityLabel={t("agentShell.quickYesAccessibility")}
          style={[styles.quickChip, disabled && styles.quickChipDisabled]}
          testID="user-shell-quick-yes"
        >
          <Text style={styles.quickChipText}>y ↵</Text>
        </PressHighlight>

        <PressHighlight
          onPress={sendNo}
          disabled={disabled}
          accessibilityRole="button"
          accessibilityLabel={t("agentShell.quickNoAccessibility")}
          style={[styles.quickChip, disabled && styles.quickChipDisabled]}
          testID="user-shell-quick-no"
        >
          <Text style={styles.quickChipText}>n ↵</Text>
        </PressHighlight>

        <PressHighlight
          onPress={sendEnter}
          disabled={disabled}
          accessibilityRole="button"
          accessibilityLabel={t("agentShell.quickEnterAccessibility")}
          style={[styles.quickChip, disabled && styles.quickChipDisabled]}
          testID="user-shell-quick-enter"
        >
          <Text style={styles.quickChipText}>↵</Text>
        </PressHighlight>

        <PressHighlight
          onPress={sendInterrupt}
          disabled={disabled}
          accessibilityRole="button"
          accessibilityLabel={t("agentShell.quickInterruptAccessibility")}
          style={[styles.quickChip, styles.quickChipDanger, disabled && styles.quickChipDisabled]}
          testID="user-shell-quick-ctrl-c"
        >
          <Text style={styles.quickChipDangerText}>Ctrl+C</Text>
        </PressHighlight>

        <PressHighlight
          onPress={toggleReply}
          disabled={disabled}
          accessibilityRole="button"
          accessibilityState={replyToggleAccessibilityState}
          style={[
            styles.quickChip,
            styles.quickReplyToggle,
            replyOpen && styles.quickChipActive,
            disabled && styles.quickChipDisabled,
          ]}
          testID="user-shell-quick-reply-toggle"
        >
          <ThemedKeyboard size={13} uniProps={replyOpen ? foregroundColor : mutedColor} />
          <Text style={[styles.quickChipText, replyOpen && styles.quickChipTextActive]}>
            {t("agentShell.quickReply")}
          </Text>
        </PressHighlight>
      </View>

      {replyOpen ? (
        <View style={styles.quickReplyRow} testID="user-shell-quick-reply-row">
          <FormTextInput
            ref={inputRef}
            size="sm"
            monospace
            autoFocus
            autoCapitalize="none"
            autoCorrect={false}
            spellCheck={false}
            returnKeyType="send"
            placeholder={t("agentShell.quickReplyPlaceholder")}
            onChangeText={setReplyText}
            onSubmitEditing={submitReply}
            editable={!disabled}
            frameStyle={styles.quickReplyField}
            testID="user-shell-quick-reply-input"
          />
          <Button
            size="sm"
            variant="default"
            leftIcon={sendIcon}
            onPress={handleSendButton}
            disabled={disabled || replyText.length === 0}
            testID="user-shell-quick-reply-send"
          >
            {t("agentShell.quickSend")}
          </Button>
        </View>
      ) : null}
    </View>
  );
}

export interface UserShellFullscreenModalProps {
  visible: boolean;
  serverId: string | null;
  terminalId?: string;
  effectiveCwd: string;
  command: string;
  status: UserShellCommandCardProps["status"];
  exitCode?: number | null;
  output?: string;
  errorText: string | null;
  isRunning: boolean;
  readOnly: boolean;
  finishing: boolean;
  hasClient: boolean;
  completeLabel?: string;
  onClose: () => void;
  onMarkComplete: () => void;
  onOpenWorkspaceFile: (request: WorkspaceFileOpenRequest) => void;
}

export function UserShellFullscreenModal({
  visible,
  serverId,
  terminalId,
  effectiveCwd,
  command,
  status,
  exitCode,
  output,
  errorText,
  isRunning,
  readOnly,
  finishing,
  hasClient,
  completeLabel,
  onClose,
  onMarkComplete,
  onOpenWorkspaceFile,
}: UserShellFullscreenModalProps) {
  const { t } = useTranslation();
  const canRenderLiveTerminal = Boolean(isRunning && terminalId && serverId && effectiveCwd);
  const handleOpenPath = useCallback<EmbeddedTerminalPaneProps["onOpenPath"]>(
    (target, disposition) => {
      onOpenWorkspaceFile({
        location: { path: target.path, lineStart: target.lineStart, lineEnd: target.lineEnd },
        disposition,
      });
    },
    [onOpenWorkspaceFile],
  );

  return (
    <Modal
      visible={visible}
      animationType="slide"
      presentationStyle="fullScreen"
      onRequestClose={onClose}
      testID="user-shell-fullscreen-modal"
    >
      <SafeAreaView
        edges={canRenderLiveTerminal ? MODAL_LIVE_SAFE_AREA_EDGES : MODAL_STATIC_SAFE_AREA_EDGES}
        style={styles.modalSafeArea}
      >
        <View style={styles.modalHeader}>
          <View style={styles.modalTitleRow}>
            <View style={styles.modalCommandInfo}>
              <ThemedTerminal size={14} uniProps={accentColor} />
              <Text style={styles.modalCommandText} numberOfLines={1}>
                $ {command}
              </Text>
            </View>
            <UserShellStatusBadge status={status} exitCode={exitCode} />
          </View>
          <View style={styles.modalHeaderActions}>
            <Button size="sm" variant="secondary" onPress={onClose} testID="user-shell-modal-close">
              {t("common.actions.close")}
            </Button>
            {isRunning && !readOnly ? (
              <Button
                size="sm"
                variant="default"
                onPress={onMarkComplete}
                disabled={finishing || !hasClient}
                loading={finishing}
                testID="user-shell-modal-mark-complete"
              >
                {completeLabel ?? t("agentShell.markComplete")}
              </Button>
            ) : null}
          </View>
        </View>

        {canRenderLiveTerminal && serverId && terminalId ? (
          <View style={styles.modalTerminalContainer} testID="user-shell-fullscreen-terminal">
            <EmbeddedTerminalPane
              serverId={serverId}
              cwd={effectiveCwd}
              terminalId={terminalId}
              presentation="pane"
              isWorkspaceFocused
              isPaneFocused
              onOpenFileExplorer={noopFileOpen}
              onOpenPath={handleOpenPath}
            />
          </View>
        ) : (
          <ScrollView
            style={styles.modalStaticScroll}
            contentContainerStyle={styles.modalStaticContent}
          >
            {output && output.length > 0 ? (
              <Text style={styles.outputText} selectable>
                {output}
              </Text>
            ) : (
              <Text style={styles.emptyOutput}>{t("agentShell.noOutput")}</Text>
            )}
            {errorText ? (
              <Text style={styles.errorText} selectable>
                {errorText}
              </Text>
            ) : null}
          </ScrollView>
        )}
      </SafeAreaView>
    </Modal>
  );
}

interface UserShellCardBodyProps {
  serverId: string | null;
  terminalId?: string;
  effectiveCwd: string;
  isRunning: boolean;
  fullscreenOpen: boolean;
  output?: string;
  errorText: string | null;
  readOnly: boolean;
  finishing: boolean;
  hasClient: boolean;
  isWorkspaceFocused: boolean;
  isPaneFocused: boolean;
  hasPaneContext: boolean;
  onOpenWorkspaceFile: (request: WorkspaceFileOpenRequest) => void;
  onOpenFullscreen: () => void;
  onSendQuickInput: (data: string) => void;
  onOpenInTerminalTab: () => void;
  onMarkComplete: () => void;
}

function UserShellCardOutput({
  serverId,
  terminalId,
  effectiveCwd,
  isRunning,
  fullscreenOpen,
  output,
  isWorkspaceFocused,
  isPaneFocused,
  onOpenWorkspaceFile,
  onOpenFullscreen,
}: Pick<
  UserShellCardBodyProps,
  | "serverId"
  | "terminalId"
  | "effectiveCwd"
  | "isRunning"
  | "fullscreenOpen"
  | "output"
  | "isWorkspaceFocused"
  | "isPaneFocused"
  | "onOpenWorkspaceFile"
  | "onOpenFullscreen"
>) {
  const { t } = useTranslation();
  const canRenderLiveTerminal = Boolean(isRunning && terminalId && serverId && effectiveCwd);
  const handleOpenPath = useCallback<EmbeddedTerminalPaneProps["onOpenPath"]>(
    (target, disposition) => {
      onOpenWorkspaceFile({
        location: { path: target.path, lineStart: target.lineStart, lineEnd: target.lineEnd },
        disposition,
      });
    },
    [onOpenWorkspaceFile],
  );

  if (canRenderLiveTerminal && serverId && terminalId) {
    if (fullscreenOpen) {
      return (
        <View style={styles.fullscreenPlaceholder} testID="user-shell-fullscreen-placeholder">
          <Text style={styles.fullscreenPlaceholderText}>
            {t("agentShell.expandedPlaceholder")}
          </Text>
          <Button size="sm" variant="secondary" leftIcon={maximizeIcon} onPress={onOpenFullscreen}>
            {t("agentShell.returnToFullscreen")}
          </Button>
        </View>
      );
    }

    return (
      <View style={styles.liveTerminalBox} testID="user-shell-live-terminal">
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

  if (output && output.length > 0) {
    return (
      <ScrollView style={styles.outputScroll} nestedScrollEnabled testID="user-shell-static-output">
        <Text style={styles.outputText} selectable>
          {output}
        </Text>
      </ScrollView>
    );
  }

  if (!isRunning) {
    return <Text style={styles.emptyOutput}>{t("agentShell.noOutput")}</Text>;
  }

  return null;
}

function UserShellCardBody({
  serverId,
  terminalId,
  effectiveCwd,
  isRunning,
  fullscreenOpen,
  output,
  errorText,
  readOnly,
  finishing,
  hasClient,
  isWorkspaceFocused,
  isPaneFocused,
  hasPaneContext,
  onOpenWorkspaceFile,
  onOpenFullscreen,
  onSendQuickInput,
  onOpenInTerminalTab,
  onMarkComplete,
}: UserShellCardBodyProps) {
  const { t } = useTranslation();
  const canRenderLiveTerminal = Boolean(isRunning && terminalId && serverId && effectiveCwd);

  return (
    <View style={styles.body}>
      <UserShellCardOutput
        serverId={serverId}
        terminalId={terminalId}
        effectiveCwd={effectiveCwd}
        isRunning={isRunning}
        fullscreenOpen={fullscreenOpen}
        output={output}
        isWorkspaceFocused={isWorkspaceFocused}
        isPaneFocused={isPaneFocused}
        onOpenWorkspaceFile={onOpenWorkspaceFile}
        onOpenFullscreen={onOpenFullscreen}
      />

      {canRenderLiveTerminal && !readOnly && !fullscreenOpen ? (
        <UserShellQuickInputBar disabled={!hasClient} onSendInput={onSendQuickInput} />
      ) : null}

      {errorText ? (
        <Text style={styles.errorText} selectable>
          {errorText}
        </Text>
      ) : null}

      {isRunning && !readOnly ? (
        <View style={styles.footerActions}>
          {canRenderLiveTerminal ? (
            <Button
              size="sm"
              variant="secondary"
              leftIcon={maximizeIcon}
              onPress={onOpenFullscreen}
              testID="user-shell-expand-fullscreen"
            >
              {t("agentShell.expandTerminal")}
            </Button>
          ) : null}
          {terminalId && hasPaneContext ? (
            <Button
              size="sm"
              variant="secondary"
              leftIcon={externalLinkIcon}
              onPress={onOpenInTerminalTab}
              testID="user-shell-open-terminal"
            >
              {t("agentShell.openTerminal")}
            </Button>
          ) : null}
          <Button
            size="sm"
            variant="default"
            onPress={onMarkComplete}
            disabled={finishing || !hasClient}
            loading={finishing}
            testID="user-shell-mark-complete"
          >
            {t("agentShell.markComplete")}
          </Button>
        </View>
      ) : null}
    </View>
  );
}

export function UserShellCommandCard({
  serverId,
  agentId,
  callId,
  command,
  cwd,
  output,
  exitCode,
  terminalId,
  status,
  error,
  readOnly = false,
  disableOuterSpacing = false,
}: UserShellCommandCardProps) {
  const { t } = useTranslation();
  const isRunning = status === "running";
  const [expanded, setExpanded] = useState(isRunning || status === "failed");
  const [fullscreenOpen, setFullscreenOpen] = useState(false);
  const [finishing, setFinishing] = useState(false);
  const [finishError, setFinishError] = useState<string | null>(null);
  const hold = useDisclosureHold();

  const paneContext = usePaneContextOptional();
  const paneFocus = usePaneFocusOptional();
  const client = useSessionStore((state) =>
    serverId ? (state.sessions[serverId]?.client ?? null) : null,
  );
  const agentCwd = useSessionStore((state) =>
    serverId ? state.sessions[serverId]?.agents.get(agentId)?.cwd : undefined,
  );
  const effectiveCwd = cwd ?? agentCwd ?? "";
  const canRenderLiveTerminal = Boolean(isRunning && terminalId && serverId && effectiveCwd);

  const toggleExpanded = useCallback(() => hold(() => setExpanded((current) => !current)), [hold]);
  const handleOpenFullscreen = useCallback(() => setFullscreenOpen(true), []);
  const handleCloseFullscreen = useCallback(() => setFullscreenOpen(false), []);

  const handleSendQuickInput = useCallback(
    (data: string) => {
      if (!client || !terminalId || readOnly) return;
      client.sendTerminalInput(terminalId, {
        type: "input",
        data,
      });
    },
    [client, readOnly, terminalId],
  );

  const handleMarkComplete = useCallback(() => {
    if (!client || finishing || readOnly) return;
    setFinishing(true);
    setFinishError(null);
    void client
      .finishAgentShellCommand({ agentId, callId })
      .then((res) => {
        if (!res.success) {
          setFinishError(res.error ?? t("composer.errors.failedToSend"));
        }
        return undefined;
      })
      .catch((err) => {
        setFinishError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        setFinishing(false);
      });
  }, [agentId, callId, client, finishing, readOnly, t]);

  const handleOpenInTerminalTab = useCallback(() => {
    if (!terminalId || !paneContext) return;
    paneContext.commands.openTab({ kind: "terminal", terminalId });
  }, [paneContext, terminalId]);

  const handleOpenWorkspaceFile = useMemo(
    () => paneContext?.commands.openFileInWorkspace ?? noopFileOpen,
    [paneContext],
  );

  const errorText = useMemo(() => {
    if (finishError) return finishError;
    if (typeof error === "string" && error.trim().length > 0) return error;
    return null;
  }, [error, finishError]);

  const containerStyle = useMemo(
    () => [styles.container, disableOuterSpacing && styles.containerCompact],
    [disableOuterSpacing],
  );
  const chevronStyle = useMemo(
    () => [styles.chevron, expanded && styles.chevronExpanded],
    [expanded],
  );
  const accessibilityState = useMemo(() => ({ expanded }), [expanded]);
  const webExpandedProps = useMemo(
    () => (isWeb ? ({ "aria-expanded": expanded } as const) : null),
    [expanded],
  );

  return (
    <View style={containerStyle} testID={`user-shell-command-card-${callId}`}>
      <View style={styles.headerRow}>
        <PressHighlight
          onPress={toggleExpanded}
          accessibilityRole="button"
          accessibilityState={accessibilityState}
          {...webExpandedProps}
          style={styles.headerToggle}
          testID="user-shell-card-header"
        >
          <View style={styles.headerLeft}>
            <View style={chevronStyle}>
              <ThemedChevron size={15} uniProps={mutedColor} />
            </View>
            <ThemedTerminal size={14} uniProps={accentColor} />
            <Text style={styles.originLabel}>{t("agentShell.youPrefix")}</Text>
          </View>
          <UserShellStatusBadge status={status} exitCode={exitCode} />
        </PressHighlight>

        {canRenderLiveTerminal ? (
          <PressHighlight
            onPress={handleOpenFullscreen}
            accessibilityRole="button"
            accessibilityLabel={t("agentShell.expandTerminalAccessibility")}
            style={styles.headerExpandButton}
            testID="user-shell-header-expand"
          >
            <ThemedMaximize size={14} uniProps={mutedColor} />
          </PressHighlight>
        ) : null}
      </View>

      <View style={styles.commandBox}>
        <Text style={styles.commandText} selectable>
          $ {command}
        </Text>
      </View>

      {expanded ? (
        <UserShellCardBody
          serverId={serverId}
          terminalId={terminalId}
          effectiveCwd={effectiveCwd}
          isRunning={isRunning}
          fullscreenOpen={fullscreenOpen}
          output={output}
          errorText={errorText}
          readOnly={readOnly}
          finishing={finishing}
          hasClient={Boolean(client)}
          isWorkspaceFocused={paneFocus?.isWorkspaceFocused ?? true}
          isPaneFocused={paneFocus?.isPaneFocused ?? true}
          hasPaneContext={Boolean(paneContext)}
          onOpenWorkspaceFile={handleOpenWorkspaceFile}
          onOpenFullscreen={handleOpenFullscreen}
          onSendQuickInput={handleSendQuickInput}
          onOpenInTerminalTab={handleOpenInTerminalTab}
          onMarkComplete={handleMarkComplete}
        />
      ) : null}

      {fullscreenOpen ? (
        <UserShellFullscreenModal
          visible={fullscreenOpen}
          serverId={serverId}
          terminalId={terminalId}
          effectiveCwd={effectiveCwd}
          command={command}
          status={status}
          exitCode={exitCode}
          output={output}
          errorText={errorText}
          isRunning={isRunning}
          readOnly={readOnly}
          finishing={finishing}
          hasClient={Boolean(client)}
          onClose={handleCloseFullscreen}
          onMarkComplete={handleMarkComplete}
          onOpenWorkspaceFile={handleOpenWorkspaceFile}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  container: {
    marginVertical: theme.spacing[2],
    padding: theme.spacing[3],
    borderRadius: theme.borderRadius.lg,
    borderWidth: 1,
    borderColor: theme.colors.palette.blue[500],
    backgroundColor: theme.colors.surface1,
    gap: theme.spacing[2],
  },
  containerCompact: {
    marginVertical: 0,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
  },
  headerToggle: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    borderRadius: theme.borderRadius.sm,
    gap: theme.spacing[2],
  },
  headerLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    flexShrink: 1,
  },
  headerExpandButton: {
    width: 26,
    height: 26,
    borderRadius: theme.borderRadius.sm,
    alignItems: "center",
    justifyContent: "center",
  },
  chevron: {},
  chevronExpanded: {
    transform: [{ rotate: "90deg" }],
  },
  originLabel: {
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.palette.blue[500],
  },
  statusBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: theme.spacing[2],
    paddingVertical: 2,
    borderRadius: theme.borderRadius.sm,
    backgroundColor: theme.colors.surface2,
  },
  statusTextRunning: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  statusTextSuccess: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.statusSuccess,
  },
  statusTextError: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.statusDanger,
  },
  commandBox: {
    paddingHorizontal: theme.spacing[2],
    paddingVertical: theme.spacing[1],
    borderRadius: theme.borderRadius.sm,
    backgroundColor: theme.colors.surface2,
  },
  commandText: {
    fontFamily: theme.fontFamily.mono,
    fontSize: theme.fontSize.sm,
    color: theme.colors.foreground,
  },
  body: {
    gap: theme.spacing[2],
  },
  liveTerminalBox: {
    height: 240,
    borderRadius: theme.borderRadius.md,
    overflow: "hidden",
    borderWidth: 1,
    borderColor: theme.colors.border,
  },
  fullscreenPlaceholder: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[3],
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface0,
  },
  fullscreenPlaceholderText: {
    flex: 1,
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  quickInputContainer: {
    gap: theme.spacing[2],
  },
  quickKeyRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: theme.spacing[1],
  },
  quickChip: {
    minHeight: 30,
    paddingHorizontal: theme.spacing[2],
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface0,
    alignItems: "center",
    justifyContent: "center",
    flexDirection: "row",
    gap: 4,
  },
  quickChipActive: {
    borderColor: theme.colors.primary,
    backgroundColor: theme.colors.surface2,
  },
  quickChipDanger: {
    borderColor: theme.colors.border,
  },
  quickChipDisabled: {
    opacity: 0.5,
  },
  quickReplyToggle: {
    marginLeft: "auto",
  },
  quickChipText: {
    fontFamily: theme.fontFamily.mono,
    fontSize: theme.fontSize.code,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.foregroundMuted,
  },
  quickChipTextActive: {
    color: theme.colors.foreground,
  },
  quickChipDangerText: {
    fontFamily: theme.fontFamily.mono,
    fontSize: theme.fontSize.code,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.statusDanger,
  },
  quickReplyRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  quickReplyField: {
    flex: 1,
    minWidth: 0,
  },
  outputScroll: {
    maxHeight: 280,
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.surface0,
    borderWidth: 1,
    borderColor: theme.colors.border,
    padding: theme.spacing[2],
  },
  outputText: {
    fontFamily: theme.fontFamily.mono,
    fontSize: theme.fontSize.code,
    lineHeight: 18,
    color: theme.colors.foreground,
  },
  emptyOutput: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  errorText: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.statusDanger,
  },
  footerActions: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: theme.spacing[2],
    flexWrap: "wrap",
  },
  modalSafeArea: {
    flex: 1,
    backgroundColor: theme.colors.background,
  },
  modalHeader: {
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[2],
    borderBottomWidth: 1,
    borderBottomColor: theme.colors.border,
    backgroundColor: theme.colors.surface1,
    gap: theme.spacing[2],
  },
  modalTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
  },
  modalCommandInfo: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  modalCommandText: {
    flex: 1,
    fontFamily: theme.fontFamily.mono,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.foreground,
  },
  modalHeaderActions: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: theme.spacing[2],
  },
  modalTerminalContainer: {
    flex: 1,
    minHeight: 0,
  },
  modalStaticScroll: {
    flex: 1,
  },
  modalStaticContent: {
    padding: theme.spacing[3],
    gap: theme.spacing[2],
  },
}));
