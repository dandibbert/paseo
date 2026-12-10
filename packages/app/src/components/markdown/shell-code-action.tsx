import {
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { View } from "react-native";
import Check from "lucide-react-native/icons/check";
import Terminal from "lucide-react-native/icons/terminal";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { TRAILING_CODE_LINE_BREAKS } from "@/assistant-selection-copy/markup";
import { mutedIconColorMapping } from "@/components/ui/icon-color";
import { paneContentToolbarIconSize, ToolbarButton } from "@/components/ui/pane-content-toolbar";
import { useIsCompactFormFactor } from "@/constants/layout";

const ThemedTerminal = withUnistyles(Terminal, mutedIconColorMapping);
const ThemedCheck = withUnistyles(Check, mutedIconColorMapping);

const FILLED_RESET_MS = 1500;

const SHELL_CODE_LANGUAGES = new Set([
  "sh",
  "bash",
  "zsh",
  "shell",
  "fish",
  "console",
  "terminal",
  "powershell",
  "pwsh",
  "ps1",
]);

export function isShellCodeLanguage(language: string | null | undefined): boolean {
  if (!language) return false;
  const token = language.trim().split(/\s+/)[0]?.toLowerCase().replace(/^\./, "");
  return token ? SHELL_CODE_LANGUAGES.has(token) : false;
}

export function formatShellComposerPrefill(code: string): string | null {
  const cleaned = code.replace(TRAILING_CODE_LINE_BREAKS, "").trim();
  if (!cleaned) return null;
  return cleaned.startsWith("!") ? cleaned : `!${cleaned}`;
}

type ShellPrefillHandler = (command: string) => void;

const MarkdownShellPrefillContext = createContext<ShellPrefillHandler | null>(null);

export function MarkdownShellPrefillProvider({
  onPrefillShellCommand,
  children,
}: {
  onPrefillShellCommand: ShellPrefillHandler | null;
  children: ReactNode;
}) {
  return (
    <MarkdownShellPrefillContext.Provider value={onPrefillShellCommand}>
      {children}
    </MarkdownShellPrefillContext.Provider>
  );
}

export function useMarkdownShellPrefill(): ShellPrefillHandler | null {
  return useContext(MarkdownShellPrefillContext);
}

interface BlockShellPrefillButtonProps {
  onPrefill: () => void;
  visible: boolean;
  label: string;
}

export const BlockShellPrefillButton = memo(function BlockShellPrefillButton({
  onPrefill,
  visible,
  label,
}: BlockShellPrefillButtonProps) {
  const { t } = useTranslation();
  const compact = useIsCompactFormFactor();
  const [filled, setFilled] = useState(false);
  const [focused, setFocused] = useState(false);
  const resetRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const focus = useCallback(() => setFocused(true), []);
  const blur = useCallback(() => setFocused(false), []);

  useEffect(
    () => () => {
      if (resetRef.current) clearTimeout(resetRef.current);
    },
    [],
  );

  const handlePress = useCallback(() => {
    onPrefill();
    setFilled(true);
    if (resetRef.current) clearTimeout(resetRef.current);
    resetRef.current = setTimeout(() => setFilled(false), FILLED_RESET_MS);
  }, [onPrefill]);

  const shown = visible || focused;
  const Glyph = filled ? ThemedCheck : ThemedTerminal;

  return (
    <View style={styles.slot}>
      <ToolbarButton
        compact={compact}
        label={filled ? t("message.actions.filledTerminalCommand") : label}
        onPress={handlePress}
        onFocus={focus}
        onBlur={blur}
        style={shown ? styles.shown : styles.hidden}
      >
        <Glyph size={paneContentToolbarIconSize(compact)} />
      </ToolbarButton>
    </View>
  );
});

const styles = StyleSheet.create(() => ({
  slot: {
    flexDirection: "row",
    alignItems: "center",
  },
  shown: {
    opacity: 1,
  },
  hidden: {
    opacity: 0,
  },
}));
