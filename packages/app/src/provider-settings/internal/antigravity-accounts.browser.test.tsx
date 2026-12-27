import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { within, waitFor } from "@testing-library/dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AntigravityAccountsStatus } from "@getpaseo/protocol/messages";
import { i18n as testI18n } from "@/i18n/i18next";
import { HostRuntimeStoreProvider } from "@/runtime/host-runtime";
import { fakeHostRuntime } from "@/test/fake-host-runtime";
import { seedSessionHostFeatures } from "@/test/seed-session";
import { AntigravityAccountSharing, AntigravityAccountsOverview } from "./antigravity-accounts";

void testI18n;

const client = vi.hoisted(() => ({ antigravityAccounts: vi.fn() }));

// The settings kit's link opener reaches the whole app runtime; these cards open no links.
vi.mock("@/utils/open-external-url", () => ({ openExternalUrl: async () => undefined }));
vi.mock("@/hooks/use-daemon-config", () => ({
  useDaemonConfig: () => ({
    config: {
      providers: {
        work: { extends: "antigravity", env: { GEMINI_HOME: "/profiles/work" } },
      },
    },
  }),
}));

function status(overrides: Partial<AntigravityAccountsStatus["accounts"][number]> = {}) {
  return {
    sourceRoot: "/home/me/.gemini",
    sharedBinary: { path: "/usr/local/bin/agy", version: "1.6.0" },
    items: [{ key: "plugin:agy-fast", kind: "plugin", name: "agy-fast" }],
    accounts: [
      {
        provider: "work",
        label: "Work",
        profile: "/profiles/work",
        binary: {
          command: "/t3/versions/abc/antigravity",
          path: "/t3/versions/abc/antigravity",
          version: "1.5.13",
          shared: false,
        },
        items: [{ key: "plugin:agy-fast", kind: "plugin", name: "agy-fast", state: "missing" }],
        ...overrides,
      },
    ],
  } satisfies AntigravityAccountsStatus;
}

beforeEach(async () => {
  seedSessionHostFeatures("host", { antigravityAccountTools: true });
  vi.stubGlobal("React", React);
  await testI18n.changeLanguage("en");
  client.antigravityAccounts.mockReset();
});

const mounted: Root[] = [];
afterEach(() => {
  for (const root of mounted.splice(0)) act(() => root.unmount());
  document.body.innerHTML = "";
});

function mount(element: React.ReactElement) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const queries = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const hosts = fakeHostRuntime({ host: { client } });
  act(() =>
    root.render(
      <HostRuntimeStoreProvider store={hosts}>
        <QueryClientProvider client={queries}>{element}</QueryClientProvider>
      </HostRuntimeStoreProvider>,
    ),
  );
  mounted.push(root);
  return within(container);
}

describe("Antigravity account sharing", () => {
  it("shows a pinned agy and switches the account to the shared one", async () => {
    client.antigravityAccounts.mockImplementation(async ({ operation }: { operation: string }) =>
      operation === "use-shared-binary"
        ? status({
            binary: {
              command: "agy",
              path: "/usr/local/bin/agy",
              version: "1.6.0",
              shared: true,
            },
          })
        : status(),
    );
    const view = mount(<AntigravityAccountSharing serverId="host" provider="work" />);

    await waitFor(() => expect(view.getByText(/This account runs its own agy/)).toBeTruthy());
    expect(view.getByText("/t3/versions/abc/antigravity · 1.5.13")).toBeTruthy();
    expect(view.getByText("Plugin · Not copied yet")).toBeTruthy();

    act(() => view.getByTestId("antigravity-account-use-shared-agy").click());

    await waitFor(() => expect(view.queryByText(/This account runs its own agy/)).toBeNull());
    expect(client.antigravityAccounts).toHaveBeenCalledWith({
      operation: "use-shared-binary",
      provider: "work",
    });
  });

  it("turns a shared item off for one account", async () => {
    client.antigravityAccounts.mockResolvedValue(status());
    const view = mount(<AntigravityAccountSharing serverId="host" provider="work" />);
    await waitFor(() => expect(view.getByText("agy-fast")).toBeTruthy());

    act(() => view.getByRole("switch", { name: "agy-fast" }).click());

    await waitFor(() =>
      expect(client.antigravityAccounts).toHaveBeenCalledWith({
        operation: "set-excluded",
        provider: "work",
        item: "plugin:agy-fast",
        excluded: true,
      }),
    );
  });

  it("lists every account on the default provider and syncs them all", async () => {
    client.antigravityAccounts.mockResolvedValue(status());
    const view = mount(<AntigravityAccountsOverview serverId="host" provider="antigravity" />);

    await waitFor(() => expect(view.getByText("Work")).toBeTruthy());
    expect(view.getByText("/t3/versions/abc/antigravity · 1.5.13 · 1 to sync")).toBeTruthy();

    act(() => view.getByTestId("antigravity-accounts-sync-all").click());
    await waitFor(() =>
      expect(client.antigravityAccounts).toHaveBeenCalledWith({ operation: "sync" }),
    );
  });
});
