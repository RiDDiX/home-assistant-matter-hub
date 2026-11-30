import { Time } from "@matter/general";
import { MessageType } from "@matter/main/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BridgeDataProvider } from "./bridge-data-provider.js";
import { ignoredControllers, pairingGraces } from "./ignored-controllers.js";
import { SessionSupervisor } from "./session-supervisor.js";

// #565: the bridge turns away chosen controllers of a fabric, an older Echo
// for example, while the other controllers of the same fabric keep working.

type Handler = (session: never) => void;

// compressed fabric ids, as matter.js holds them
const ALEXA = BigInt("0xa5304e53616f4273");
const OTHER = BigInt("0x0b0b0b0b0b0b0b0b");
const OLD_ECHO = BigInt("0x0123456789abcdef");
const NEW_ECHO = BigInt("0x0fedcba987654321");
const IGNORE_OLD_ECHO = {
  compressedFabricId: "a5304e53616f4273",
  nodeId: OLD_ECHO.toString(),
  label: "Old Echo",
};
// a controller of another fabric that is ignored too
const IGNORE_OTHER = {
  compressedFabricId: "0b0b0b0b0b0b0b0b",
  nodeId: "7",
};

function fakeSession(
  id: number,
  peerNodeId: bigint,
  ip = "192.168.1.46",
  globalId = ALEXA,
) {
  const session = {
    id,
    peerNodeId,
    subscriptions: {
      size: 0,
      [Symbol.iterator]: () => [][Symbol.iterator](),
    },
    isClosing: false,
    timestamp: Time.nowUs,
    isPeerActive: false,
    fabric: { fabricIndex: globalId === ALEXA ? 1 : 2, globalId },
    channel: { networkAddress: { ip, port: 5541 } },
    initiateClose: vi.fn(async (logic?: () => Promise<void>) => {
      session.isClosing = true;
      await logic?.();
    }),
    initiateForceClose: vi.fn(async () => {
      session.isClosing = true;
    }),
    closeSubscriptions: vi.fn(async () => 0),
  };
  return session;
}
type FakeSession = ReturnType<typeof fakeSession>;

// The FailsafeContext of a pairing, or of a NOC update on an existing fabric.
function fakeFailsafe(globalId: bigint, forUpdateNoc = false) {
  const commissioned: Array<() => void> = [];
  return {
    fabricIndex: 3,
    forUpdateNoc,
    associatedFabric: { globalId },
    commissioned: { on: (fn: () => void) => commissioned.push(fn) },
    emitCommissioned: () => {
      for (const fn of commissioned) fn();
    },
  };
}
type FakeFailsafe = ReturnType<typeof fakeFailsafe>;

// every supervisor a test made, stopped after it so no failsafe or pairing
// trace leaks into the next test
const made: SessionSupervisor[] = [];

