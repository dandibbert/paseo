import { readFileSync } from "node:fs";
import path from "node:path";
import { createHostClient } from "@getpaseo/client/node";
import type { RemoteUpdateHostClient } from "../features/remote-update-host.js";

// COMPAT(ownerIpc): added in v0.21.4, remove after 2027-06-15.
const LEGACY_LOCAL_CREDENTIAL_PATTERN = /^[A-Za-z0-9_-]{43}$/;

function isOwnerIpcEndpoint(endpoint: string): boolean {
  const trimmed = endpoint.trim();
  return (
    trimmed.startsWith("unix://") ||
    trimmed.startsWith("pipe://") ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\\\.\\pipe\\")
  );
}

function readLegacyLocalCredential(home: string): string | undefined {
  try {
    const token = readFileSync(path.join(home, "local-credential"), "utf8").trim();
    return LEGACY_LOCAL_CREDENTIAL_PATTERN.test(token) ? token : undefined;
  } catch {
    return undefined;
  }
}

/** The daemon connection the main process answers remote `paseo host update` requests on. */
export function createRemoteUpdateClient(input: {
  home: string;
  listen: string;
  appVersion: string;
}): RemoteUpdateHostClient {
  const legacyLocalCredential = isOwnerIpcEndpoint(input.listen)
    ? undefined
    : readLegacyLocalCredential(input.home);
  const client = createHostClient(input.listen, {
    clientId: "paseo-desktop-update-host",
    clientType: "cli",
    appVersion: input.appVersion,
    ...(legacyLocalCredential ? { legacyLocalCredential } : {}),
    connectTimeoutMs: 10_000,
    reconnect: { enabled: false },
  });
  return {
    connect: () => client.connect(),
    close: () => client.close(),
    getLastServerInfoMessage: () => client.getLastServerInfoMessage(),
    subscribeConnectionStatus: (listener) => client.subscribeConnectionStatus(listener),
    on: (type, handler) =>
      client.on(type, (message) =>
        handler({
          payload: {
            ...message.payload,
            releaseChannel:
              message.payload.releaseChannel === "beta"
                ? "nightly"
                : message.payload.releaseChannel,
          },
        }),
      ),
    registerDesktopHost: (registration) =>
      client.registerDesktopHost({
        ...registration,
        releaseChannel:
          registration.releaseChannel === "nightly" ? "beta" : registration.releaseChannel,
      }),
    reportDesktopHostUpdate: (report) => client.reportDesktopHostUpdate(report),
  };
}
