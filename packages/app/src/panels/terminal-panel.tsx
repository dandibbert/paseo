import { useRetainedPanelActive } from "@/components/retained-panel";
import { useCallback, useLayoutEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useHostQuery } from "@/data/host-query";
import { useTranslation } from "react-i18next";
import Hand from "lucide-react-native/icons/hand";
import Terminal from "lucide-react-native/icons/terminal";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import invariant from "tiny-invariant";
import type { ListTerminalsResponse, TerminalControlPrompt } from "@getpaseo/protocol/messages";
import { deriveTerminalActivityStatusBucket } from "@getpaseo/protocol/terminal-activity";
import { Button } from "@/components/ui/button";
import { openUrlInWorkspaceBrowser } from "@/desktop/browser/open-url-in-workspace";
import { usePaneContext, usePaneFocus, usePaneTarget } from "@/panels/pane-context";
import { createLazyPanel } from "@/panels/lazy-panel";
import { PanelLoading } from "@/panels/panel-loading";
import { definePanel, type PanelDescriptor } from "@/panels/panel-registry";
import { terminalTabLabel } from "@/panels/tab-labels";
import { queryClient } from "@/data/query-client";
import { buildTerminalsQueryKey } from "@/screens/workspace/terminals/state";
import { showExplorerSidebar } from "@/workspace-tabs/explorer-sidebar";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useSessionStore } from "@/stores/session-store";
import { useWorkspaceDirectory, useWorkspaceFields } from "@/stores/session-store-hooks";
import type { Theme } from "@/styles/theme";
import { openWorkspaceExplorerDirectory } from "@/file-explorer/workspace-tree";
import { useOpenOutsideWorkspaceFolder } from "@/workspace/open-in-file-manager/outside-folder";
import { useOptionalWorkspaceScreenModel, useWorkspaceScreenModel } from "@/workspace/context";
import type { TerminalLocalFileLinkTarget } from "@/components/terminal-emulator-contract";
import type { OpenFileDisposition } from "@/workspace/file-open";
import { createInlinePathOpener } from "@/assistant-file-links";

// The pane pulls in xterm, so it loads the first time a terminal tab renders instead of
// shipping in the entry bundle.
const TerminalPane = createLazyPanel(
  async () => (await import("@/components/terminal-pane")).TerminalPane,
  <PanelLoading testID="terminal-panel-loading" />,
);

type ListTerminalsPayload = ListTerminalsResponse["payload"];

const EMPTY_CONTROL_PROMPTS: TerminalControlPrompt[] = [];
const ThemedHand = withUnistyles(Hand);
const amberIcon = (theme: Theme) => ({ color: theme.colors.palette.amber[500] });

const NOOP_SUBSCRIBE = () => () => {};

function useTerminalPanelDescriptor(
  target: { kind: "terminal"; terminalId: string },
  context: { serverId: string; workspaceId: string },
): PanelDescriptor {
  const { t } = useTranslation();
  const pendingControlPrompt = useSessionStore(
    (state) =>
      (
        state.sessions[context.serverId]?.pendingTerminalControlPrompts ?? EMPTY_CONTROL_PROMPTS
      ).find((prompt) => prompt.terminalId === target.terminalId) ?? null,
  );
  const model = useOptionalWorkspaceScreenModel();
  const pendingCreation = useSyncExternalStore(
    model ? model.pendingCreations.subscribe : NOOP_SUBSCRIBE,
    () => (model ? model.pendingCreations.get(target.terminalId) : null),
  );
  const workspaceDirectory = useWorkspaceDirectory(context.serverId, context.workspaceId);
  const terminalsQuery = useHostQuery(
    {
      serverId: context.serverId,
      queryKey: buildTerminalsQueryKey(
        context.serverId,
        workspaceDirectory,
        context.workspaceId || null,
      ),
      enabled: Boolean(workspaceDirectory),
      dataShape: "value",
      staleTimeMs: 5_000,
      refetchOnMount: false,
      read: async (hostClient): Promise<ListTerminalsPayload> => {
        if (!workspaceDirectory) {
          throw new Error("Workspace directory not found");
        }
        return hostClient.listTerminals(workspaceDirectory, undefined, {
          workspaceId: context.workspaceId || undefined,
        });
      },
    },
    queryClient,
  );
  const terminal =
    terminalsQuery.data?.terminals.find((entry) => entry.id === target.terminalId) ?? null;
  const fallbackLabel = t("workspace.tabs.fallback.terminal");
  const label = pendingCreation
    ? (pendingCreation.label ?? fallbackLabel)
    : terminalTabLabel(terminal, fallbackLabel);

  return {
    label,
    subtitle: pendingControlPrompt ? t("terminalControl.tabBadgeLabel") : fallbackLabel,
    tooltip: label,
    titleState: pendingCreation || !terminalsQuery.isPending ? "ready" : "loading",
    icon: Terminal,
    statusBucket: pendingControlPrompt
      ? "needs_input"
      : deriveTerminalActivityStatusBucket(terminal?.activity),
  };
}

