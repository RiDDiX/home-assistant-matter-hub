import { Time } from "@matter/general";
import { MessageType } from "@matter/main/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BridgeDataProvider } from "./bridge-data-provider.js";
import { ignoredControllers } from "./ignored-controllers.js";
import { SessionSupervisor } from "./session-supervisor.js";

// #565: the bridge turns away chosen controllers of a fabric, an older Echo
// for example, while the other controllers of the same fabric keep working.

type Handler = (session: never) => void;

const FABRIC_ID = BigInt("0x1122334455667788");
const OLD_ECHO = BigInt("0x0123456789abcdef");
const NEW_ECHO = BigInt("0x0fedcba987654321");
const IGNORE_OLD_ECHO = {
  fabricId: FABRIC_ID.toString(),
  nodeId: OLD_ECHO.toString(),
  label: "Old Echo",
};

function fakeSession(id: number, peerNodeId: bigint, ip = "192.168.1.46") {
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
    fabric: { fabricIndex: 1, fabricId: FABRIC_ID },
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

function makeSupervisor(sessions: FakeSession[]) {
  const handlers: { added?: Handler; deleted?: Handler } = {};
  const event = (name: keyof typeof handlers) => ({
    on: (fn: Handler) => {
      handlers[name] = fn;
    },
    off: () => {},
  });
  const imOriginal = vi.fn(async (_e: unknown, _m: unknown) => {});
  const interactionServer = { onNewExchange: imOriginal };
  const list = Object.assign(sessions, {
    added: event("added"),
    deleted: event("deleted"),
  });
  const sessionManager = {
    sessions: list,
    subscriptionsChanged: { on: () => {}, off: () => {} },
  };
  const failsafe: { armed: boolean; deleted?: () => void } = { armed: false };
  const env = {
    has: (type: { name?: string }) =>
      type?.name === "FailsafeContext" && failsafe.armed,
    eventsFor: () => ({
      added: { on: () => {}, off: () => {} },
      deleted: {
        on: (fn: () => void) => {
          failsafe.deleted = fn;
        },
        off: () => {},
      },
    }),
    get: (type: { name?: string }) =>
      type?.name === "InteractionServer"
        ? interactionServer
        : type?.name === "FabricManager"
          ? { events: { added: { on: () => {}, off: () => {} } } }
          : sessionManager,
  };
  const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const sup = new SessionSupervisor(
    log as never,
    { env } as never,
    { id: "b", featureFlags: {} } as unknown as BridgeDataProvider,
    () => ({ id: "b", name: "b" }),
    0,
  );
  const internals = sup as unknown as {
    wireSessionDiagnostics(): void;
    watchIgnoreList(): void;
    wirePairingTrace(): void;
    ignoreListUnsubscribe?: () => void;
    stopped: boolean;
  };
  // what start() wires, without the timers
  internals.stopped = false;
  internals.wireSessionDiagnostics();
  internals.watchIgnoreList();
  internals.wirePairingTrace();
  const exchange = (session: FakeSession) => ({
    session,
    close: vi.fn(async () => {}),
  });
  const imRequest = (
    ex: ReturnType<typeof exchange>,
    messageType = MessageType.SubscribeRequest,
  ) =>
    interactionServer.onNewExchange(
      ex as never,
      { payloadHeader: { messageType } } as never,
    );
  const open = async (s: FakeSession) => {
    list.push(s);
    handlers.added?.(s as never);
    // the close runs after the matter.js observers
    await Promise.resolve();
  };
  const notices = () =>
    log.info.mock.calls
      .map((c) => String(c[0]))
      .filter((m) => m.startsWith("Ignored controller"));
  return {
    sup,
    internals,
    failsafe,
    handlers,
    list,
    log,
    imOriginal,
    exchange,
    imRequest,
    open,
    notices,
  };
}

let unsubscribe: (() => void) | undefined;

beforeEach(() => {
  ignoredControllers.set([IGNORE_OLD_ECHO]);
});

afterEach(() => {
  unsubscribe?.();
  unsubscribe = undefined;
  ignoredControllers.set([]);
  vi.useRealTimers();
});

describe("ignored controllers (#565)", () => {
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
      `Ignored controller "Old Echo" (peer ${OLD_ECHO}, fabric 1 at 192.168.1.46): closing session 1`,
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
    const other = fakeSession(1, OLD_ECHO);
    other.fabric = { fabricIndex: 2, fabricId: BigInt(7) };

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
        fabricId: FABRIC_ID.toString(),
        peerAddress: "192.168.1.46",
        lastSeenMsAgo: expect.any(Number),
      },
    ]);
    const live = info.sessions.find((s) => s.id === 2);
    expect(live?.fabricId).toBe(FABRIC_ID.toString());
    expect(live?.peerAddress).toBe("192.168.1.50");

    ignoredControllers.set([]);
    expect(m.sup.getSessionInfo().ignoredPeers).toEqual([]);
  });

  it("lets an ignored controller finish pairing and its interview, then closes it", async () => {
    vi.useFakeTimers();
    const m = makeSupervisor([]);
    unsubscribe = m.internals.ignoreListUnsubscribe;
    m.failsafe.armed = true;
    const oldEcho = fakeSession(1, OLD_ECHO);

    await m.open(oldEcho);
    await m.imRequest(m.exchange(oldEcho), MessageType.InvokeRequest);
    expect(m.imOriginal).toHaveBeenCalledTimes(1);

    // CommissioningComplete ends the failsafe, the commissioner still reads
    // the structure, also on a new session
    m.failsafe.armed = false;
    m.failsafe.deleted?.();
    const reconnect = fakeSession(2, OLD_ECHO);
    await m.open(reconnect);
    await m.imRequest(m.exchange(reconnect), MessageType.ReadRequest);
    await vi.advanceTimersByTimeAsync(9 * 60_000);
    expect(m.imOriginal).toHaveBeenCalledTimes(2);
    // the replaced first session may time out on its own, the ignore waits
    expect(m.notices()).toEqual([]);
    expect(reconnect.initiateForceClose).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(60_000);
    expect(m.notices()).toHaveLength(1);
    expect(reconnect.initiateForceClose).toHaveBeenCalledTimes(1);
    await m.imRequest(m.exchange(fakeSession(3, OLD_ECHO)));
    expect(m.imOriginal).toHaveBeenCalledTimes(2);
  });

  it("a stopped supervisor no longer follows the list", () => {
    ignoredControllers.set([]);
    const oldEcho = fakeSession(1, OLD_ECHO);
    const m = makeSupervisor([oldEcho]);

    m.sup.stop();
    ignoredControllers.set([IGNORE_OLD_ECHO]);

    expect(oldEcho.initiateForceClose).not.toHaveBeenCalled();
  });
});
