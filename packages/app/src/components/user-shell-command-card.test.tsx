import { JSDOM } from "jsdom";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UserShellCommandCard } from "./user-shell-command-card";

const { theme, mockTerminalPanes, mockClient, mockInputState } = vi.hoisted(() => ({
  mockTerminalPanes: [] as Array<{ presentation?: string; terminalId: string }>,
  mockInputState: {
    latestProps: null as {
      onChangeText?: (next: string) => void;
      onSubmitEditing?: () => void;
    } | null,
  },
  mockClient: {
    sendTerminalInput: vi.fn(),
    finishAgentShellCommand: vi.fn(),
  },
  theme: {
    spacing: { 1: 4, 2: 8, 3: 12, 4: 16 },
    fontSize: { xs: 11, sm: 13, base: 15, code: 13 },
    fontWeight: { medium: "500", semibold: "600" },
    fontFamily: { mono: "monospace" },
    borderRadius: { sm: 4, md: 6, lg: 10 },
    colors: {
      background: "#000",
      surface0: "#0a0a0a",
      surface1: "#111",
      surface2: "#222",
      foreground: "#fff",
      foregroundMuted: "#aaa",
      border: "#333",
      primary: "#3b82f6",
      palette: {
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
    SafeAreaView: ({
      children,
      edges,
    }: {
      children?: React.ReactNode;
      edges?: readonly string[];
    }) =>
      ReactModule.createElement(
        "div",
        { "data-testid": "safe-area-view", "data-edges": edges?.join(",") ?? "" },
        children,
      ),
  };
});

vi.mock("react-native-unistyles", () => ({
  StyleSheet: {
    create: (factory: unknown) => (typeof factory === "function" ? factory(theme) : factory),
  },
  withUnistyles:
    (Component: React.ComponentType<Record<string, unknown>>) =>
    ({ uniProps: _uniProps, ...props }: Record<string, unknown>) =>
      React.createElement(Component, props),
}));

vi.mock("@/constants/platform", () => ({
  isWeb: true,
  isNative: false,
}));

vi.mock("@/agent-stream/disclosure", () => ({
  useDisclosureHold: () => (fn: () => void) => fn(),
}));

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
        },
      },
    }),
}));

vi.mock("@/components/embedded-terminal-pane", async () => {
  const ReactModule = await import("react");
  const TerminalPane = (props: { presentation?: string; terminalId: string }) => {
    mockTerminalPanes.push({ presentation: props.presentation, terminalId: props.terminalId });
    return ReactModule.createElement("div", {
      "data-testid": `mock-terminal-pane-${props.presentation ?? "pane"}`,
      "data-terminal-id": props.terminalId,
    });
  };
  return { EmbeddedTerminalPane: TerminalPane };
});