function TerminalPanel() {
  const { t } = useTranslation();
  const { workspace, commands } = usePaneContext();
  const { openFileInWorkspace } = commands;
  const { pendingCreations } = useWorkspaceScreenModel();
  const target = usePaneTarget();
  invariant(target.kind === "terminal", "TerminalPanel requires terminal target");
  const { serverId, workspaceId } = workspace;
  const { isWorkspaceFocused, isPaneFocused } = usePaneFocus();
  const pendingControlPrompt = useSessionStore(
    (state) =>
      (state.sessions[serverId]?.pendingTerminalControlPrompts ?? EMPTY_CONTROL_PROMPTS).find(
        (prompt) => prompt.terminalId === (target.kind === "terminal" ? target.terminalId : ""),
      ) ?? null,
  );
  const [submittingControl, setSubmittingControl] = useState(false);
  const active = useRetainedPanelActive() && isWorkspaceFocused;
  const pendingCreation = useSyncExternalStore(pendingCreations.subscribe, () =>
    pendingCreations.get(target.terminalId),
  );
  const handleRetryPendingCreation = useCallback(() => {
    pendingCreations.retry(target.terminalId);
  }, [pendingCreations, target.terminalId]);
  const workspaceFields = useWorkspaceFields(serverId, workspaceId, (w) => ({
    workspaceDirectory: w.workspaceDirectory,
  }));
  const workspaceDirectory = workspaceFields?.workspaceDirectory || null;
  const isCompact = useIsCompactFormFactor();
  const client = useSessionStore((state) => state.sessions[serverId]?.client ?? null);
  const openOutsideDirectory = useOpenOutsideWorkspaceFolder(serverId);
  const openDirectory = useCallback(
    (directoryPath: string) =>
      openWorkspaceExplorerDirectory({
        workspace,
        workspaceRoot: workspaceDirectory,
        directoryPath,
        isCompact,
        onOutsideDirectory: openOutsideDirectory,
      }),
    [workspace, workspaceDirectory, isCompact, openOutsideDirectory],
  );
  const pathOpener = useMemo(
    () =>
      createInlinePathOpener({
        preserveResolvedFilePath: true,
        pendingOpens: "all",
        workspaceRoot: workspaceDirectory ?? "",
        client,
        openFile: (location, disposition) => openFileInWorkspace({ location, disposition }),
        openDirectory,
        openOutsideDirectory,
      }),
    [client, openDirectory, openFileInWorkspace, openOutsideDirectory, workspaceDirectory],
  );
  useLayoutEffect(() => {
    return () => pathOpener.cancel();
  }, [pathOpener, active]);
  const handleOpenPath = useCallback(
    (linkTarget: TerminalLocalFileLinkTarget, disposition: OpenFileDisposition) => {
      if (active) void pathOpener.open(linkTarget, disposition);
    },
    [active, pathOpener],
  );
  const handleOpenFileExplorer = useCallback(() => {
    if (!workspaceDirectory) {
      return;
    }
    showExplorerSidebar({
      isCompact,
      workspaceKey: workspace.key,
    });
  }, [isCompact, workspace.key, workspaceDirectory]);

  const handleControlRespond = useCallback(
    (action: "return" | "decline") => {
      if (!client || !pendingControlPrompt || submittingControl) return;
      setSubmittingControl(true);
      void client
        .respondToTerminalControlPrompt({
          controlId: pendingControlPrompt.id,
          action,
          ...(action === "return" ? { shareScreen: true } : {}),
        })
        .finally(() => {
          setSubmittingControl(false);
        });
    },
    [client, pendingControlPrompt, submittingControl],
  );

  const handleDeclineControl = useCallback(() => {
    handleControlRespond("decline");
  }, [handleControlRespond]);

  const handleReturnControl = useCallback(() => {
    handleControlRespond("return");
  }, [handleControlRespond]);
  const handleOpenBrowserUrl = useCallback(
    (url: string) => openUrlInWorkspaceBrowser({ serverId, workspaceId, url }),
    [serverId, workspaceId],
  );

  return (
    <View style={styles.root}>
      {pendingControlPrompt ? (
        <View style={styles.controlBanner} testID="terminal-panel-control-banner">
          <View style={styles.controlBannerInfo}>
            <ThemedHand size={14} uniProps={amberIcon} />
            <Text style={styles.controlBannerText} numberOfLines={2}>
              {t("terminalControl.bannerPrompt", { reason: pendingControlPrompt.reason })}
            </Text>
          </View>
          <View style={styles.controlBannerActions}>
            <Button
              size="sm"
              variant="secondary"
              onPress={handleDeclineControl}
              disabled={submittingControl || !client}
              testID="terminal-panel-decline-control"
            >
              {t("terminalControl.decline")}
            </Button>
            <Button
              size="sm"
              variant="default"
              onPress={handleReturnControl}
              disabled={submittingControl || !client}
              loading={submittingControl}
              testID="terminal-panel-return-control"
            >
              {t("terminalControl.returnControl")}
            </Button>
          </View>
        </View>
      ) : null}
      <View style={styles.paneContainer}>
        <TerminalPane
          serverId={serverId}
          workspaceId={workspaceId}
          cwd={workspaceDirectory}
          terminalId={target.terminalId}
          pendingCreation={pendingCreation}
          onRetryPendingCreation={handleRetryPendingCreation}
          isWorkspaceFocused={isWorkspaceFocused}
          isPaneFocused={isPaneFocused}
          onOpenFileExplorer={handleOpenFileExplorer}
          onOpenPath={handleOpenPath}
          onOpenBrowserUrl={handleOpenBrowserUrl}
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  root: {
    flex: 1,
    minHeight: 0,
  },
  paneContainer: {
    flex: 1,
    minHeight: 0,
  },
  controlBanner: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[2],
    backgroundColor: theme.colors.surface1,
    borderBottomWidth: 1,
    borderBottomColor: theme.colors.palette.amber[500],
  },
  controlBannerInfo: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    flex: 1,
    minWidth: 180,
  },
  controlBannerText: {
    flexShrink: 1,
    fontSize: theme.fontSize.sm,
    color: theme.colors.foreground,
  },
  controlBannerActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
}));

export const terminalPanelRegistration = definePanel("terminal", {
  component: TerminalPanel,
  useDescriptor: useTerminalPanelDescriptor,
});
