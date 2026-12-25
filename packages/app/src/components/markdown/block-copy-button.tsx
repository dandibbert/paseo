import { memo, useCallback, useState } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { markdownCopyDataSet } from "@/assistant-selection-copy/markup";
import { CopyIconButton } from "@/components/ui/copy-icon-button";
import { smallIconButtonChromeFrameSize } from "@/components/ui/icon-button-chrome";
import { paneContentToolbarIconSize } from "@/components/ui/pane-content-toolbar";
import { useIsCompactFormFactor } from "@/constants/layout";
import type { Theme } from "@/styles/theme";

/** How far the copy glyph sits from the top and trailing edges of its block. */
export function blockCopyGlyphInset(theme: Pick<Theme, "spacing">): number {
  return theme.spacing[2] + theme.spacing[1];
}

/**
 * Room a block reserves so the control never covers its text. Compact layouts always
 * show the control, so it gets a band above the body and the text keeps the full width.
 * Wide layouts usually reveal it on hover, where a band would leave an empty strip above
 * every block, so the text wraps short of it instead.
 */
export function blockCopyRoom(compact: boolean, glyphInset: number) {
  if (compact) {
    return { paddingTop: glyphInset + paneContentToolbarIconSize(compact) + glyphInset };
  }
  return { paddingRight: smallIconButtonChromeFrameSize(compact) + glyphInset };
}

interface BlockCopyButtonProps {
  /** Writes the block to the clipboard. Resolves false, or rejects, when nothing was written. */
  onCopy: () => Promise<boolean>;
  /** The block's own reveal state. Keyboard focus shows the button regardless. */
  visible: boolean;
  label: string;
  /** Render the button without its own absolute corner wrapper when hosted inside BlockCornerActions. */
  inline?: boolean;
}

export const BlockCornerActions = memo(function BlockCornerActions({
  children,
}: {
  children: React.ReactNode;
}) {
  const compact = useIsCompactFormFactor();
  return (
    <View style={styles.corner(compact)} dataSet={markdownCopyDataSet.ignore}>
      {children}
    </View>
  );
});

/**
 * The copy control in the top trailing corner of a Markdown block. The block is its
 * positioned ancestor.
 */
export const BlockCopyButton = memo(function BlockCopyButton({
  onCopy,
  visible,
  label,
  inline = false,
}: BlockCopyButtonProps) {
  const compact = useIsCompactFormFactor();
  const [focused, setFocused] = useState(false);
  const focus = useCallback(() => setFocused(true), []);
  const blur = useCallback(() => setFocused(false), []);
  const shown = visible || focused;
  const button = (
    <CopyIconButton
      onCopy={onCopy}
      label={label}
      onFocus={focus}
      onBlur={blur}
      style={shown ? styles.shown : styles.hidden}
    />
  );

  if (inline) {
    return button;
  }

  return (
    <View style={styles.corner(compact)} dataSet={markdownCopyDataSet.ignore}>
      {button}
    </View>
  );
});

const styles = StyleSheet.create((theme) => ({
  // The glyph, not the button frame, sits on the inset; the frame overhangs it.
  corner: (compact: boolean) => {
    const frameOverhang =
      (smallIconButtonChromeFrameSize(compact) - paneContentToolbarIconSize(compact)) / 2;
    const inset = blockCopyGlyphInset(theme) - frameOverhang;
    return {
      position: "absolute" as const,
      top: inset,
      right: inset,
      flexDirection: "row" as const,
      alignItems: "center" as const,
      gap: theme.spacing[1],
      pointerEvents: "box-none" as const,
    };
  },
  shown: { opacity: 1, pointerEvents: "auto" },
  hidden: { opacity: 0, pointerEvents: "none" },
}));
