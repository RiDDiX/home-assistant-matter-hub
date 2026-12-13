import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type BridgeData,
  BridgeStatus,
} from "@home-assistant-matter-hub/common";
import {
  Environment,
  type Logger,
  Observable,
  VariableService,
} from "@matter/general";
import { InteractionServer } from "@matter/main/node";
import { MessageType } from "@matter/main/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AggregatorEndpoint } from "../../matter/endpoints/aggregator-endpoint.js";
import { BridgeServerNode } from "../../matter/endpoints/bridge-server-node.js";
import { diagnosticEventBus } from "../diagnostics/diagnostic-event-bus.js";
import { Bridge } from "./bridge.js";
import { BridgeDataProvider } from "./bridge-data-provider.js";
import { DEFAULT_SESSION_MAX_AGE_HOURS } from "./session-rotation.js";
import { SessionSupervisor } from "./session-supervisor.js";

// With no configured max age both bridge types keep rotation off (#287).
// Server mode passes DEFAULT_SESSION_MAX_AGE_HOURS, the aggregator 0.

function supervisor(
  defaultHours: number,
  sessionMaxAgeHours?: number,
  env = {} as Environment,
) {
  const warn = vi.fn();
  const sup = new SessionSupervisor(
    { debug() {}, info() {}, warn, error() {} } as unknown as Logger,
    { env },
    {
      id: "b",
      featureFlags: {},
      sessionMaxAgeHours,
    } as unknown as BridgeDataProvider,
    () => ({ id: "b", name: "b" }),
    defaultHours,
  );
  const read = () =>
    (
      sup as unknown as { readSessionMaxAgeHours(): number }
    ).readSessionMaxAgeHours();
  return { sup, read, warn };
}

describe("SessionSupervisor rotation default", () => {
  afterEach(() => {
    delete process.env.HAMH_MATTER_SESSION_MAX_AGE_HOURS;
  });

  it("aggregator bridge: unset env keeps rotation off", () => {
    delete process.env.HAMH_MATTER_SESSION_MAX_AGE_HOURS;
    expect(supervisor(0).read()).toBe(0);
  });

  it("server mode: unset env keeps rotation off too", () => {
    delete process.env.HAMH_MATTER_SESSION_MAX_AGE_HOURS;
    expect(supervisor(DEFAULT_SESSION_MAX_AGE_HOURS).read()).toBe(0);
  });

  it("garbage env warns and keeps rotation off", () => {
    process.env.HAMH_MATTER_SESSION_MAX_AGE_HOURS = "nope";
    const { read, warn } = supervisor(DEFAULT_SESSION_MAX_AGE_HOURS);
    expect(read()).toBe(0);
    expect(warn.mock.calls[0][0]).toContain("disabling session rotation");
  });

  it("a configured value or the env var still turns it on", () => {
    process.env.HAMH_MATTER_SESSION_MAX_AGE_HOURS = "nope";
    expect(supervisor(0, 12).read()).toBe(12);
    expect(supervisor(DEFAULT_SESSION_MAX_AGE_HOURS, 0).read()).toBe(0);
    process.env.HAMH_MATTER_SESSION_MAX_AGE_HOURS = "6";
    expect(supervisor(DEFAULT_SESSION_MAX_AGE_HOURS).read()).toBe(6);
  });
});

describe("SessionSupervisor graceful close", () => {
  // Real initiateClose runs the shutdown logic before it may defer the close.
  function fakeSession() {
    const order: string[] = [];
    return {
      order,
      id: 7,
      peerNodeId: 1n,
      isClosing: false,
      subscriptions: { size: 2 },
      closeSubscriptions: vi.fn(async (_flush?: boolean) => {
        order.push("subs");
        return 2;
      }),
      initiateClose: vi.fn(async (logic?: () => Promise<void>) => {
        await logic?.();
        order.push("close");
      }),
      initiateForceClose: vi.fn(async () => {}),
    };
  }

  function withSession(s: ReturnType<typeof fakeSession>) {
    const env = { get: () => ({ sessions: [s] }) } as unknown as Environment;
    return supervisor(0, 1, env).sup as unknown as {
      sessionStartedAt: Map<number, number>;
      maxSessionAgeMs: number;
      rotateAgedSessions(): void;
      closeActiveSessions(): Promise<void>;
    };
  }

  it("age rotation flushes and closes subscriptions before the session", async () => {
    const s = fakeSession();
    const sup = withSession(s);
    sup.maxSessionAgeMs = 60_000;
    sup.sessionStartedAt.set(s.id, Date.now() - 120_000);
    sup.rotateAgedSessions();
    await vi.waitFor(() => expect(s.order).toEqual(["subs", "close"]));
    expect(s.closeSubscriptions).toHaveBeenCalledWith(true);
    expect(s.initiateForceClose).not.toHaveBeenCalled();
  });

  it("shutdown close does the same", async () => {
    const s = fakeSession();
    await withSession(s).closeActiveSessions();
    expect(s.order).toEqual(["subs", "close"]);
    expect(s.closeSubscriptions).toHaveBeenCalledWith(true);
  });
});

