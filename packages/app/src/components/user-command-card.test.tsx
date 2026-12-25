import { JSDOM } from "jsdom";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UserCommandPrompt } from "@getpaseo/protocol/messages";
import { formatShellComposerPrefill, isShellCodeLanguage } from "./markdown/shell-code-action";
import { UserCommandCard } from "./user-command-card";

const { theme, mockTerminalPanes, mockClient, mockStoreState, mockInputState } = vi.hoisted(() => ({
  mockTerminalPanes: [] as Array<{ presentation?: string; terminalId: string }>,
  mockInputState: {
    latestProps: null as {
      initialValue?: string;
      onChangeText?: (next: string) => void;
    } | null,
  },
  mockClient: {
    sendTerminalInput: vi.fn(),
    listUserCommandPrompts: vi.fn(),
    runUserCommandPrompt: vi.fn(),
    respondToUserCommandPrompt: vi.fn(),
  },
  mockStoreState: {
    prompts: [] as UserCommandPrompt[],
    supportsUserCommandHandoff: true,
    setPendingUserCommandPrompts: vi.fn(),
    upsertUserCommandPrompt: vi.fn(),
  },
  theme: {
    spacing: { 1: 4, 2: 8, 3: 12, 4: 16 },
    borderWidth: { 1: 1 },
    fontSize: { sm: 13, base: 15, code: 13 },
    fontWeight: { medium: "500", semibold: "600" },
    fontFamily: { mono: "monospace" },
    borderRadius: { sm: 4, md: 6, lg: 10 },
    colors: {
      background: "#000",
      surface0: "#0a0a0a",
      surface1: "#111",
      surface2: "#222",
      foreground: "#fff",
      foregroundSecondary: "#ddd",
      foregroundMuted: "#aaa",
      border: "#333",
      primary: "#3b82f6",
      palette: {
        amber: { 500: "#f59e0b" },
        blue: { 500: "#3b82f6" },
        green: { 500: "#22c55e" },
        red: { 500: "#ef4444" },
      },
    },
  },
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params?.code !== undefined ? `${key}:${String(params.code)}` : key,
  }),
}));

vi.mock("react-native", async () => {
  const ReactModule = await import("react");
  const createHost =
    (tag: string) =>
    ({
      children,
      testID,
      ...rest
    }: {
      children?: React.ReactNode;
      testID?: string;
      [key: string]: unknown;
    }) =>
      ReactModule.createElement(
        tag,
        {
          "data-testid": testID,
          ...("visible" in rest ? { "data-visible": String(rest.visible) } : {}),
        },
        children,
      );
  const Modal = ({
    visible,
    children,
    testID,
  }: {
    visible: boolean;
    children?: React.ReactNode;
    testID?: string;
  }) => (visible ? ReactModule.createElement("div", { "data-testid": testID }, children) : null);
  return {
    Modal,
    ScrollView: createHost("div"),
    Text: createHost("span"),
    View: createHost("div"),
  };
});

vi.mock("react-native-safe-area-context", async () => {
  const ReactModule = await import("react");
  return {
    SafeAreaView: ({ children }: { children?: React.ReactNode }) =>
      ReactModule.createElement("div", { "data-testid": "safe-area-view" }, children),
  };
});

vi.mock("react-native-unistyles", () => ({
  StyleSheet: {
    create: (factory: (t: typeof theme) => Record<string, unknown>) => factory(theme),
  },
  withUnistyles: (Component: React.ComponentType<Record<string, unknown>>) => Component,
}));

vi.mock("lucide-react-native/icons/check", () => ({ default: () => null }));
vi.mock("lucide-react-native/icons/chevron-right", () => ({ default: () => null }));
vi.mock("lucide-react-native/icons/external-link", () => ({ default: () => null }));
vi.mock("lucide-react-native/icons/hand", () => ({ default: () => null }));
vi.mock("lucide-react-native/icons/keyboard", () => ({ default: () => null }));
vi.mock("lucide-react-native/icons/maximize-2", () => ({ default: () => null }));
vi.mock("lucide-react-native/icons/play", () => ({ default: () => null }));
vi.mock("lucide-react-native/icons/send", () => ({ default: () => null }));
vi.mock("lucide-react-native/icons/square", () => ({ default: () => null }));
vi.mock("lucide-react-native/icons/square-check", () => ({ default: () => null }));
vi.mock("lucide-react-native/icons/terminal", () => ({ default: () => null }));
vi.mock("lucide-react-native/icons/circle-x", () => ({ default: () => null }));

