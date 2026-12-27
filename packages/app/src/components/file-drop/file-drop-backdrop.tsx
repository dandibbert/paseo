import { View, Text, StyleSheet as RNStyleSheet } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";
import Terminal from "lucide-react-native/icons/terminal";
import Upload from "lucide-react-native/icons/upload";
import { useEffect, useMemo } from "react";
import { useTranslation } from "react-i18next";
import type { Theme } from "@/styles/theme";
import { useFileDropContext } from "./context";

const ThemedUpload = withUnistyles(Upload);
const ThemedTerminal = withUnistyles(Terminal);
const primaryIconColorMapping = (theme: Theme) => ({ color: theme.colors.primary });

function DropBackdropContent() {
  const { t } = useTranslation();
  return (
    <>
      <View style={styles.backdrop} />
      <View style={styles.content}>
        <ThemedUpload size={32} uniProps={primaryIconColorMapping} />
        <Text style={styles.text}>{t("composer.attachments.dropFilesHere")}</Text>
      </View>
    </>
  );
}

/**
 * Drop overlay rendered by FileDropZone. Reads `isDragging` and `isPathDropMode` on the UI
 * thread so the dim and mode prompt only ever repaint the backdrop — never the surrounding tree.
 */
export function FileDropBackdrop() {
  const { t } = useTranslation();
  const ctx = useFileDropContext();
  const isDragging = ctx?.isDragging;
  const isPathDropMode = ctx?.isPathDropMode;
  const suppressed = ctx?.suppressed;
  const hasSink = ctx?.hasSink;

  const animatedStyle = useAnimatedStyle(() => {
    const active = isDragging?.value && hasSink?.value && !suppressed?.value;
    return { opacity: withTiming(active ? 1 : 0, { duration: 150 }) };
  }, [isDragging, hasSink, suppressed]);

  const attachPromptAnimatedStyle = useAnimatedStyle(() => {
    return { opacity: withTiming(isPathDropMode?.value ? 0 : 1, { duration: 100 }) };
  }, [isPathDropMode]);

  const pathPromptAnimatedStyle = useAnimatedStyle(() => {
    return { opacity: withTiming(isPathDropMode?.value ? 1 : 0, { duration: 100 }) };
  }, [isPathDropMode]);

  const overlayStyle = useMemo(() => [positionStyles.overlay, animatedStyle], [animatedStyle]);
  const attachLayerStyle = useMemo(
    () => [positionStyles.promptLayer, attachPromptAnimatedStyle],
    [attachPromptAnimatedStyle],
  );
  const pathLayerStyle = useMemo(
    () => [positionStyles.promptLayer, pathPromptAnimatedStyle],
    [pathPromptAnimatedStyle],
  );

  if (!ctx) return null;

  // Animated.View keeps only plain-RN positioning; theme-dependent paint lives on the
  // non-animated children (applying themed Unistyles styles to an Animated.View crashes
  // on theme change — see docs/unistyles.md).
  return (
    <Animated.View style={overlayStyle} pointerEvents="none" testID="file-drop-backdrop">
      <View style={styles.backdrop} />
      <Animated.View style={attachLayerStyle}>
        <View style={styles.content}>
          <ThemedUpload size={32} uniProps={primaryIconColorMapping} />
          <Text style={styles.text}>{t("composer.attachments.dropFilesHere")}</Text>
        </View>
      </Animated.View>
      <Animated.View style={pathLayerStyle}>
        <View style={styles.content}>
          <ThemedTerminal size={32} uniProps={primaryIconColorMapping} />
          <Text style={styles.text}>{t("composer.attachments.dropFilePathsHere")}</Text>
        </View>
      </Animated.View>
    </Animated.View>
  );
}

export interface DropOverlayBackdropProps {
  /** Shows the full dim overlay with icon and label while hovering over the drop zone. */
  active: boolean;
  /** Shows a quiet inset border while a compatible drag is active outside this drop zone. */
  ready?: boolean;
  testID?: string;
}

/**
 * Drop overlay sharing FileDropBackdrop's visual language for in-app `@/dnd` drop zones.
 */
export function DropOverlayBackdrop({
  active,
  ready = false,
  testID = "drop-overlay-backdrop",
}: DropOverlayBackdropProps) {
  const activeValue = useSharedValue(active);

  useEffect(() => {
    activeValue.value = active;
  }, [active, activeValue]);

  const animatedStyle = useAnimatedStyle(
    () => ({ opacity: withTiming(activeValue.value ? 1 : 0, { duration: 150 }) }),
    [activeValue],
  );
  const overlayStyle = useMemo(() => [positionStyles.overlay, animatedStyle], [animatedStyle]);

  return (
    <>
      {ready && !active ? <View style={styles.readyRing} testID={`${testID}-ready`} /> : null}
      <Animated.View style={overlayStyle} testID={testID}>
        <DropBackdropContent />
      </Animated.View>
    </>
  );
}

const positionStyles = RNStyleSheet.create({
  overlay: {
    ...RNStyleSheet.absoluteFill,
    alignItems: "center",
    justifyContent: "center",
    pointerEvents: "none",
    zIndex: 1000,
  },
  promptLayer: {
    ...RNStyleSheet.absoluteFill,
    alignItems: "center",
    justifyContent: "center",
  },
});

const styles = StyleSheet.create((theme) => ({
  backdrop: {
    ...StyleSheet.absoluteFill,
    backgroundColor: theme.colors.surface0,
    opacity: 0.7,
  },
  readyRing: {
    position: "absolute",
    top: theme.spacing[1],
    right: theme.spacing[1],
    bottom: theme.spacing[1],
    left: theme.spacing[1],
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.borderFocus,
    borderRadius: theme.borderRadius.md,
    pointerEvents: "none",
    zIndex: 999,
  },
  content: {
    alignItems: "center",
    gap: theme.spacing[2],
  },
  text: {
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.foreground,
  },
}));
