import { useAssistantFileLinkActions } from "@/assistant-file-links";
import { MarkdownLinkMenu, useOpenLinkMenu } from "@/components/markdown/link-action-menu";
import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import React, { type ComponentType, type CSSProperties, useMemo } from "react";
import { Text } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { createAssistantImageOccurrenceKey } from "@/assistant-image/acquisition-cache";
import { MarkdownOccurrenceContext } from "@/components/markdown/occurrence-context";
import { useIsCompactFormFactor } from "@/constants/layout";
import { isWeb } from "@/constants/platform";
import { useHosts } from "@/runtime/host-runtime";
import type { Theme } from "@/styles/theme";
import type { PluginTimelineStreamItem } from "@/types/stream";
import { useInstalledPlugin } from "../registry";
import { PluginInstallationProvider } from "../installation-provider";
import { SurfaceErrorBoundary } from "../surface-error-boundary";
import { toPluginTheme } from "../theme";
import { resolvePluginPlatform } from "../platform";
import { usePluginHostNavigation } from "../host-navigation";
import { usePluginOpenScreen } from "../navigation";

const pluginThemeMapping = (theme: Theme) => ({ theme: toPluginTheme(theme) });

// React Native Web's word-wrap: break-word leaves long tokens in the flex minimum size.
// Inherit breaks that count toward that size, without adding another layout box.
const webTimelineTextStyle: CSSProperties = { display: "contents", wordBreak: "break-word" };

function TimelineItemUnavailable() {
  return <Text style={styles.unavailable}>Plugin timeline item unavailable.</Text>;
}

function parseRendererData(
  renderer:
    | { schema: { safeParse(value: unknown): { success: boolean; data?: unknown } } }
    | undefined,
  data: unknown,
) {
  if (!renderer) return null;
  try {
    const parsed = renderer.schema.safeParse(data);
    return parsed.success ? parsed : null;
  } catch (error) {
    console.warn("[Plugins] Timeline renderer schema failed", error);
    return null;
  }
}

/**
 * Native file links in a plugin-authored assistant row use the same file
 * resolver, workspace context and panel navigation as host Markdown. Only
 * assistant rows mount the link action hook; tool and reasoning rows do not.
 */
function PluginAssistantFileLinkBridge(
  props: PluginTimelineItemProps & {
    Component: ComponentType<PluginTimelineItemProps>;
  },
) {
  return (
    <MarkdownLinkMenu>
      <PluginAssistantFileLinkActions {...props} />
    </MarkdownLinkMenu>
  );
}

function PluginAssistantFileLinkActions({
  Component,
  ...itemProps
}: PluginTimelineItemProps & {
  Component: ComponentType<PluginTimelineItemProps>;
}) {
  const actions = useAssistantFileLinkActions();
  const openLinkMenu = useOpenLinkMenu();
  // The host action requires a placement; the public plugin API defaults
  // that optional argument to Paseo's preferred pane disposition.
  const fileLinks = useMemo<NonNullable<PluginTimelineItemProps["fileLinks"]>>(
    () => ({
      open: (source, disposition = "preferred") => actions.open(source, disposition),
      showMenu: (source, point) => openLinkMenu?.({ source, point: point ?? null }),
    }),
    [actions, openLinkMenu],
  );
  return <Component {...itemProps} fileLinks={fileLinks} />;
}

function PluginTimelineItemBody({
  agentId,
  workspaceId,
  item,
  serverId,
  theme,
}: {
  agentId: string;
  workspaceId?: string;
  item: PluginTimelineStreamItem;
  serverId: string;
  theme: PluginTheme;
}) {
  const plugin = useInstalledPlugin(serverId, item.pluginId);
  const renderer = plugin?.timelineRenderers.find(
    (candidate) => candidate.kind === item.itemKind && candidate.version === item.version,
  );
  const parsed = parseRendererData(renderer, item.data);
  const compact = useIsCompactFormFactor();
  const hosts = useHosts();
  const hostLabel = hosts.find((host) => host.serverId === serverId)?.label ?? serverId;
  const host = useMemo(() => ({ id: serverId, label: hostLabel }), [hostLabel, serverId]);
  const layout = useMemo(() => ({ compact, platform: resolvePluginPlatform() }), [compact]);
  const navigation = usePluginHostNavigation(serverId);
  const openScreen = usePluginOpenScreen(plugin);
  const itemTimestampMs = item.timestamp.getTime();
  const occurrenceContext = useMemo(
    () => ({
      occurrenceKey: createAssistantImageOccurrenceKey({ agentId, itemId: item.id }),
      itemTimestampMs,
    }),
    [agentId, item.id, itemTimestampMs],
  );

  if (!plugin || !renderer || !parsed) {
    return <TimelineItemUnavailable />;
  }

  const Component = renderer.Component as ComponentType<PluginTimelineItemProps>;
  const props: PluginTimelineItemProps = {
    agentId,
    workspaceId,
    openScreen,
    theme,
    host,
    layout,
    navigation,
    timestamp: item.timestamp,
    item: {
      type: "plugin",
      kind: item.itemKind,
      version: item.version,
      data: parsed.data,
    },
  };
  const content =
    item.source?.kind === "assistant_message" ? (
      <PluginAssistantFileLinkBridge Component={Component} {...props} />
    ) : (
      <Component {...props} />
    );
  return (
    <SurfaceErrorBoundary installation={plugin} resetKey={item.data} Surface={Component}>
      <PluginInstallationProvider plugin={plugin}>
        <MarkdownOccurrenceContext.Provider value={occurrenceContext}>
          {isWeb ? <div style={webTimelineTextStyle}>{content}</div> : content}
        </MarkdownOccurrenceContext.Provider>
      </PluginInstallationProvider>
    </SurfaceErrorBoundary>
  );
}

const ThemedPluginTimelineItemBody = withUnistyles(PluginTimelineItemBody);

export function PluginTimelineItemView(props: {
  agentId: string;
  workspaceId?: string;
  item: PluginTimelineStreamItem;
  serverId: string;
}) {
  return <ThemedPluginTimelineItemBody {...props} uniProps={pluginThemeMapping} />;
}

const styles = StyleSheet.create((theme) => ({
  unavailable: {
    color: theme.colors.foregroundMuted,
    paddingVertical: theme.spacing[2],
  },
}));