function makeSupervisor(
  sessions: FakeSession[],
  { imServerAtStart = true } = {},
) {
  const handlers: { added?: Handler; deleted?: Handler } = {};
  const event = (name: keyof typeof handlers) => ({
    on: (fn: Handler) => {
      handlers[name] = fn;
    },
    off: () => {},
  });
  const imOriginal = vi.fn(async (_e: unknown, _m: unknown) => {});
  let interactionServer = imServerAtStart
    ? { onNewExchange: imOriginal }
    : undefined;
  let imServerAdded: ((is: unknown) => void) | undefined;
  // the node installs its InteractionServer during server.start()
  const installImServer = () => {
    interactionServer = { onNewExchange: imOriginal };
    imServerAdded?.(interactionServer);
  };
  const list = Object.assign(sessions, {
    added: event("added"),
    deleted: event("deleted"),
  });
  const sessionManager = {
    sessions: list,
    subscriptionsChanged: { on: () => {}, off: () => {} },
  };
  const failsafe: {
    context?: FakeFailsafe;
    added?: (context: FakeFailsafe) => void;
    deleted?: () => void;
  } = {};
  const isFailsafe = (type: { name?: string }) =>
    type?.name === "FailsafeContext";
  const env = {
    has: (type: { name?: string }) =>
      isFailsafe(type) && failsafe.context !== undefined,
    maybeGet: (type: { name?: string }) =>
      isFailsafe(type) ? failsafe.context : undefined,
    eventsFor: (type: { name?: string }) =>
      type?.name === "InteractionServer"
        ? {
            added: {
              on: (fn: (is: unknown) => void) => {
                imServerAdded = fn;
              },
              off: () => {},
            },
          }
        : {
            added: {
              on: (fn: (context: FakeFailsafe) => void) => {
                failsafe.added = fn;
              },
              off: () => {},
            },
            deleted: {
              on: (fn: () => void) => {
                failsafe.deleted = fn;
              },
              off: () => {},
            },
          },
    get: (type: { name?: string }) => {
      if (type?.name === "InteractionServer") {
        if (!interactionServer) throw new Error("not installed");
        return interactionServer;
      }
      return type?.name === "FabricManager"
        ? { events: { added: { on: () => {}, off: () => {} } } }
        : sessionManager;
    },
  };
  const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const sup = new SessionSupervisor(
    log as never,
    { env } as never,
    { id: "b", featureFlags: {} } as unknown as BridgeDataProvider,
    () => ({ id: "b", name: "b" }),
    0,
  );
  made.push(sup);
  const internals = sup as unknown as {
    wireSessionDiagnostics(): void;
    watchIgnoreList(): void;
    armPairingGraceTimer(): void;
    wirePairingTrace(): void;
    ignoreListUnsubscribe?: () => void;
    stopped: boolean;
  };
  // what start() wires, without the rotation, wedge and mDNS timers
  const wire = () => {
    internals.stopped = false;
    internals.wireSessionDiagnostics();
    internals.watchIgnoreList();
    internals.armPairingGraceTimer();
    internals.wirePairingTrace();
  };
  wire();
  const exchange = (session: FakeSession) => ({
    session,
    close: vi.fn(async () => {}),
  });
  const imRequest = (
    ex: ReturnType<typeof exchange>,
    messageType = MessageType.SubscribeRequest,
  ) =>
    interactionServer?.onNewExchange(
      ex as never,
      { payloadHeader: { messageType } } as never,
    );
  const open = async (s: FakeSession) => {
    list.push(s);
    handlers.added?.(s as never);
    // the close runs after the matter.js observers
    await Promise.resolve();
  };
  const armFailsafe = (context: FakeFailsafe) => {
    failsafe.context = context;
    failsafe.added?.(context);
  };
  // CommissioningComplete commits the fabric, then the context closes
  const commission = async () => {
    failsafe.context?.emitCommissioned();
    failsafe.context = undefined;
    failsafe.deleted?.();
    await Promise.resolve();
  };
  // expiry or ArmFailSafe(0): the context closes without a commit
  const expire = async () => {
    failsafe.context = undefined;
    failsafe.deleted?.();
    await Promise.resolve();
  };
  const notices = () =>
    log.info.mock.calls
      .map((c) => String(c[0]))
      .filter((m) => m.startsWith("Ignored controller"));
  return {
    sup,
    internals,
    wire,
    handlers,
    list,
    log,
    imOriginal,
    exchange,
    imRequest,
    installImServer,
    open,
    armFailsafe,
    commission,
    expire,
    notices,
  };
}

let unsubscribe: (() => void) | undefined;

beforeEach(() => {
  ignoredControllers.set([IGNORE_OLD_ECHO]);
});

afterEach(() => {
  for (const sup of made.splice(0)) sup.stop();
  unsubscribe?.();
  unsubscribe = undefined;
  ignoredControllers.set([]);
  pairingGraces.clear();
  vi.useRealTimers();
});

