import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import pino from "pino";
import { startRelayTransport } from "./relay-transport";

function createMockLogger() {
  const messages: { level: "debug" | "info" | "warn" | "error"; args: unknown[] }[] = [];
  const logger = {
    messages,
    child: () => logger,
    debug: (...args: unknown[]) => messages.push({ level: "debug", args }),
    info: (...args: unknown[]) => messages.push({ level: "info", args }),
    warn: (...args: unknown[]) => messages.push({ level: "warn", args }),
    error: (...args: unknown[]) => messages.push({ level: "error", args }),
  };
  return logger;
}

type TestLogger = ReturnType<typeof createMockLogger>;

function hasLogMessage(logger: TestLogger, level: "info" | "warn", message: string): boolean {
  return logger.messages.some((entry) => {
    return entry.level === level && entry.args.some((arg) => arg === message);
  });
}

class FakeRelayWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 3;

  readyState = FakeRelayWebSocket.CONNECTING;
  sent: Array<string | Uint8Array | ArrayBuffer> = [];
  terminateCalls = 0;
  pingCalls = 0;
  deferSendCompletion = false;
  ignoresClose = false;
  onSend: ((data: string | Uint8Array | ArrayBuffer) => void) | null = null;
  private readonly listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  private readonly pendingSendCallbacks: Array<(error?: Error) => void> = [];

  constructor(readonly url: string) {}

  on(event: string, listener: (...args: unknown[]) => void) {
    const handlers = this.listeners.get(event) ?? [];
    handlers.push(listener);
    this.listeners.set(event, handlers);
  }

  once(event: string, listener: (...args: unknown[]) => void) {
    const wrapped = (...args: unknown[]) => {
      this.off(event, wrapped);
      listener(...args);
    };
    this.on(event, wrapped);
  }

  close(code?: number, reason?: string) {
    if (this.ignoresClose) return;
    this.readyState = FakeRelayWebSocket.CLOSED;
    this.emit("close", code ?? 1000, reason ?? "");
  }

  terminate() {
    this.terminateCalls += 1;
    this.readyState = FakeRelayWebSocket.CLOSED;
    this.emit("close", 1006, "");
  }

  send(data: string | Uint8Array | ArrayBuffer, callback?: (error?: Error) => void) {
    if (this.readyState !== FakeRelayWebSocket.OPEN) {
      throw new Error(`WebSocket not open (readyState=${this.readyState})`);
    }
    this.sent.push(data);
    this.onSend?.(data);
    if (!callback) return;
    if (this.deferSendCompletion) {
      this.pendingSendCallbacks.push(callback);
      return;
    }
    callback();
  }

  completeNextSend() {
    this.pendingSendCallbacks.shift()?.();
  }

  ping() {
    if (this.readyState !== FakeRelayWebSocket.OPEN) {
      throw new Error(`WebSocket not open (readyState=${this.readyState})`);
    }
    this.pingCalls += 1;
  }

  fail(error: Error) {
    this.emit("error", error);
    this.close(1006);
  }

  open() {
    this.readyState = FakeRelayWebSocket.OPEN;
    this.emit("open");
  }

  message(data: unknown, isBinary = data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
    this.emit("message", data, isBinary);
  }

  pong() {
    this.emit("pong");
  }

  private off(event: string, listener: (...args: unknown[]) => void) {
    const handlers = this.listeners.get(event) ?? [];
    this.listeners.set(
      event,
      handlers.filter((handler) => handler !== listener),
    );
  }

  private emit(event: string, ...args: unknown[]) {
    const handlers = this.listeners.get(event) ?? [];
    for (const handler of handlers.slice()) {
      handler(...args);
    }
  }
}

function createFakeWebSockets() {
  const sockets: FakeRelayWebSocket[] = [];
  return {
    sockets,
    createWebSocket(url: string) {
      const socket = new FakeRelayWebSocket(url);
      sockets.push(socket);
      return socket;
    },
  };
}

