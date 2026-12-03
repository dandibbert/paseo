import { usePaneContext } from "@/panels/pane-context";
import { useEffect, useMemo, useState } from "react";
import type { PluginFile, PluginTab } from "@getpaseo/plugin/client";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { useFileHandle, useFileHandleSnapshot } from "@/file-panels/file";
import { FilePanelLoading } from "@/file-panels/loading";
import { FilePanelPicker, FilePanelView, useFilePanelChoice, type FilePanel } from "@/file-panels";
import { resolveFilePreviewReadTarget } from "@/file-explorer/preview-target";
import { useAppActivelyVisible } from "@/hooks/use-app-visible";
import { usePublishPanelInstanceAttributes } from "@/panels/panel-instance-attributes";
import { useHostRuntimeConnectionStatus } from "@/runtime/host-runtime";
import { buildAbsoluteExplorerPath } from "@/utils/explorer-paths";
import { formatFileSize } from "@/utils/format-file-size";
import type { WorkspaceFileLocation } from "@/workspace/file-open";
import { UnpreviewableFileActions } from "./unpreviewable-file-actions";

/**
 * The file tab: stats the file, picks its panel and mounts it. The panel reads, saves and shows
 * its own loading; the tab only knows the file exists, its kind, and whether the panel has
 * unsaved changes.
 */
export function FilePane({
  serverId,
  workspaceId: workspaceIdProp,
  workspaceRoot,
  location,
  navigationRevision,
}: {
  serverId: string;
  workspaceId?: string | null;
  workspaceRoot: string;
  location: WorkspaceFileLocation;
  navigationRevision: number;
}) {
  const { workspaceId: paneWorkspaceId } = usePaneContext();
  const workspaceId = workspaceIdProp ?? paneWorkspaceId;
  const connectionStatus = useHostRuntimeConnectionStatus(serverId);
  const isHostUnavailable = connectionStatus === "offline" || connectionStatus === "error";
  const root = workspaceRoot.trim();
  const path = location.path.trim();
  const target = useMemo(() => {
    if (!path) return null;
    const resolved = resolveFilePreviewReadTarget({ path, workspaceRoot: root });
    return resolved ? { ...resolved, workspaceId } : null;
  }, [path, root, workspaceId]);
  const absolutePath = useMemo(
    () => buildAbsoluteExplorerPath({ workspaceRoot: root, entryPath: path }),
    [path, root],
  );
  // A hidden tab or a backgrounded app stops observing; observing again reports what changed.
  const isActive = useRetainedPanelActive();
  const isAppVisible = useAppActivelyVisible();
  const handle = useFileHandle({
    serverId,
    target,
    absolutePath,
    observing: isActive && isAppVisible,
  });
  const snapshot = useFileHandleSnapshot(handle);
  const targetKey = target ? `${target.cwd}:${target.path}` : null;
  const { panel, choice } = useFilePanelChoice({
    serverId,
    targetKey,
    path,
    fileKind: snapshot.status === "ready" ? snapshot.kind : null,
    presentable: isActive,
    lineNavigation: location.lineStart ? navigationRevision : null,
  });
  const [modified, setModified] = useState(false);
  usePublishPanelInstanceAttributes({ modified, suspendPendingSave: handle?.holdWrites });
  const panelLocation = useMemo(
    () => ({
      lineStart: location.lineStart,
      lineEnd: location.lineEnd,
      path,
    }),
    [location.lineEnd, location.lineStart, path],
  );

  return (
    <FilePaneContent
      serverId={serverId}
      workspaceId={workspaceId}
      root={root}
      path={path}
      target={target}
      targetKey={targetKey}
      absolutePath={absolutePath}
      isHostUnavailable={isHostUnavailable}
      handle={handle}
      snapshot={snapshot}
      panel={panel}
      choice={choice}
      panelLocation={panelLocation}
      navigationRevision={navigationRevision}
      onModifiedChange={setModified}
    />
  );
}

