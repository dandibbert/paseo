import {
  TERMINAL_VIRTUAL_KEY_BUTTONS,
  type TerminalKeyModifierState,
} from "./terminal-key-dispatch";

type TerminalVirtualKeyButton =
  (typeof TERMINAL_VIRTUAL_KEY_BUTTONS)[keyof typeof TERMINAL_VIRTUAL_KEY_BUTTONS];

export type TerminalVirtualKeyboardControl =
  | {
      type: "key";
      button: TerminalVirtualKeyButton;
    }
  | {
      type: "modifier";
      modifier: keyof TerminalKeyModifierState;
    }
  | {
      type: "paste";
    }
  | {
      type: "keyboardToggle";
    };

export const TERMINAL_VIRTUAL_KEYBOARD_ROWS = [
  [
    { type: "key", button: TERMINAL_VIRTUAL_KEY_BUTTONS.esc },
    { type: "key", button: TERMINAL_VIRTUAL_KEY_BUTTONS.tab },
    { type: "modifier", modifier: "ctrl" },
    { type: "key", button: TERMINAL_VIRTUAL_KEY_BUTTONS.up },
    { type: "modifier", modifier: "shift" },
    { type: "keyboardToggle" },
  ],
  [
    { type: "modifier", modifier: "alt" },
    { type: "paste" },
    { type: "key", button: TERMINAL_VIRTUAL_KEY_BUTTONS.left },
    { type: "key", button: TERMINAL_VIRTUAL_KEY_BUTTONS.down },
    { type: "key", button: TERMINAL_VIRTUAL_KEY_BUTTONS.right },
    { type: "key", button: TERMINAL_VIRTUAL_KEY_BUTTONS.enter },
  ],
] as const satisfies readonly (readonly TerminalVirtualKeyboardControl[])[];

export const TERMINAL_VIRTUAL_KEYBOARD_WIDE_ROWS = [
  [
    { type: "key", button: TERMINAL_VIRTUAL_KEY_BUTTONS.esc },
    { type: "key", button: TERMINAL_VIRTUAL_KEY_BUTTONS.tab },
    { type: "modifier", modifier: "ctrl" },
    { type: "modifier", modifier: "alt" },
    { type: "modifier", modifier: "shift" },
    { type: "key", button: TERMINAL_VIRTUAL_KEY_BUTTONS.left },
    { type: "key", button: TERMINAL_VIRTUAL_KEY_BUTTONS.down },
    { type: "key", button: TERMINAL_VIRTUAL_KEY_BUTTONS.up },
    { type: "key", button: TERMINAL_VIRTUAL_KEY_BUTTONS.right },
    { type: "paste" },
    { type: "keyboardToggle" },
    { type: "key", button: TERMINAL_VIRTUAL_KEY_BUTTONS.enter },
  ],
] as const satisfies readonly (readonly TerminalVirtualKeyboardControl[])[];

export const TERMINAL_VIRTUAL_KEYBOARD_THREE_COLUMN_ROWS = [
  [
    { type: "key", button: TERMINAL_VIRTUAL_KEY_BUTTONS.esc },
    { type: "key", button: TERMINAL_VIRTUAL_KEY_BUTTONS.tab },
    { type: "modifier", modifier: "ctrl" },
  ],
  [
    { type: "modifier", modifier: "alt" },
    { type: "modifier", modifier: "shift" },
    { type: "keyboardToggle" },
  ],
  [
    { type: "paste" },
    { type: "key", button: TERMINAL_VIRTUAL_KEY_BUTTONS.up },
    { type: "key", button: TERMINAL_VIRTUAL_KEY_BUTTONS.enter },
  ],
  [
    { type: "key", button: TERMINAL_VIRTUAL_KEY_BUTTONS.left },
    { type: "key", button: TERMINAL_VIRTUAL_KEY_BUTTONS.down },
    { type: "key", button: TERMINAL_VIRTUAL_KEY_BUTTONS.right },
  ],
] as const satisfies readonly (readonly TerminalVirtualKeyboardControl[])[];

const TERMINAL_KEY_BAR_SINGLE_ROW_MIN_WIDTH = 660;
const TERMINAL_KEY_BAR_THREE_COLUMN_MAX_WIDTH = 300;

export function resolveTerminalVirtualKeyboardRows(input: {
  isCompact: boolean;
  availableWidth: number;
}) {
  if (input.availableWidth > 0 && input.availableWidth < TERMINAL_KEY_BAR_THREE_COLUMN_MAX_WIDTH) {
    return TERMINAL_VIRTUAL_KEYBOARD_THREE_COLUMN_ROWS;
  }
  return !input.isCompact && input.availableWidth >= TERMINAL_KEY_BAR_SINGLE_ROW_MIN_WIDTH
    ? TERMINAL_VIRTUAL_KEYBOARD_WIDE_ROWS
    : TERMINAL_VIRTUAL_KEYBOARD_ROWS;
}

export type TerminalPanePresentation = "pane" | "embedded";

export interface TerminalPanePresentationPolicy {
  showVirtualKeyBar: boolean;
  enableKeyboardPadding: boolean;
  enableSwipeGestures: boolean;
  showSecureInputTrigger: boolean;
  autoFocusOnMount: boolean;
  claimKeyboardFocusSurface: boolean;
}

export function shouldShowTerminalVirtualKeyBar(input: {
  hasSoftwareKeyboard: boolean;
  isCompact: boolean;
  presentation?: TerminalPanePresentation;
}): boolean {
  if (input.presentation === "embedded") {
    return false;
  }
  return input.hasSoftwareKeyboard || input.isCompact;
}

export function resolveTerminalPanePresentationPolicy(input: {
  presentation?: TerminalPanePresentation;
  hasSoftwareKeyboard: boolean;
  isCompact: boolean;
}): TerminalPanePresentationPolicy {
  const isEmbedded = input.presentation === "embedded";
  return {
    showVirtualKeyBar: shouldShowTerminalVirtualKeyBar(input),
    enableKeyboardPadding: !isEmbedded && (input.hasSoftwareKeyboard || input.isCompact),
    enableSwipeGestures: !isEmbedded && input.isCompact,
    showSecureInputTrigger: !isEmbedded,
    autoFocusOnMount: !isEmbedded && !input.isCompact,
    claimKeyboardFocusSurface: !isEmbedded,
  };
}

export function getTerminalVirtualKeyboardControlId(
  control: TerminalVirtualKeyboardControl,
): string {
  switch (control.type) {
    case "key":
      return `terminal-key-${control.button.id}`;
    case "modifier":
      return `terminal-key-${control.modifier}`;
    case "paste":
      return "terminal-paste";
    case "keyboardToggle":
      return "terminal-keyboard-toggle";
  }
}

export function shouldShowTerminalPasteAction(input: { hasSoftwareKeyboard: boolean }): boolean {
  return input.hasSoftwareKeyboard;
}

export function shouldShowTerminalFloatingCopyAction(input: {
  hasSelection: boolean;
  hasSoftwareKeyboard: boolean;
}): boolean {
  return input.hasSoftwareKeyboard && input.hasSelection;
}