vi.mock("@/agent-stream/disclosure", () => ({
  useDisclosureHold: () => (fn: () => void) => fn(),
}));

vi.mock("@/components/ui/button", async () => {
  const ReactModule = await import("react");
  return {
    Button: ({
      children,
      onPress,
      disabled,
      testID,
    }: {
      children?: React.ReactNode;
      onPress?: () => void;
      disabled?: boolean;
      testID?: string;
    }) =>
      ReactModule.createElement(
        "button",
        {
          type: "button",
          disabled,
          "data-testid": testID,
          onClick: onPress,
        },
        children,
      ),
  };
});

vi.mock("@/components/ui/press-highlight", async () => {
  const ReactModule = await import("react");
  return {
    PressHighlight: ({
      children,
      onPress,
      disabled,
      testID,
      accessibilityState,
    }: {
      children?: React.ReactNode;
      onPress?: () => void;
      disabled?: boolean;
      testID?: string;
      accessibilityState?: { checked?: boolean };
    }) =>
      ReactModule.createElement(
        "button",
        {
          type: "button",
          disabled,
          "data-testid": testID,
          "aria-checked":
            accessibilityState?.checked !== undefined
              ? String(accessibilityState.checked)
              : undefined,
          onClick: onPress,
        },
        children,
      ),
  };
});

vi.mock("@/components/ui/form-field", async () => {
  const ReactModule = await import("react");
  return {
    FormTextInput: ReactModule.forwardRef(function MockFormTextInput(
      props: {
        initialValue?: string;
        onChangeText?: (next: string) => void;
        testID?: string;
      },
      _ref: React.ForwardedRef<unknown>,
    ) {
      mockInputState.latestProps = props;
      return ReactModule.createElement("textarea", {
        "data-testid": props.testID,
        defaultValue: props.initialValue ?? "",
        onChange: (event: React.ChangeEvent<HTMLTextAreaElement>) =>
          props.onChangeText?.(event.target.value),
      });
    }),
  };
});

vi.mock("@/components/ui/loading-spinner", () => ({
  LoadingSpinner: () => null,
}));

vi.mock("@/components/ui/icon-color", () => ({
  mutedIconColorMapping: () => ({}),
}));

vi.mock("@/components/ui/pane-content-toolbar", async () => {
  const ReactModule = await import("react");
  return {
    paneContentToolbarIconSize: () => 14,
    ToolbarButton: ({
      children,
      onPress,
      label,
    }: {
      children?: React.ReactNode;
      onPress?: () => void;
      label: string;
    }) =>
      ReactModule.createElement(
        "button",
        { type: "button", "aria-label": label, onClick: onPress },
        children,
      ),
  };
});

vi.mock("@/constants/layout", () => ({
  useIsCompactFormFactor: () => false,
}));

vi.mock("@/constants/platform", () => ({
  isWeb: false,
}));

vi.mock("@/components/embedded-terminal-pane", async () => {
  const ReactModule = await import("react");
  return {
    EmbeddedTerminalPane: ({
      terminalId,
      presentation,
    }: {
      terminalId: string;
      presentation?: string;
    }) => {
      mockTerminalPanes.push({ terminalId, presentation });
      return ReactModule.createElement("div", {
        "data-testid": `mock-terminal-pane-${presentation ?? "default"}`,
        "data-terminal-id": terminalId,
      });
    },
  };
});

vi.mock("@/panels/pane-context", () => ({
  usePaneContextOptional: () => null,
  usePaneFocusOptional: () => ({ isWorkspaceFocused: true, isPaneFocused: true }),
}));

