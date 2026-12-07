import ChevronRight from "lucide-react-native/icons/chevron-right";
import { useCallback, useMemo, useState, type ReactNode } from "react";
import { Image, Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { ControlSizeProvider } from "@/components/ui/control-size";
import { foregroundIconColorMapping, mutedIconColorMapping } from "@/components/ui/icon-color";
import { PressHighlight } from "@/components/ui/press-highlight";
import { useSettingsRowLayout } from "@/components/settings/row-density";
import { ICON_SIZE } from "@/styles/theme";

const ThemedChevron = withUnistyles(ChevronRight);

/** A plugin's icon, or its initial on a neutral tile when it has none. */
export function PluginTile({
  name,
  icon,
  size = "md",
  dimmed = false,
}: {
  name: string;
  icon?: string;
  size?: "sm" | "md" | "lg";
  dimmed?: boolean;
}) {
  const tileStyle = useMemo(
    () => [
      styles.tile,
      size === "sm" && styles.tileSmall,
      size === "lg" && styles.tileLarge,
      dimmed && styles.dimmed,
    ],
    [dimmed, size],
  );
  const initialStyle = useMemo(
    () => [
      styles.initial,
      size === "sm" && styles.initialSmall,
      size === "lg" && styles.initialLarge,
    ],
    [size],
  );
  const source = useMemo(() => (icon ? { uri: icon } : null), [icon]);
  if (source) return <Image source={source} style={tileStyle} accessibilityIgnoresInvertColors />;
  return (
    <View style={tileStyle}>
      <Text style={initialStyle}>{name.slice(0, 1).toUpperCase()}</Text>
    </View>
  );
}

/** A listing author's GitHub picture, before their name in a meta line. */
export function AuthorAvatar({ url }: { url: string }) {
  const source = useMemo(() => ({ uri: url }), [url]);
  return <Image source={source} style={styles.avatar} accessibilityIgnoresInvertColors />;
}

/** A line of facts, led by the author's picture when the plugin is listed. */
export function PluginMeta({
  text,
  authorAvatar,
  testID,
}: {
  text: string;
  authorAvatar?: string;
  testID?: string;
}) {
  return (
    <View style={styles.metaRow} testID={testID}>
      {authorAvatar ? <AuthorAvatar url={authorAvatar} /> : null}
      <Text style={styles.metaText} numberOfLines={1}>
        {text}
      </Text>
    </View>
  );
}

export interface PluginRowProps {
  name: string;
  icon?: string;
  /** Dims the plugin icon tile, such as when the plugin is disabled. */
  dimmed?: boolean;
  /** Beside the name, such as a Failed badge. */
  badge?: ReactNode;
  description?: string;
  /** Who made it and which version, or how many installs. */
  meta?: string;
  /** The listing author's picture, before the meta line. */
  authorAvatar?: string;
  /** Replaces the meta line: what went wrong, in the row the user is looking at. */
  error?: string;
  /** The row's control: a switch, or the install or update button. The chevron follows it. */
  children?: ReactNode;
  onPress(): void;
  /** Called on hover-in and press-in so detail data can warm before navigation. */
  onPrepareOpen?: () => void;
  accessibilityLabel: string;
  testID?: string;
}

/**
 * One plugin in a card: icon, name, a line of description and a line of facts. Uses the same
 * sibling-underlay pattern as SettingsRowHeader so a Switch or Button in the trailing slot is
 * never nested inside the row's button.
 */
export function PluginRow({
  name,
  icon,
  dimmed = false,
  badge,
  description,
  meta,
  authorAvatar,
  error,
  children,
  onPress,
  onPrepareOpen,
  accessibilityLabel,
  testID,
}: PluginRowProps) {
  const layout = useSettingsRowLayout();
  const [hovered, setHovered] = useState(false);
  const handlePointerEnter = useCallback(() => setHovered(true), []);
  const handlePointerLeave = useCallback(() => setHovered(false), []);
  const rowStyle = useMemo(() => [styles.rowContainer, hovered && styles.hovered], [hovered]);
  return (
    <View
      style={rowStyle}
      onPointerEnter={handlePointerEnter}
      onPointerLeave={handlePointerLeave}
      testID={testID}
    >
      <PressHighlight
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel}
        onPress={onPress}
        onHoverIn={onPrepareOpen}
        onPressIn={onPrepareOpen}
        style={styles.rowMain}
        highlightStyle={styles.pressed}
      >
        <PluginTile name={name} icon={icon} dimmed={dimmed} />
        <View style={styles.text}>
          <View style={styles.titleRow}>
            <Text style={styles.title} numberOfLines={1}>
              {name}
            </Text>
            {badge}
          </View>
          {description ? (
            <Text style={styles.description} numberOfLines={1}>
              {description}
            </Text>
          ) : null}
          {error ? (
            <Text accessibilityRole="alert" style={styles.error} numberOfLines={2}>
              {error}
            </Text>
          ) : null}
          {meta && !error ? (
            <View style={styles.meta}>
              <PluginMeta text={meta} authorAvatar={authorAvatar} />
            </View>
          ) : null}
        </View>
      </PressHighlight>
      <View style={styles.trailing}>
        {children ? (
          <View style={styles.control}>
            <ControlSizeProvider size={layout.controlSize}>{children}</ControlSizeProvider>
          </View>
        ) : null}
        <View style={styles.chevron}>
          <ThemedChevron
            size={ICON_SIZE.sm}
            uniProps={hovered ? foregroundIconColorMapping : mutedIconColorMapping}
          />
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  rowContainer: {
    flexDirection: "row",
    alignItems: "center",
  },
  rowMain: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[3],
    paddingLeft: theme.spacing[4],
    paddingRight: theme.spacing[3],
    paddingVertical: theme.spacing[3.5],
  },
  trailing: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[3],
    paddingRight: theme.spacing[4],
    flexShrink: 0,
  },
  hovered: { backgroundColor: theme.colors.surface2 },
  pressed: { backgroundColor: theme.colors.surface3 },
  control: { flexShrink: 0 },
  tile: {
    width: theme.spacing[8],
    height: theme.spacing[8],
    borderRadius: theme.borderRadius.lg,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface2,
    alignItems: "center",
    justifyContent: "center",
    overflow: "hidden",
  },
  tileSmall: {
    width: theme.spacing[7],
    height: theme.spacing[7],
    borderRadius: theme.borderRadius.md,
  },
  tileLarge: {
    width: theme.spacing[12],
    height: theme.spacing[12],
    borderRadius: theme.borderRadius.xl,
  },
  dimmed: { opacity: theme.opacity[50] },
  initial: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.base },
  initialSmall: { fontSize: theme.fontSize.sm },
  initialLarge: { fontSize: theme.fontSize.xl },
  text: { flex: 1, minWidth: 0 },
  titleRow: { flexDirection: "row", alignItems: "center", gap: theme.spacing[2] },
  title: { flexShrink: 1, color: theme.colors.foreground, fontSize: theme.fontSize.base },
  description: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    marginTop: theme.spacing[0.5],
  },
  meta: { marginTop: theme.spacing[0.5] },
  metaRow: { flexDirection: "row", alignItems: "center", gap: theme.spacing[1.5] },
  metaText: {
    flexShrink: 1,
    color: theme.colors.foregroundExtraMuted,
    fontSize: theme.fontSize.sm,
  },
  avatar: {
    width: theme.iconSize.sm,
    height: theme.iconSize.sm,
    borderRadius: theme.borderRadius.full,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface2,
  },
  error: {
    color: theme.colors.statusDanger,
    fontSize: theme.fontSize.sm,
    marginTop: theme.spacing[0.5],
  },
  // Optical: the chevron's ink sits about 4px inside its box; this puts it on the card's trailing
  // rail, the same as SettingsRowHeader.
  chevron: { marginRight: -theme.spacing[1] },
}));