describe("ignored controllers (#565)", () => {
  // matter.js observers rethrow, a throwing handler breaks pairing
  it("a failing pairing handler never throws into the failsafe emitters", async () => {
    const m = makeSupervisor([]);
    unsubscribe = m.internals.ignoreListUnsubscribe;
    const internals = m.sup as unknown as {
      startPairingGrace(fabric: string): void;
      holdPairingTrace(hold: boolean): void;
    };
    const boom = () => {
      throw new Error("boom");
    };
    vi.spyOn(internals, "startPairingGrace").mockImplementation(boom);
    const hold = vi
      .spyOn(internals, "holdPairingTrace")
      .mockImplementation((on) => {
        if (!on) boom();
      });

    m.armFailsafe(fakeFailsafe(ALEXA));
    await expect(m.commission()).resolves.toBeUndefined();
    hold.mockImplementation(boom);
    expect(() => m.armFailsafe(fakeFailsafe(ALEXA))).not.toThrow();

    const warned = m.log.warn.mock.calls.map((c) => String(c[0]));
    expect(warned).toEqual([
      "Commissioning grace failed:",
      "Failsafe end handling failed:",
      "Failsafe start handling failed:",
    ]);
    // stop() releases the pairing trace too
    hold.mockRestore();
  });

  it("closes an ignored controller's exchange on an InteractionServer installed after start", async () => {
    const m = makeSupervisor([], { imServerAtStart: false });
    unsubscribe = m.internals.ignoreListUnsubscribe;
    m.installImServer();
    const oldEcho = fakeSession(1, OLD_ECHO);
    const ex = m.exchange(oldEcho);

    await m.imRequest(ex, MessageType.SubscribeRequest);

    expect(ex.close).toHaveBeenCalled();
    expect(m.imOriginal).not.toHaveBeenCalled();
    expect(oldEcho.initiateForceClose).toHaveBeenCalledTimes(1);
    await m.imRequest(m.exchange(fakeSession(2, NEW_ECHO)));
    expect(m.imOriginal).toHaveBeenCalledTimes(1);
  });

  it("closes a new session of an ignored controller, keeps the others", async () => {
    const m = makeSupervisor([]);
    unsubscribe = m.internals.ignoreListUnsubscribe;
    const oldEcho = fakeSession(1, OLD_ECHO);
    const newEcho = fakeSession(2, NEW_ECHO, "192.168.1.50");

    await m.open(oldEcho);
    await m.open(newEcho);

    // silent, like a firewall: no CloseSession for the controller to react to
    expect(oldEcho.initiateForceClose).toHaveBeenCalledTimes(1);
    expect(oldEcho.initiateClose).not.toHaveBeenCalled();
    expect(newEcho.initiateForceClose).not.toHaveBeenCalled();
    const opened = m.log.info.mock.calls.map((c) => String(c[0]));
    expect(opened.some((l) => l.startsWith("Session opened: id=1"))).toBe(
      false,
    );
    expect(opened.some((l) => l.startsWith("Session opened: id=2"))).toBe(true);
    expect(m.notices()).toEqual([
      `Ignored controller (peer ${OLD_ECHO}, fabric 1 at 192.168.1.46): closing session 1`,
    ]);
  });

  it("serves no request on a session of an ignored controller", async () => {
    // a session whose handshake still runs never passed the added hook
    const m = makeSupervisor([]);
    unsubscribe = m.internals.ignoreListUnsubscribe;
    const oldEcho = fakeSession(1, OLD_ECHO);
    const ex = m.exchange(oldEcho);

    await m.imRequest(ex, MessageType.SubscribeRequest);
    await m.imRequest(m.exchange(oldEcho), MessageType.InvokeRequest);

    expect(m.imOriginal).not.toHaveBeenCalled();
    expect(ex.close).toHaveBeenCalled();
    expect(oldEcho.initiateForceClose).toHaveBeenCalledTimes(1);

    const newEcho = fakeSession(2, NEW_ECHO);
    await m.imRequest(m.exchange(newEcho), MessageType.InvokeRequest);
    expect(m.imOriginal).toHaveBeenCalledTimes(1);
  });

  it("keeps the same node id of another fabric", async () => {
    const m = makeSupervisor([]);
    unsubscribe = m.internals.ignoreListUnsubscribe;
    const other = fakeSession(1, OLD_ECHO, "192.168.1.46", OTHER);

    await m.open(other);
    await m.imRequest(m.exchange(other));

    expect(other.initiateForceClose).not.toHaveBeenCalled();
    expect(m.imOriginal).toHaveBeenCalledTimes(1);
  });

  it("repeats the notice at most every 10 minutes, with a count", async () => {
    vi.useFakeTimers();
    const m = makeSupervisor([]);
    unsubscribe = m.internals.ignoreListUnsubscribe;

    await m.open(fakeSession(1, OLD_ECHO));
    await vi.advanceTimersByTimeAsync(60_000);
    await m.open(fakeSession(2, OLD_ECHO));
    await m.open(fakeSession(3, OLD_ECHO));
    expect(m.notices()).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(10 * 60_000);
    await m.open(fakeSession(4, OLD_ECHO));
    expect(m.notices()).toHaveLength(2);
    expect(m.notices()[1]).toContain(
      "closing session 4, 2 more closed since the last notice",
    );
  });

  it("logs the close of a turned-away session at debug only", async () => {
    const m = makeSupervisor([]);
    unsubscribe = m.internals.ignoreListUnsubscribe;
    const oldEcho = fakeSession(1, OLD_ECHO);
    await m.open(oldEcho);
    m.list.splice(m.list.indexOf(oldEcho), 1);

    m.handlers.deleted?.(oldEcho as never);

    const closed = (fn: ReturnType<typeof vi.fn>) =>
      fn.mock.calls.some((c) => String(c[0]).startsWith("Session closed"));
    expect(closed(m.log.info)).toBe(false);
    expect(closed(m.log.warn)).toBe(false);
    expect(closed(m.log.debug)).toBe(true);
  });

  it("closes running sessions once the controller is added to the list", async () => {
    ignoredControllers.set([]);
    const oldEcho = fakeSession(1, OLD_ECHO);
    const newEcho = fakeSession(2, NEW_ECHO);
    const m = makeSupervisor([oldEcho, newEcho]);
    unsubscribe = m.internals.ignoreListUnsubscribe;
    expect(oldEcho.initiateForceClose).not.toHaveBeenCalled();

    ignoredControllers.set([IGNORE_OLD_ECHO]);

    expect(oldEcho.initiateForceClose).toHaveBeenCalledTimes(1);
    expect(newEcho.initiateForceClose).not.toHaveBeenCalled();
  });

  it("serves the next session normally once the controller is no longer ignored", async () => {
    const m = makeSupervisor([]);
    unsubscribe = m.internals.ignoreListUnsubscribe;
    const before = fakeSession(1, OLD_ECHO);
    await m.open(before);
    expect(before.initiateForceClose).toHaveBeenCalledTimes(1);

    ignoredControllers.set([]);
    const after = fakeSession(2, OLD_ECHO);
    await m.open(after);
    await m.imRequest(m.exchange(after), MessageType.SubscribeRequest);

    expect(after.initiateForceClose).not.toHaveBeenCalled();
    expect(m.imOriginal).toHaveBeenCalledTimes(1);
    const opened = m.log.info.mock.calls.map((c) => String(c[0]));
    expect(opened.some((l) => l.startsWith("Session opened: id=2"))).toBe(true);
  });

  it("shows turned-away controllers and drops them once no longer ignored", async () => {
    const newEcho = fakeSession(2, NEW_ECHO, "192.168.1.50");
    const m = makeSupervisor([newEcho]);
    unsubscribe = m.internals.ignoreListUnsubscribe;
    await m.open(fakeSession(1, OLD_ECHO));

    const info = m.sup.getSessionInfo();
    expect(info.ignoredPeers).toEqual([
      {
        peerNodeId: OLD_ECHO.toString(),
        fabricIndex: 1,
        compressedFabricId: "a5304e53616f4273",
        peerAddress: "192.168.1.46",
        lastSeenMsAgo: expect.any(Number),
      },
    ]);
    const live = info.sessions.find((s) => s.id === 2);
    expect(live?.compressedFabricId).toBe("a5304e53616f4273");
    expect(live?.peerAddress).toBe("192.168.1.50");

    ignoredControllers.set([]);
    expect(m.sup.getSessionInfo().ignoredPeers).toEqual([]);
  });

  it("a stopped supervisor no longer follows the list", () => {
    ignoredControllers.set([]);
    const oldEcho = fakeSession(1, OLD_ECHO);
    const m = makeSupervisor([oldEcho]);

    m.sup.stop();
    ignoredControllers.set([IGNORE_OLD_ECHO]);

    expect(oldEcho.initiateForceClose).not.toHaveBeenCalled();
  });

  it("still turns a controller away after stop, without a health row", async () => {
    const m = makeSupervisor([]);
    await m.open(fakeSession(1, OLD_ECHO));
    expect(m.sup.getSessionInfo().ignoredPeers).toHaveLength(1);

    m.sup.stop();
    // the wrapped onNewExchange outlives stop()
    const stray = fakeSession(2, OLD_ECHO);
    const ex = m.exchange(stray);
    await m.imRequest(ex, MessageType.InvokeRequest);

    expect(ex.close).toHaveBeenCalled();
    expect(m.imOriginal).not.toHaveBeenCalled();
    expect(stray.initiateForceClose).toHaveBeenCalledTimes(1);
    expect(m.sup.getSessionInfo().ignoredPeers).toEqual([]);
  });
});