function FilePaneContent({
  serverId,
  workspaceId,
  root,
  path,
  target,
  targetKey,
  absolutePath,
  isHostUnavailable,
  handle,
  snapshot,
  panel,
  choice,
  panelLocation,
  navigationRevision,
  onModifiedChange,
}: {
  serverId: string;
  workspaceId: string | null | undefined;
  root: string;
  path: string;
  target: { cwd: string; path: string; workspaceId: string | null | undefined } | null;
  targetKey: string | null;
  absolutePath: string;
  isHostUnavailable: boolean;
  handle: ReturnType<typeof useFileHandle>;
  snapshot: ReturnType<typeof useFileHandleSnapshot>;
  panel: FilePanel | null;
  choice: ReturnType<typeof useFilePanelChoice>["choice"];
  panelLocation: { lineStart?: number; lineEnd?: number; path: string };
  navigationRevision: number;
  onModifiedChange: (modified: boolean) => void;
}) {
  const { t } = useTranslation();
  if (isHostUnavailable && snapshot.status !== "ready" && target) {
    return (
      <FilePaneStatus>
        <Text style={styles.errorText}>{t("workspace.terminal.hostDisconnected")}</Text>
      </FilePaneStatus>
    );
  }
  if (!handle || snapshot.status === "loading") {
    return (
      <View style={styles.container} testID="workspace-file-pane">
        <FilePanelLoading />
      </View>
    );
  }
  if (snapshot.status === "missing" || snapshot.status === "error") {
    return (
      <FilePaneStatus>
        <Text style={styles.errorText}>
          {snapshot.status === "error" ? snapshot.error : t("panels.file.notFound")}
        </Text>
        <Button variant="outline" onPress={handle.retry}>
          {t("common.actions.retry")}
        </Button>
      </FilePaneStatus>
    );
  }
  if (!panel) {
    return (
      <FilePaneStatus>
        <Text style={styles.mutedText}>{t("panels.file.binaryPreviewUnavailable")}</Text>
        <Text style={styles.mutedText}>{formatFileSize(snapshot.size)}</Text>
        <UnpreviewableFileActions
          serverId={serverId}
          workspaceId={workspaceId}
          workspaceRoot={target?.cwd ?? root}
          path={target?.path ?? path}
          absolutePath={absolutePath}
        />
      </FilePaneStatus>
    );
  }
  return (
    <View style={styles.container} testID="workspace-file-pane">
      <FilePanelPicker choice={choice} />
      <MountedFilePanel
        key={`${panel.id}:${targetKey}`}
        panel={panel}
        file={handle.file}
        params={panelLocation}
        revision={navigationRevision}
        onModifiedChange={onModifiedChange}
      />
    </View>
  );
}

function FilePaneStatus({ children }: { children: React.ReactNode }) {
  return (
    <View style={styles.container} testID="workspace-file-pane">
      <View style={styles.centerState}>{children}</View>
    </View>
  );
}

/** One panel mount. Its tab reports unsaved changes until the panel unmounts. */
function MountedFilePanel({
  panel,
  file,
  params,
  revision,
  onModifiedChange,
}: {
  panel: FilePanel;
  file: PluginFile;
  params: { path: string; lineStart?: number; lineEnd?: number };
  revision: number;
  onModifiedChange: (modified: boolean) => void;
}) {
  const { tabId, state, setCurrentTabState } = usePaneContext();
  const tab = useMemo<PluginTab>(
    () => ({
      id: tabId,
      setModified: onModifiedChange,
      state,
      setState: setCurrentTabState,
    }),
    [tabId, onModifiedChange, state, setCurrentTabState],
  );
  useEffect(() => () => onModifiedChange(false), [onModifiedChange]);
  return <FilePanelView panel={panel} file={file} tab={tab} params={params} revision={revision} />;
}

const styles = StyleSheet.create((theme) => ({
  container: {
    flex: 1,
    minHeight: 0,
    backgroundColor: theme.colors.surface0,
  },
  centerState: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: theme.spacing[3],
    padding: theme.spacing[4],
  },
  errorText: {
    color: theme.colors.destructive,
    fontSize: theme.fontSize.base,
    textAlign: "center",
  },
  mutedText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    textAlign: "center",
  },
}));