describe("SessionSupervisor stale session re-arm", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("re-arming the same session keeps one timer", async () => {
    vi.useFakeTimers();
    const s = {
      id: 9,
      peerNodeId: 1n,
      isClosing: false,
      isPeerActive: false,
      timestamp: Date.now(),
      subscriptions: { size: 0 },
      initiateClose: vi.fn(async () => {}),
      initiateForceClose: vi.fn(async () => {}),
    };
    const env = { get: () => ({ sessions: [s] }) } as unknown as Environment;
    const sup = supervisor(0, 0, env).sup as unknown as {
      closeStaleSession(id: number): void;
    };
    sup.closeStaleSession(s.id);
    sup.closeStaleSession(s.id);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(s.initiateClose).toHaveBeenCalledTimes(1);
  });
});

describe("SessionSupervisor force close fallback", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function failingSession() {
    return {
      id: 11,
      peerNodeId: 1n,
      isClosing: false,
      isPeerActive: false,
      timestamp: Date.now(),
      subscriptions: { size: 0 },
      closeSubscriptions: vi.fn(async () => 0),
      initiateClose: vi.fn().mockRejectedValue(new Error("x")),
      initiateForceClose: vi.fn(async () => {}),
    };
  }

  async function run(drive: (s: ReturnType<typeof failingSession>) => void) {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      vi.useFakeTimers();
      const s = failingSession();
      drive(s);
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(s.initiateClose).toHaveBeenCalledTimes(1);
      expect(s.initiateForceClose).toHaveBeenCalledTimes(1);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  }

  const sup = (s: ReturnType<typeof failingSession>) =>
    supervisor(0, 1, {
      get: () => ({ sessions: [s] }),
    } as unknown as Environment).sup as unknown as {
      closeStaleSession(id: number): void;
      closeDeadSessions(): void;
      sessionStartedAt: Map<number, number>;
      maxSessionAgeMs: number;
      rotateAgedSessions(): void;
    };

  it("a stale session whose close fails is forced", () =>
    run((s) => sup(s).closeStaleSession(s.id)));

  it("a dead session whose close fails is forced", () =>
    run((s) => sup(s).closeDeadSessions()));

  it("a rotated session whose close fails is forced", () =>
    run((s) => {
      s.subscriptions.size = 1;
      const r = sup(s);
      r.maxSessionAgeMs = 60_000;
      r.sessionStartedAt.set(s.id, Date.now() - 120_000);
      r.rotateAgedSessions();
    }));
});