vi.mock("@/components/ui/button", async () => {
  const ReactModule = await import("react");
  const Button = ({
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
      { type: "button", onClick: onPress, disabled, "data-testid": testID },
      children,
    );
  return { Button };
});

vi.mock("@/components/ui/press-highlight", async () => {
  const ReactModule = await import("react");
  const PressHighlight = ({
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
      { type: "button", onClick: onPress, disabled, "data-testid": testID },
      children,
    );
  return { PressHighlight };
});

vi.mock("@/components/ui/loading-spinner", async () => {
  const ReactModule = await import("react");
  return { LoadingSpinner: () => ReactModule.createElement("span") };
});

vi.mock("@/components/ui/form-field", async () => {
  const ReactModule = await import("react");
  const FormTextInput = ReactModule.forwardRef<unknown, Record<string, unknown>>((props, ref) => {
    const p = props as {
      testID?: string;
      onChangeText?: (next: string) => void;
      onSubmitEditing?: () => void;
    };
    mockInputState.latestProps = p;
    const inputRef = ReactModule.useRef<HTMLInputElement | null>(null);
    ReactModule.useImperativeHandle(ref, () => ({
      focus: () => inputRef.current?.focus(),
      blur: () => inputRef.current?.blur(),
      isFocused: () => document.activeElement === inputRef.current,
      getText: () => inputRef.current?.value ?? "",
      replaceText: (text: string) => {
        if (inputRef.current) inputRef.current.value = text;
      },
      setSelection: () => undefined,
      reset: () => {
        if (inputRef.current) inputRef.current.value = "";
      },
      getNativeRef: () => inputRef.current,
    }));
    return ReactModule.createElement("input", {
      ref: inputRef,
      "data-testid": p.testID,
    });
  });
  return { FormTextInput };
});

describe("UserShellCommandCard", () => {
  let dom: JSDOM;
  let container: HTMLDivElement;
  let root: Root | null = null;
  let previousWindow: unknown;
  let previousDocument: unknown;
  let previousActFlag: unknown;

  beforeEach(() => {
    dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>");
    previousWindow = globalThis.window;
    previousDocument = globalThis.document;
    previousActFlag = Reflect.get(globalThis, "IS_REACT_ACT_ENVIRONMENT");
    Object.defineProperty(globalThis, "window", { value: dom.window, configurable: true });
    Object.defineProperty(globalThis, "document", {
      value: dom.window.document,
      configurable: true,
    });
    Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
    container = dom.window.document.getElementById("root") as HTMLDivElement;
    mockTerminalPanes.length = 0;
    mockInputState.latestProps = null;
    mockClient.sendTerminalInput.mockReset();
    mockClient.finishAgentShellCommand.mockReset();
  });

  afterEach(() => {
    if (root) {
      const mountedRoot = root;
      act(() => {
        mountedRoot.unmount();
      });
      root = null;
    }
    Object.defineProperty(globalThis, "window", { value: previousWindow, configurable: true });
    Object.defineProperty(globalThis, "document", { value: previousDocument, configurable: true });
    Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", previousActFlag);
    dom.window.close();
  });

  function renderCard(props?: Partial<React.ComponentProps<typeof UserShellCommandCard>>) {
    if (!root) {
      root = createRoot(container);
    }
    const mountedRoot = root;
    act(() => {
      mountedRoot.render(
        <UserShellCommandCard
          serverId="srv-1"
          agentId="agent-1"
          callId="call-1"
          command="brew install foo"
          cwd="/repo"
          terminalId="term-1"
          status="running"
          {...props}
        />,
      );
    });
  }

  it("renders inline live terminal in embedded presentation and sends quick inputs", () => {
    renderCard();

    expect(container.querySelector('[data-testid="mock-terminal-pane-embedded"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="mock-terminal-pane-pane"]')).toBeNull();

    const click = (testId: string) => {
      const button = container.querySelector(`[data-testid="${testId}"]`) as HTMLButtonElement;
      expect(button).not.toBeNull();
      act(() => {
        button.click();
      });
    };

    click("user-shell-quick-yes");
    click("user-shell-quick-no");
    click("user-shell-quick-enter");
    click("user-shell-quick-ctrl-c");

    expect(mockClient.sendTerminalInput.mock.calls).toEqual([
      ["term-1", { type: "input", data: "y\r" }],
      ["term-1", { type: "input", data: "n\r" }],
      ["term-1", { type: "input", data: "\r" }],
      ["term-1", { type: "input", data: "\x03" }],
    ]);
  });

  it("sends custom single-line quick reply and resets the input", () => {
    renderCard();

    const toggle = container.querySelector(
      '[data-testid="user-shell-quick-reply-toggle"]',
    ) as HTMLButtonElement;
    act(() => {
      toggle.click();
    });

    const input = container.querySelector(
      '[data-testid="user-shell-quick-reply-input"]',
    ) as HTMLInputElement;
    expect(input).not.toBeNull();

    act(() => {
      input.value = "yes";
      mockInputState.latestProps?.onChangeText?.("yes");
    });

    const sendButton = container.querySelector(
      '[data-testid="user-shell-quick-reply-send"]',
    ) as HTMLButtonElement;
    act(() => {
      sendButton.click();
    });

    expect(mockClient.sendTerminalInput).toHaveBeenCalledWith("term-1", {
      type: "input",
      data: "yes\r",
    });
    expect(input.value).toBe("");
  });

  it("expands to fullscreen pane modal without dual-mounting embedded terminal and falls back cleanly on completion", () => {
    renderCard();

    const expandButton = container.querySelector(
      '[data-testid="user-shell-header-expand"]',
    ) as HTMLButtonElement;
    act(() => {
      expandButton.click();
    });

    // Fullscreen modal mounts full-pane TerminalPane with top/left/right safe-area edges
    // while inline embedded TerminalPane unmounts to avoid PTY size conflicts.
    expect(container.querySelector('[data-testid="user-shell-fullscreen-modal"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="mock-terminal-pane-pane"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="mock-terminal-pane-embedded"]')).toBeNull();
    expect(
      container.querySelector('[data-testid="user-shell-fullscreen-placeholder"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="safe-area-view"]')?.getAttribute("data-edges"),
    ).toBe("top,left,right");

    // If the command finishes while expanded, keep the modal open with final static output.
    renderCard({ status: "completed", exitCode: 0, output: "Installed foo successfully." });
    expect(container.querySelector('[data-testid="user-shell-fullscreen-modal"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="mock-terminal-pane-pane"]')).toBeNull();
    expect(container.textContent).toContain("Installed foo successfully.");
    expect(
      container.querySelector('[data-testid="safe-area-view"]')?.getAttribute("data-edges"),
    ).toBe("top,left,right,bottom");

    const closeButton = container.querySelector(
      '[data-testid="user-shell-modal-close"]',
    ) as HTMLButtonElement;
    act(() => {
      closeButton.click();
    });
    expect(container.querySelector('[data-testid="user-shell-fullscreen-modal"]')).toBeNull();
  });
});