describe("relay-transport control lifecycle", () => {
  const controllers: Array<{ stop: () => Promise<void> }> = [];
  let relay: ReturnType<typeof createFakeWebSockets>;
  let attached: unknown[];

  beforeEach(() => {
    relay = createFakeWebSockets();
    attached = [];
  });

  afterEach(async () => {
    await Promise.all(controllers.map((controller) => controller.stop()));
    controllers.length = 0;
    vi.useRealTimers();
  });

  test("logs relay_control_connected only after first valid control message", () => {
    const logger = createMockLogger();
    const controller = startRelayTransport({
      logger: logger as unknown as pino.Logger,
      attachSocket: async () => {},
      relayEndpoint: "relay.paseo.sh:443",
      relayUseTls: true,
      serverId: "srv_test",
      createWebSocket: relay.createWebSocket,
    });
    controllers.push(controller);

    const control = relay.sockets[0];
    expect(control).toBeDefined();

    control.open();
    expect(hasLogMessage(logger, "info", "relay_control_connected")).toBe(false);
    expect(control.pingCalls).toBeGreaterThan(0);

    control.message(JSON.stringify({ type: "sync", connectionIds: [] }));
    expect(hasLogMessage(logger, "info", "relay_control_connected")).toBe(true);
  });

  test("terminates and reconnects when control socket opens but never becomes ready", () => {
    vi.useFakeTimers();
    const logger = createMockLogger();
    const controller = startRelayTransport({
      logger: logger as unknown as pino.Logger,
      attachSocket: async () => {},
      relayEndpoint: "relay.paseo.sh:443",
      relayUseTls: true,
      serverId: "srv_test",
      createWebSocket: relay.createWebSocket,
    });
    controllers.push(controller);

    const firstControl = relay.sockets[0];
    firstControl.open();

    vi.advanceTimersByTime(8_000);
    expect(hasLogMessage(logger, "warn", "relay_control_ready_timeout_terminating")).toBe(true);
    expect(firstControl.terminateCalls).toBe(1);

    vi.advanceTimersByTime(1_000);
    expect(relay.sockets.length).toBeGreaterThanOrEqual(2);
  });

  test("terminates stale control sockets in under one minute", () => {
    vi.useFakeTimers();
    const logger = createMockLogger();
    const controller = startRelayTransport({
      logger: logger as unknown as pino.Logger,
      attachSocket: async () => {},
      relayEndpoint: "relay.paseo.sh:443",
      relayUseTls: true,
      serverId: "srv_test",
      createWebSocket: relay.createWebSocket,
    });
    controllers.push(controller);

    const control = relay.sockets[0];
    control.open();
    control.message(JSON.stringify({ type: "sync", connectionIds: [] }));
    logger.messages.length = 0;

    vi.advanceTimersByTime(40_000);
    expect(hasLogMessage(logger, "warn", "relay_control_stale_terminating")).toBe(true);
    expect(control.terminateCalls).toBe(1);
  });

  test("passes stable relay external session metadata when attaching data socket", async () => {
    const logger = createMockLogger();
    const attachedSockets: unknown[] = [];
    const attachedMetadata: unknown[] = [];
    const attachSocket = async (socket: unknown, metadata: unknown) => {
      attachedSockets.push(socket);
      attachedMetadata.push(metadata);
    };
    const controller = startRelayTransport({
      logger: logger as unknown as pino.Logger,
      attachSocket,
      relayEndpoint: "relay.paseo.sh:443",
      relayUseTls: true,
      serverId: "srv_test",
      createWebSocket: relay.createWebSocket,
    });
    controllers.push(controller);

    const control = relay.sockets[0];
    control.open();
    control.message(JSON.stringify({ type: "sync", connectionIds: [] }));
    control.message(JSON.stringify({ type: "connected", connectionId: "clt_test" }));

    const dataSocket = relay.sockets[1];
    expect(dataSocket).toBeDefined();
    dataSocket.open();

    await Promise.resolve();

    expect(attachedSockets).toEqual([dataSocket]);
    expect(attachedMetadata).toEqual([
      {
        transport: "relay",
        externalSessionKey: "session:clt_test",
        relayConnectionId: "clt_test",
      },
    ]);
  });

  test("uses relayUseTls for control and data socket URLs", () => {
    const logger = createMockLogger();
    const controller = startRelayTransport({
      logger: logger as unknown as pino.Logger,
      attachSocket: async () => {},
      relayEndpoint: "[::1]:443",
      relayUseTls: true,
      serverId: "srv_test",
      createWebSocket: relay.createWebSocket,
    });
    controllers.push(controller);

    const control = relay.sockets[0];
    control.open();
    control.message(JSON.stringify({ type: "sync", connectionIds: [] }));
    control.message(JSON.stringify({ type: "connected", connectionId: "clt_test" }));

    expect(relay.sockets[0]?.url).toMatch(/^wss:\/\/\[::1\]\/ws\?/);
    expect(relay.sockets[1]?.url).toMatch(/^wss:\/\/\[::1\]\/ws\?/);
  });
  test("replaces a closing data socket on resync without restarting the daemon", async () => {
    const attachSocket = vi.fn(async () => {});
    const controller = startRelayTransport({
      logger: createMockLogger() as unknown as pino.Logger,
      attachSocket,
      relayEndpoint: "relay.example.test:443",
      relayUseTls: true,
      serverId: "srv_test",
      createWebSocket: relay.createWebSocket,
    });
    controllers.push(controller);
    const control = relay.sockets[0];
    control.open();
    control.message(JSON.stringify({ type: "sync", connectionIds: ["client-1"] }));
    const oldData = relay.sockets[1];
    oldData.open();
    oldData.readyState = 2; // no close callback: the map still contains the old socket
    control.message(JSON.stringify({ type: "sync", connectionIds: ["client-1"] }));
    expect(relay.sockets).toHaveLength(3);
    const replacement = relay.sockets[2];
    replacement.open();
    oldData.close(); // late callback must not remove the replacement
    control.message(JSON.stringify({ type: "connected", connectionId: "client-1" }));
    expect(relay.sockets).toHaveLength(3);
    expect(attachSocket).toHaveBeenCalledTimes(2);
    expect(control.terminateCalls).toBe(0);
  });

  function startRecoveryTest(attachSocket = vi.fn(async () => {})) {
    const logger = createMockLogger();
    const controller = startRelayTransport({
      logger: logger as unknown as pino.Logger,
      attachSocket,
      relayEndpoint: "relay.example.test:443",
      relayUseTls: true,
      serverId: "srv_test",
      createWebSocket: relay.createWebSocket,
    });
    controllers.push(controller);
    const control = relay.sockets[0];
    control.open();
    control.message(JSON.stringify({ type: "sync", connectionIds: ["client-1"] }));
    return { control, data: relay.sockets[1], controller, attachSocket, logger };
  }

  test("does not reset healthy data sockets on duplicate sync or control reconnection", async () => {
    vi.useFakeTimers();
    const { control, data } = startRecoveryTest();
    data.open();
    await Promise.resolve();
    control.message(JSON.stringify({ type: "sync", connectionIds: ["client-1"] }));
    expect(relay.sockets).toHaveLength(2);
    control.close(1006);
    vi.advanceTimersByTime(1_000);
    const newControl = relay.sockets[2];
    newControl.open();
    newControl.message(JSON.stringify({ type: "sync", connectionIds: ["client-1"] }));
    expect(relay.sockets).toHaveLength(3);
    expect(data.terminateCalls).toBe(0);
  });

  test("prunes sockets absent from authoritative sync", () => {
    const { control, data } = startRecoveryTest();
    data.open();
    control.message(JSON.stringify({ type: "sync", connectionIds: [] }));
    expect(data.terminateCalls).toBe(1);
    expect(control.terminateCalls).toBe(0);
  });

  test("retries failed attachment while wanted, but stops retrying a disconnected client", () => {
    vi.useFakeTimers();
    const { control, data } = startRecoveryTest();
    data.close(1006);
    vi.advanceTimersByTime(1_000);
    expect(relay.sockets).toHaveLength(3);
    relay.sockets[2].close(1006);
    control.message(JSON.stringify({ type: "disconnected", connectionId: "client-1" }));
    vi.advanceTimersByTime(3_000);
    expect(relay.sockets).toHaveLength(3);
  });

  test("a late open after stop cannot attach a socket or schedule timers", async () => {
    vi.useFakeTimers();
    const { controller, data, attachSocket } = startRecoveryTest();
    await controller.stop();
    data.open();
    vi.advanceTimersByTime(120_000);
    expect(attachSocket).not.toHaveBeenCalled();
    expect(relay.sockets).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  test("edge protocol pongs cannot hide an unresponsive control handler", async () => {
    vi.useFakeTimers();
    const { control, data, logger } = startRecoveryTest();
    data.open();
    await Promise.resolve();
    for (let i = 0; i < 5; i++) {
      control.pong();
      data.message("client application heartbeat");
      vi.advanceTimersByTime(10_000);
    }
    expect(control.sent).toContain(JSON.stringify({ type: "ping" }));
    expect(control.terminateCalls).toBe(1);
    expect(hasLogMessage(logger, "warn", "relay_control_application_timeout_terminating")).toBe(
      true,
    );
    expect(data.terminateCalls).toBe(0);
  });

  test("recovers a silent OPEN data socket without resetting a healthy control", async () => {
    vi.useFakeTimers();
    const { control, data, logger } = startRecoveryTest();
    data.open();
    await Promise.resolve();
    for (let i = 0; i < 5; i++) {
      control.message(JSON.stringify({ type: "pong" }));
      vi.advanceTimersByTime(10_000);
    }
    expect(data.terminateCalls).toBe(1);
    expect(control.terminateCalls).toBe(0);
    expect(hasLogMessage(logger, "warn", "relay_data_stale_terminating")).toBe(true);
    vi.advanceTimersByTime(1_000);
    expect(relay.sockets).toHaveLength(3);
  });

  test("an attachment rejection is contained and retried, not an unhandled rejection", async () => {
    vi.useFakeTimers();
    const attachSocket = vi.fn(async () => {
      throw new Error("attachment failed");
    });
    const { data } = startRecoveryTest(attachSocket);
    data.open();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(data.terminateCalls).toBe(1);
    expect(relay.sockets).toHaveLength(3);
  });

  test("never logs raw relay URLs on timeouts or disconnects", () => {
    vi.useFakeTimers();
    const logger = createMockLogger();
    const controller = startRelayTransport({
      logger: logger as unknown as pino.Logger,
      attachSocket: async () => {},
      relayEndpoint: "relay.paseo.sh:443",
      relayUseTls: true,
      serverId: "srv_secret_slot",
      createWebSocket: relay.createWebSocket,
    });
    controllers.push(controller);

    const firstControl = relay.sockets[0];
    firstControl.open();
    vi.advanceTimersByTime(8_000);

    vi.advanceTimersByTime(1_000);
    const secondControl = relay.sockets[1];
    secondControl.open();
    secondControl.message(JSON.stringify({ type: "sync", connectionIds: [] }));
    secondControl.message(JSON.stringify({ type: "connected", connectionId: "clt_test" }));
    const dataSocket = relay.sockets[2];
    dataSocket.open();
    dataSocket.close(1006, "dropped");

    vi.advanceTimersByTime(40_000);

    const serializedLogs = JSON.stringify(logger.messages);
    expect(serializedLogs).not.toContain("wss://");
    expect(serializedLogs).not.toContain("srv_secret_slot");
    expect(serializedLogs).not.toContain('"url"');
  });

  function startTransport() {
    const controller = startRelayTransport({
      logger: createMockLogger() as unknown as pino.Logger,
      attachSocket: async (socket) => {
        attached.push(socket);
      },
      relayEndpoint: "relay.example.test:443",
      relayUseTls: true,
      serverId: "srv_test",
      createWebSocket: relay.createWebSocket,
    });
    controllers.push(controller);
    return controller;
  }

  test("reports connecting, connected, reconnecting, then connected again", () => {
    vi.useFakeTimers();
    const controller = startTransport();
    expect(controller.status()).toEqual({ state: "connecting", lastError: null });

    const first = relay.sockets[0];
    first.open();
    expect(controller.status().state).toBe("connecting");
    first.message(JSON.stringify({ type: "sync", connectionIds: [] }));
    expect(controller.status()).toEqual({ state: "connected", lastError: null });

    first.close(1012, "Restarting");
    expect(controller.status()).toEqual({
      state: "reconnecting",
      lastError: "Relay closed the connection: Restarting (1012)",
    });

    vi.advanceTimersByTime(1_000);
    const second = relay.sockets[1];
    second.open();
    second.message(JSON.stringify({ type: "sync", connectionIds: [] }));
    expect(controller.status()).toEqual({ state: "connected", lastError: null });
  });

  test("reports why a relay cannot be reached", () => {
    vi.useFakeTimers();
    const controller = startTransport();

    relay.sockets[0].fail(new Error("connect ECONNREFUSED 127.0.0.1:9"));

    expect(controller.status()).toEqual({
      state: "error",
      lastError: "connect ECONNREFUSED 127.0.0.1:9",
    });
  });

  test("stopping cuts off a client connection that is still opening and leaves no timer", async () => {
    vi.useFakeTimers();
    const controller = startTransport();
    const control = relay.sockets[0];
    control.open();
    control.message(JSON.stringify({ type: "sync", connectionIds: ["clt_test"] }));
    const opening = relay.sockets[1];

    await controller.stop();

    expect(opening.terminateCalls).toBe(1);
    expect(control.readyState).toBe(FakeRelayWebSocket.CLOSED);
    expect(vi.getTimerCount()).toBe(0);
    opening.open();
    expect(attached).toEqual([]);
  });

  test("stopping cuts off a relay that does not answer the close", async () => {
    vi.useFakeTimers();
    const controller = startTransport();
    const control = relay.sockets[0];
    control.open();
    control.ignoresClose = true;

    const stopped = controller.stop();
    expect(control.terminateCalls).toBe(0);
    await vi.advanceTimersByTimeAsync(1_000);
    await stopped;

    expect(control.terminateCalls).toBe(1);
  });
});