describe("ignored controllers while a bridge is paired (#565)", () => {
  beforeEach(() => {
    ignoredControllers.set([IGNORE_OLD_ECHO, IGNORE_OTHER]);
  });

  it("lets only the fabric being paired through, others at once", async () => {
    const m = makeSupervisor([]);
    unsubscribe = m.internals.ignoreListUnsubscribe;
    m.armFailsafe(fakeFailsafe(ALEXA));

    const commissioner = fakeSession(1, OLD_ECHO);
    await m.open(commissioner);
    await m.imRequest(m.exchange(commissioner), MessageType.InvokeRequest);
    const other = fakeSession(2, BigInt(7), "192.168.1.60", OTHER);
    await m.open(other);
    await m.imRequest(m.exchange(other), MessageType.ReadRequest);

    expect(m.imOriginal).toHaveBeenCalledTimes(1);
    expect(commissioner.initiateForceClose).not.toHaveBeenCalled();
    expect(other.initiateForceClose).toHaveBeenCalledTimes(1);
  });

  it("keeps the commissioner for its structure read, then closes it", async () => {
    vi.useFakeTimers();
    const m = makeSupervisor([]);
    unsubscribe = m.internals.ignoreListUnsubscribe;
    m.armFailsafe(fakeFailsafe(ALEXA));
    const commissioner = fakeSession(1, OLD_ECHO);
    await m.open(commissioner);

    await m.commission();
    // the read may come on a new session too
    const reconnect = fakeSession(2, OLD_ECHO);
    await m.open(reconnect);
    await m.imRequest(m.exchange(reconnect), MessageType.ReadRequest);
    // an ignored controller of another fabric gets nothing from the grace
    const other = fakeSession(3, BigInt(7), "192.168.1.60", OTHER);
    await m.open(other);
    await vi.advanceTimersByTimeAsync(9 * 60_000);

    expect(m.imOriginal).toHaveBeenCalledTimes(1);
    expect(reconnect.initiateForceClose).not.toHaveBeenCalled();
    expect(other.initiateForceClose).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(reconnect.initiateForceClose).toHaveBeenCalledTimes(1);
    await m.imRequest(m.exchange(fakeSession(4, OLD_ECHO)));
    expect(m.imOriginal).toHaveBeenCalledTimes(1);
  });

  it("gives no grace when the failsafe ends without a commit", async () => {
    const m = makeSupervisor([]);
    unsubscribe = m.internals.ignoreListUnsubscribe;
    m.armFailsafe(fakeFailsafe(ALEXA));
    const commissioner = fakeSession(1, OLD_ECHO);
    await m.open(commissioner);
    expect(commissioner.initiateForceClose).not.toHaveBeenCalled();

    await m.expire();

    expect(commissioner.initiateForceClose).toHaveBeenCalledTimes(1);
    const next = fakeSession(2, OLD_ECHO);
    await m.open(next);
    expect(next.initiateForceClose).toHaveBeenCalledTimes(1);
  });

  it("does not exempt a fabric whose NOC is only updated", async () => {
    const m = makeSupervisor([]);
    unsubscribe = m.internals.ignoreListUnsubscribe;
    m.armFailsafe(fakeFailsafe(ALEXA, true));

    const oldEcho = fakeSession(1, OLD_ECHO);
    await m.open(oldEcho);
    await m.commission();

    expect(oldEcho.initiateForceClose).toHaveBeenCalledTimes(1);
  });

  it("does not cut a grace short when another fabric pairs", async () => {
    vi.useFakeTimers();
    const m = makeSupervisor([]);
    unsubscribe = m.internals.ignoreListUnsubscribe;
    m.armFailsafe(fakeFailsafe(ALEXA));
    await m.commission();
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    m.armFailsafe(fakeFailsafe(OTHER));
    await m.commission();

    const oldEcho = fakeSession(1, OLD_ECHO);
    await m.open(oldEcho);
    const other = fakeSession(2, BigInt(7), "192.168.1.60", OTHER);
    await m.open(other);
    expect(oldEcho.initiateForceClose).not.toHaveBeenCalled();
    expect(other.initiateForceClose).not.toHaveBeenCalled();

    // each grace ends 10 minutes after its own commit
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    expect(oldEcho.initiateForceClose).toHaveBeenCalledTimes(1);
    expect(other.initiateForceClose).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(other.initiateForceClose).toHaveBeenCalledTimes(1);
  });

  it("keeps the grace across a restart of the bridge", async () => {
    vi.useFakeTimers();
    const m = makeSupervisor([]);
    unsubscribe = m.internals.ignoreListUnsubscribe;
    m.armFailsafe(fakeFailsafe(ALEXA));
    await m.open(fakeSession(1, OLD_ECHO));
    await m.commission();
    await vi.advanceTimersByTimeAsync(3 * 60_000);

    // a user edit or auto recovery restarts the bridge mid read
    m.sup.stop();
    m.wire();
    unsubscribe = m.internals.ignoreListUnsubscribe;
    const reconnect = fakeSession(2, OLD_ECHO);
    await m.open(reconnect);
    await m.imRequest(m.exchange(reconnect), MessageType.ReadRequest);
    expect(m.imOriginal).toHaveBeenCalledTimes(1);
    expect(reconnect.initiateForceClose).not.toHaveBeenCalled();

    // the grace still ends 10 minutes after the commit
    await vi.advanceTimersByTimeAsync(7 * 60_000);
    expect(reconnect.initiateForceClose).toHaveBeenCalledTimes(1);
  });

  it("closes nothing when a grace ends after stop", async () => {
    vi.useFakeTimers();
    const m = makeSupervisor([]);
    m.armFailsafe(fakeFailsafe(ALEXA));
    await m.commission();
    const close = vi.spyOn(
      m.sup as unknown as { closeIgnoredSessions(): void },
      "closeIgnoredSessions",
    );

    m.sup.stop();
    await vi.advanceTimersByTimeAsync(11 * 60_000);

    expect(close).not.toHaveBeenCalled();
  });
});