describe("SessionSupervisor handlers", () => {
  // matter.js observers rethrow, a throwing handler breaks the session add
  it("a failing handler never throws into the emitter, later events still run", () => {
    const sessions = Object.assign([] as object[], {
      added: Observable<[never]>(),
      deleted: Observable<[never]>(),
    });
    const sessionManager = {
      sessions,
      subscriptionsChanged: Observable<[never]>(),
    };
    const env = {
      has: () => false,
      get: (type: { name?: string }) =>
        type?.name === "InteractionServer"
          ? { onNewExchange() {} }
          : sessionManager,
    } as unknown as Environment;
    let fail = true;
    const bridgeInfo = vi.fn(() => {
      if (fail) throw new Error("boom");
      return { id: "b", name: "b" };
    });
    const warn = vi.fn();
    const sup = new SessionSupervisor(
      { debug() {}, info() {}, warn, error() {} } as unknown as Logger,
      { env },
      { id: "b", featureFlags: {} } as unknown as BridgeDataProvider,
      bridgeInfo,
      0,
    );
    (
      sup as unknown as { wireSessionDiagnostics(): void }
    ).wireSessionDiagnostics();
    const session = (id: number) =>
      ({
        id,
        peerNodeId: 1n,
        fabric: { fabricIndex: 1 },
        isClosing: false,
        subscriptions: Object.assign(new Set([{ subscriptionId: 1 }]), {
          added: Observable(),
          deleted: Observable(),
        }),
      }) as never;
    const opened = vi.spyOn(diagnosticEventBus, "emit");
    try {
      const s1 = session(1);
      sessions.push(s1);
      expect(() => sessions.added.emit(s1)).not.toThrow();
      expect(() => sessionManager.subscriptionsChanged.emit(s1)).not.toThrow();
      sessions.splice(0);
      expect(() => sessions.deleted.emit(s1)).not.toThrow();
      const failed = warn.mock.calls.filter(([m]) => /failed:$/.test(m));
      expect(failed).toHaveLength(3);

      fail = false;
      bridgeInfo.mockClear();
      const s2 = session(2);
      sessions.push(s2);
      sessions.added.emit(s2);
      expect(bridgeInfo).toHaveBeenCalledTimes(1);
      expect(opened).toHaveBeenCalledWith(
        "session_opened",
        expect.any(String),
        expect.objectContaining({ bridgeId: "b" }),
      );
      sessionManager.subscriptionsChanged.emit(s2);
      expect(bridgeInfo).toHaveBeenCalledTimes(2);
    } finally {
      opened.mockRestore();
      sup.stop();
    }
  });
});

describe("SessionSupervisor across the bridge start", () => {
  let dir: string | undefined;
  let bridge: Bridge | undefined;
  let node: BridgeServerNode | undefined;

  afterEach(async () => {
    await bridge?.stop().catch(() => {});
    await node?.close().catch(() => {});
    if (dir) rmSync(dir, { recursive: true, force: true });
    bridge = node = dir = undefined;
  });

  // the node takes traffic before server.start() resolves (#487)
  it("watches a Subscribe that arrives while the node goes online", async () => {
    dir = mkdtempSync(join(tmpdir(), "hamh-sup-start-"));
    const env = new Environment("test", Environment.default);
    env.get(VariableService).set("storage.path", dir);
    const dataProvider = new BridgeDataProvider({
      id: "sup-start",
      name: "s",
      port: 0,
      filter: { include: [], exclude: [], includeMode: "any" },
      basicInformation: {
        vendorId: 0xfff1,
        vendorName: "t",
        productId: 0x8000,
        productName: "t",
        productLabel: "t",
        hardwareVersion: 1,
        softwareVersion: 1,
      },
    } as unknown as BridgeData);
    const aggregator = new AggregatorEndpoint("aggregator");
    // biome-ignore lint/suspicious/noExplicitAny: env valid at runtime
    node = new BridgeServerNode(env as any, dataProvider, aggregator);
    await node.construction.ready;
    const log = { debug() {}, debugCtx() {}, info() {}, warn() {}, error() {} };
    const sessions = new SessionSupervisor(
      log as unknown as Logger,
      node,
      dataProvider,
      () => ({ id: "sup-start", name: "s" }),
      0,
    );
    const start = node.start.bind(node);
    const server = node;
    vi.spyOn(node, "start").mockImplementation(async () => {
      await start();
      // a fake exchange, the real handler behind the wrapper rejects it
      await Promise.resolve(
        server.env.get(InteractionServer).onNewExchange(
          { session: { id: 4711 } } as never,
          {
            payloadHeader: { messageType: MessageType.SubscribeRequest },
          } as never,
        ),
      ).catch(() => {});
    });
    const noop = async () => {};
    const b = Object.create(Bridge.prototype);
    Object.assign(b, {
      log,
      dataProvider,
      server: node,
      status: { code: BridgeStatus.Stopped },
      lastSyncedStates: new Map(),
      autoForceSyncTimer: null,
      sessions,
      endpointManager: {
        root: aggregator,
        devices: [],
        refreshDevices: noop,
        startObserving: noop,
        stopObserving() {},
        startPlugins: noop,
        stopPlugins: noop,
      },
    });
    bridge = b as Bridge;

    await bridge.start();

    expect(bridge.data.status).toBe(BridgeStatus.Running);
    const timers = (
      sessions as unknown as { staleSessionTimers: Map<number, unknown> }
    ).staleSessionTimers;
    expect(timers.has(4711)).toBe(true);
  });
});