vi.mock("@/stores/session-store", () => ({
  useSessionStore: (selector: (state: unknown) => unknown) =>
    selector({
      sessions: {
        "srv-1": {
          client: mockClient,
          agents: new Map([["agent-1", { cwd: "/repo" }]]),
          pendingUserCommandPrompts: mockStoreState.prompts,
          serverInfo: {
            features: { userCommandHandoff: mockStoreState.supportsUserCommandHandoff },
          },
        },
      },
      setPendingUserCommandPrompts: mockStoreState.setPendingUserCommandPrompts,
      upsertUserCommandPrompt: mockStoreState.upsertUserCommandPrompt,
    }),
}));

const PENDING_DETAIL = {
  type: "unknown" as const,
  input: { command: "sudo apt update", reason: "Needs sudo privileges" },
  output: null,
};

const SETTLED_STRUCTURED_DETAIL = {
  type: "unknown" as const,
  input: { command: "sudo apt update", reason: "Needs sudo privileges" },
  output: {
    content: [],
    structuredContent: {
      status: "completed",
      requestId: "req-1",
      command: "sudo apt update",
      exitCode: 0,
      output: "All packages are up to date.",
    },
  },
};

describe("UserCommandCard", () => {
  let dom: JSDOM;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    dom = new JSDOM("<!doctype html><html><body></body></html>");
    vi.stubGlobal("window", dom.window);
    vi.stubGlobal("document", dom.window.document);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = dom.window.document.createElement("div");
    dom.window.document.body.appendChild(container);
    root = createRoot(container);
    mockTerminalPanes.length = 0;
    mockStoreState.prompts = [];
    mockStoreState.supportsUserCommandHandoff = true;
    mockStoreState.setPendingUserCommandPrompts.mockReset();
    mockStoreState.upsertUserCommandPrompt.mockReset();
    mockInputState.latestProps = null;
    mockClient.sendTerminalInput.mockReset();
    mockClient.listUserCommandPrompts.mockReset().mockResolvedValue({ prompts: [] });
    mockClient.runUserCommandPrompt.mockReset().mockResolvedValue({ success: true, error: null });
    mockClient.respondToUserCommandPrompt
      .mockReset()
      .mockResolvedValue({ success: true, error: null });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    vi.unstubAllGlobals();
    dom.window.close();
  });

  it("defaults shareOutput checkbox to checked and runs the edited command", async () => {
    mockStoreState.prompts = [
      {
        id: "prompt-1",
        agentId: "agent-1",
        workspaceId: "ws-1",
        cwd: "/repo",
        command: "sudo apt update",
        reason: "Needs sudo privileges",
        status: "pending",
        shareOutput: true,
        expiresAt: Date.now() + 60_000,
      },
    ];

    await act(async () => {
      root.render(
        <UserCommandCard
          serverId="srv-1"
          agentId="agent-1"
          status="running"
          detail={PENDING_DETAIL}
        />,
      );
    });

    const shareToggle = container.querySelector(
      '[data-testid="user-command-share-output"]',
    ) as HTMLButtonElement;
    expect(shareToggle.getAttribute("aria-checked")).toBe("true");

    await act(async () => {
      mockInputState.latestProps?.onChangeText?.("sudo apt-get update");
    });

    const runButton = container.querySelector(
      '[data-testid="user-command-run"]',
    ) as HTMLButtonElement;
    await act(async () => {
      runButton.click();
    });

    expect(mockClient.runUserCommandPrompt).toHaveBeenCalledWith({
      promptId: "prompt-1",
      command: "sudo apt-get update",
      shareOutput: true,
    });
  });

  it("renders embedded terminal, quick-input, live share toggle, fullscreen modal, and complete button while running", async () => {
    mockStoreState.prompts = [
      {
        id: "prompt-2",
        agentId: "agent-1",
        workspaceId: "ws-1",
        cwd: "/repo",
        command: "sudo apt update",
        executedCommand: "sudo apt update",
        reason: "Needs sudo privileges",
        status: "running",
        terminalId: "term-1",
        callId: "user-shell-1",
        shareOutput: true,
        expiresAt: Date.now() + 60_000,
      },
    ];

    await act(async () => {
      root.render(
        <UserCommandCard
          serverId="srv-1"
          agentId="agent-1"
          status="running"
          detail={PENDING_DETAIL}
        />,
      );
    });

    expect(container.querySelector('[data-testid="mock-terminal-pane-embedded"]')).not.toBeNull();

    // Quick input y ↵ forwards to PTY.
    const yesButton = container.querySelector(
      '[data-testid="user-shell-quick-yes"]',
    ) as HTMLButtonElement;
    await act(async () => {
      yesButton.click();
    });
    expect(mockClient.sendTerminalInput).toHaveBeenCalledWith("term-1", {
      type: "input",
      data: "y\r",
    });

    // Toggling share output while running notifies the daemon immediately.
    const shareToggle = container.querySelector(
      '[data-testid="user-command-share-output"]',
    ) as HTMLButtonElement;
    await act(async () => {
      shareToggle.click();
    });
    expect(mockClient.respondToUserCommandPrompt).toHaveBeenCalledWith({
      promptId: "prompt-2",
      action: "set_share_output",
      shareOutput: false,
    });

    // Opening fullscreen replaces embedded terminal with placeholder and renders pane terminal in modal.
    const expandButton = container.querySelector(
      '[data-testid="user-command-expand-header"]',
    ) as HTMLButtonElement;
    await act(async () => {
      expandButton.click();
    });
    expect(
      container.querySelector('[data-testid="user-command-fullscreen-placeholder"]'),
    ).not.toBeNull();
    expect(container.querySelector('[data-testid="mock-terminal-pane-pane"]')).not.toBeNull();

    // Completing returns control with the current shareOutput flag.
    const completeButton = container.querySelector(
      '[data-testid="user-command-complete"]',
    ) as HTMLButtonElement;
    await act(async () => {
      completeButton.click();
    });
    expect(mockClient.respondToUserCommandPrompt).toHaveBeenCalledWith({
      promptId: "prompt-2",
      action: "complete",
      shareOutput: false,
    });
  });

  it("shows pending syncing state instead of failed header when running without a synced livePrompt and triggers recovery list", async () => {
    const recoveredPrompt: UserCommandPrompt = {
      id: "prompt-recovered",
      agentId: "agent-1",
      workspaceId: "ws-1",
      cwd: "/repo",
      command: "sudo apt update",
      reason: "Needs sudo privileges",
      status: "pending",
      shareOutput: true,
      expiresAt: Date.now() + 60_000,
    };
    mockClient.listUserCommandPrompts.mockResolvedValue({ prompts: [recoveredPrompt] });

    await act(async () => {
      root.render(
        <UserCommandCard
          serverId="srv-1"
          agentId="agent-1"
          status="running"
          detail={PENDING_DETAIL}
        />,
      );
    });

    expect(container.textContent).toContain("userCommand.titlePending");
    expect(container.textContent).not.toContain("userCommand.titleOther");
    expect(container.querySelector('[data-testid="user-command-syncing"]')).not.toBeNull();
    expect(mockClient.listUserCommandPrompts).toHaveBeenCalledTimes(1);
    expect(mockStoreState.setPendingUserCommandPrompts).toHaveBeenCalledWith("srv-1", [
      recoveredPrompt,
    ]);
  });

  it("unwraps MCP structuredContent outputs when rendering settled cards", async () => {
    await act(async () => {
      root.render(
        <UserCommandCard
          serverId="srv-1"
          agentId="agent-1"
          status="completed"
          detail={SETTLED_STRUCTURED_DETAIL}
        />,
      );
    });

    expect(container.textContent).toContain("userCommand.titleCompleted");
    expect(container.textContent).toContain("agentShell.exitCode:0");

    const header = container.querySelector(
      '[data-testid="user-command-header"]',
    ) as HTMLButtonElement;
    await act(async () => {
      header.click();
    });
    expect(container.textContent).toContain("All packages are up to date.");
  });

  it("formats shell code fences for composer prefill", () => {
    expect(isShellCodeLanguage("bash")).toBe(true);
    expect(isShellCodeLanguage("ZSH")).toBe(true);
    expect(isShellCodeLanguage("typescript")).toBe(false);
    expect(formatShellComposerPrefill("sudo apt update\n\n")).toBe("!sudo apt update");
    expect(formatShellComposerPrefill("!already")).toBe("!already");
    expect(formatShellComposerPrefill("   \n")).toBeNull();
  });
});
