import { router } from "expo-router";
import ChevronsUpDown from "lucide-react-native/icons/chevrons-up-down";
import UserRound from "lucide-react-native/icons/user-round";
import { useCallback, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { View, type StyleProp, type ViewStyle } from "react-native";
import { useGetCurrentRouteLocation } from "@/navigation/route-location";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { SidebarHeaderRow } from "@/components/sidebar/sidebar-header-row";
import { StatusRing } from "@/components/status-ring";
import { StatusWaitingRing } from "@/components/status-ring/waiting";
import { ToolbarButton } from "@/components/ui/pane-content-toolbar";
import { useToast } from "@/contexts/toast-api-context";
import type { HostBadgeModel } from "@/hosts/appearance";
import { HostBadge } from "@/hosts/host-badge";
import { useHostChooser } from "@/hosts/host-chooser";
import { useHostBadges } from "@/hosts/use-host-badges";
import { PluginSidebarItem } from "@/plugins/sidebar-items";
import { canCreateWorktreeForProjectKind } from "@/projects/host-projects";
import { selectHostFeature, useHostFeatureMap } from "@/runtime/host-features";
import { getHostRuntimeStore, useHosts } from "@/runtime/host-runtime";
import { builtinSidebarNavLabelKey, shownSidebarItems, useSidebarArrangement } from "@/sidebar-nav";
import { derivePersonalSpaceStatus } from "@/sidebar-nav/personal-status";
import { useCreateFlowStore } from "@/stores/create-flow-store";
import {
  navigateToWorkspace,
  useActiveWorkspaceSelection,
} from "@/stores/navigation-active-workspace-store";
import { resolvePersonalServerId, usePersonalSpaceStore } from "@/stores/personal-space-store";
import { useSessionStore } from "@/stores/session-store";
import { useWorkspaceFields } from "@/stores/session-store-hooks";
import { selectWorkspace } from "@/stores/session-store-hooks/selectors";
import type { Theme } from "@/styles/theme";
import { buildNewWorkspaceRoute } from "@/utils/host-routes";
import { aggregateSidebarStateBuckets, type SidebarStateBucket } from "@/utils/sidebar-agent-state";
import { STATUS_INDICATOR_FILLED_DOT_SIZE } from "@/utils/status-indicator-geometry";

const ThemedChevronsUpDown = withUnistyles(ChevronsUpDown);
const mutedIconMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

interface SidebarNavRowProps {
  onBeforeNavigate?: () => void;
}

interface SidebarNavRowsProps extends SidebarNavRowProps {
  /** Style for the group wrapper, which the sidebar owns. */
  style?: StyleProp<ViewStyle>;
}

/** The top-level plugin items the user keeps visible, in display order. */
export function useVisibleSidebarNavItems() {
  const { arrangement } = useSidebarArrangement("wide");
  return useMemo(() => shownSidebarItems(arrangement.header), [arrangement]);
}

/** True when at least one connected host exposes a personal space. */
export function useHasPersonalSpace(): boolean {
  const hosts = useHosts();
  const serverIds = useMemo(() => hosts.map((host) => host.serverId), [hosts]);
  const supportByServerId = useHostFeatureMap(serverIds, "personalSpace");
  return useMemo(
    () => serverIds.some((serverId) => supportByServerId.get(serverId) === true),
    [serverIds, supportByServerId],
  );
}

/**
 * Top-level sidebar navigation: Personal space (when a host supports it) and plugin items,
 * ordered and filtered by the user's `sidebarNavItems` preference. Renders nothing — not even the
 * group wrapper — when neither is visible.
 */
export function SidebarNavRows({ style, onBeforeNavigate }: SidebarNavRowsProps) {
  const visibleItems = useVisibleSidebarNavItems();
  const hasPersonalSpace = useHasPersonalSpace();
  const groupRef = useRef<View | null>(null);

  if (visibleItems.length === 0 && !hasPersonalSpace) return null;

  return (
    <View ref={groupRef} collapsable={false} style={style}>
      {hasPersonalSpace ? <SidebarPersonalRow onBeforeNavigate={onBeforeNavigate} /> : null}
      {visibleItems.map((item) => (
        <PluginSidebarItem
          key={item.key}
          group={item.group}
          section="header"
          fallbackAnchorRef={groupRef}
          onBeforeNavigate={onBeforeNavigate}
        />
      ))}
    </View>
  );
}

export function resolveOpenNewWorkspaceRoute(
  sessionState: ReturnType<typeof useSessionStore.getState>,
  serverId: string | null,
  workspaceId: string | null,
) {
  if (!serverId) {
    return buildNewWorkspaceRoute();
  }

  const activeWorkspace = selectWorkspace(sessionState, serverId, workspaceId);
  // The next workspace starts where the active one is: with no project when it has none.
  if (activeWorkspace?.projectId === null) {
    const noProject = selectHostFeature(sessionState, serverId, "projectlessWorkspaces");
    return buildNewWorkspaceRoute({ serverId, noProject });
  }
  if (!activeWorkspace?.projectId || !activeWorkspace.projectRootPath) {
    return buildNewWorkspaceRoute({ serverId });
  }
  const supportsWorkspaceMultiplicity = selectHostFeature(
    sessionState,
    serverId,
    "workspaceMultiplicity",
  );
  if (
    !supportsWorkspaceMultiplicity &&
    !canCreateWorktreeForProjectKind(activeWorkspace.projectKind)
  ) {
    return buildNewWorkspaceRoute({ serverId });
  }
  return buildNewWorkspaceRoute({
    serverId,
    sourceDirectory: activeWorkspace.projectRootPath,
    projectId: activeWorkspace.projectId,
  });
}

/**
 * Opens New workspace in the active workspace's project when its host can make another one, or
 * with no project when the active workspace has none.
 */
export function useOpenNewWorkspace(onBeforeNavigate?: () => void): () => void {
  const getRouteLocation = useGetCurrentRouteLocation();

  return useCallback(() => {
    onBeforeNavigate?.();
    const activeWorkspaceSelection = getRouteLocation().activeWorkspace;
    router.navigate(
      resolveOpenNewWorkspaceRoute(
        useSessionStore.getState(),
        activeWorkspaceSelection?.serverId ?? null,
        activeWorkspaceSelection?.workspaceId ?? null,
      ),
    );
  }, [getRouteLocation, onBeforeNavigate]);
}

/**
 * One row opens one host's personal space, so several connected hosts never stack rows. The
 * host is the one pinned on this device; with more than one host, its badge names it and the
 * switch beside it picks another, which then stays pinned.
 */
export function SidebarPersonalRow({ onBeforeNavigate }: SidebarNavRowProps) {
  const { t } = useTranslation();
  const toast = useToast();
  const hosts = useHosts();
  const chooseHost = useHostChooser();
  const serverIds = useMemo(() => hosts.map((host) => host.serverId), [hosts]);
  const supportByServerId = useHostFeatureMap(serverIds, "personalSpace");
  const supportedServerIds = useMemo(
    () => serverIds.filter((serverId) => supportByServerId.get(serverId) === true),
    [serverIds, supportByServerId],
  );
  const pinnedServerId = usePersonalSpaceStore((state) => state.pinnedServerId);
  const pinServer = usePersonalSpaceStore((state) => state.pinServer);
  const activeServerId = useActiveWorkspaceSelection()?.serverId ?? null;
  const serverId = resolvePersonalServerId({
    pinnedServerId,
    activeServerId,
    supportedServerIds,
  });
  const badges = useHostBadges({ enabled: supportedServerIds.length > 1, alwaysNamed: true });
  const label = t(builtinSidebarNavLabelKey("personal"));

  const openPersonalSpace = useCallback(
    async (target: string) => {
      const client = getHostRuntimeStore().getClient(target);
      if (!client) return;
      onBeforeNavigate?.();
      try {
        const result = await client.ensurePersonalSpace();
        if (result.workspace)
          navigateToWorkspace({ serverId: target, workspaceId: result.workspace.id });
        else toast.error(result.error ?? label);
      } catch (error) {
        toast.error(error instanceof Error ? error.message : String(error));
      }
    },
    [label, onBeforeNavigate, toast],
  );

  const handleSwitchHost = useCallback(() => {
    chooseHost({
      title: t("sidebar.personal.chooseHost"),
      filter: (host) => supportedServerIds.includes(host.serverId),
      onChooseHost: (target) => {
        pinServer(target);
        void openPersonalSpace(target);
      },
    });
  }, [chooseHost, openPersonalSpace, pinServer, supportedServerIds, t]);

  if (!serverId) return null;
  return (
    <SidebarPersonalHostRow
      serverId={serverId}
      label={label}
      badge={badges.get(serverId) ?? null}
      otherServerIds={supportedServerIds.filter((id) => id !== serverId)}
      onOpen={openPersonalSpace}
      onSwitchHost={supportedServerIds.length > 1 ? handleSwitchHost : null}
    />
  );
}

function SidebarPersonalHostRow({
  serverId,
  label,
  badge,
  otherServerIds,
  onOpen,
  onSwitchHost,
}: {
  serverId: string;
  label: string;
  badge: HostBadgeModel | null;
  otherServerIds: readonly string[];
  onOpen: (serverId: string) => Promise<void>;
  onSwitchHost: (() => void) | null;
}) {
  const { t } = useTranslation();
  const activeWorkspaceSelection = useActiveWorkspaceSelection();
  const activeServerId = activeWorkspaceSelection?.serverId ?? null;
  const isActive =
    useWorkspaceFields(
      activeServerId === serverId ? serverId : null,
      activeServerId === serverId ? (activeWorkspaceSelection?.workspaceId ?? null) : null,
      (workspace) => workspace.personal === true,
    ) ?? false;
  const statusBucket = usePersonalSpaceStatusBucket(serverId);
  // Work in another host's personal space would otherwise go unseen behind the pinned one.
  const otherStatusBucket = usePersonalSpacesStatusBucket(otherServerIds);
  const handlePress = useCallback(() => void onOpen(serverId), [onOpen, serverId]);

  const trailing = useMemo(
    () =>
      badge || onSwitchHost || statusBucket !== "done" ? (
        <View style={styles.personalTrailing}>
          <PersonalStatusIndicator bucket={statusBucket} />
          {badge ? <HostBadge badge={badge} /> : null}
          {onSwitchHost ? (
            <ToolbarButton
              compact
              label={t("sidebar.personal.chooseHost")}
              onPress={onSwitchHost}
              testID="sidebar-personal-switch-host"
            >
              <View style={styles.personalSwitch}>
                <ThemedChevronsUpDown size={14} uniProps={mutedIconMapping} />
                {otherStatusBucket !== "done" ? (
                  <View style={styles.personalSwitchStatus}>
                    <PersonalStatusIndicator bucket={otherStatusBucket} />
                  </View>
                ) : null}
              </View>
            </ToolbarButton>
          ) : null}
        </View>
      ) : undefined,
    [badge, onSwitchHost, otherStatusBucket, statusBucket, t],
  );

  return (
    <SidebarHeaderRow
      icon={UserRound}
      label={label}
      accessibilityLabel={badge ? `${label} · ${badge.label}` : label}
      onPress={handlePress}
      isActive={isActive}
      testID="sidebar-personal"
      variant="compact"
      trailing={trailing}
    />
  );
}

/**
 * Most urgent status across the host's personal project. Agents started in the personal folder
 * without naming the workspace used to get workspaces of their own in that project, and those are
 * hidden from the project list, so all of them count here.
 */
function usePersonalSpaceStatusBucket(serverId: string): SidebarStateBucket {
  const pendingCreateAttempts = useCreateFlowStore((state) => state.pendingByDraftId);
  return useSessionStore((state) =>
    derivePersonalSpaceStatus({
      serverId,
      session: state.sessions[serverId],
      pendingCreateAttempts,
    }),
  );
}

function usePersonalSpacesStatusBucket(serverIds: readonly string[]): SidebarStateBucket {
  const pendingCreateAttempts = useCreateFlowStore((state) => state.pendingByDraftId);
  return useSessionStore((state) =>
    aggregateSidebarStateBuckets(
      serverIds.map((serverId) =>
        derivePersonalSpaceStatus({
          serverId,
          session: state.sessions[serverId],
          pendingCreateAttempts,
        }),
      ),
    ),
  );
}

function PersonalStatusIndicator({ bucket }: { bucket: SidebarStateBucket }) {
  if (bucket === "running") {
    return (
      <View style={styles.personalStatus} testID="sidebar-personal-status-running">
        <StatusRing />
      </View>
    );
  }
  if (bucket === "waiting") {
    return (
      <View style={styles.personalStatus} testID="sidebar-personal-status-waiting">
        <StatusWaitingRing />
      </View>
    );
  }
  const dotStyle = PERSONAL_STATUS_DOT_STYLE[bucket];
  if (!dotStyle) return null;
  return (
    <View style={styles.personalStatus} testID={`sidebar-personal-status-${bucket}`}>
      <View style={[styles.personalStatusDot, styles[dotStyle]]} />
    </View>
  );
}

const PERSONAL_STATUS_DOT_STYLE: Record<
  SidebarStateBucket,
  "dotNeedsInput" | "dotFailed" | "dotAttention" | null
> = {
  needs_input: "dotNeedsInput",
  failed: "dotFailed",
  attention: "dotAttention",
  running: null,
  waiting: null,
  done: null,
};

const styles = StyleSheet.create((theme) => ({
  personalTrailing: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
  },
  personalStatus: {
    width: 14,
    height: 14,
    alignItems: "center",
    justifyContent: "center",
  },
  personalSwitch: {
    width: 18,
    height: 18,
    alignItems: "center",
    justifyContent: "center",
  },
  personalSwitchStatus: {
    position: "absolute",
    top: -4,
    right: -6,
    transform: [{ scale: 0.6 }],
  },
  personalStatusDot: {
    width: STATUS_INDICATOR_FILLED_DOT_SIZE,
    height: STATUS_INDICATOR_FILLED_DOT_SIZE,
    borderRadius: theme.borderRadius.full,
  },
  dotNeedsInput: { backgroundColor: theme.colors.statusDotWarning },
  dotFailed: { backgroundColor: theme.colors.statusDotDanger },
  dotAttention: { backgroundColor: theme.colors.statusDotSuccess },
}));
