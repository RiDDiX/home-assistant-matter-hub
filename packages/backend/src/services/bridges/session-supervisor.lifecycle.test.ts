import { Time } from "@matter/general";
import { MessageType } from "@matter/main/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { diagnosticEventBus } from "../diagnostics/diagnostic-event-bus.js";
import type { BridgeDataProvider } from "./bridge-data-provider.js";
import {
  DEAD_SESSION_TIMEOUT_MS,
  FAST_DEAD_SESSION_TIMEOUT_MS,
  PRIMING_GRACE_MS,
  STALE_SESSION_QUIET_WINDOW_MS,
} from "./session-rotation.js";
import { SessionSupervisor } from "./session-supervisor.js";
import { WEDGE_IM_SILENCE_MS } from "./wedge-watchdog.js";

type Handler = (session: never) => void;

interface FakeSession {
  id: number;
  peerNodeId: unknown;
  subscriptions: { size: number; [Symbol.iterator](): Iterator<never> };
  isClosing: boolean;
  timestamp: number;
  isPeerActive: boolean;
  fabric: { fabricIndex: number };
  initiateClose: ReturnType<typeof vi.fn>;
  initiateForceClose: ReturnType<typeof vi.fn>;
  closeSubscriptions: ReturnType<typeof vi.fn>;
}

function fakeSession(id: number, subs = 0): FakeSession {
  return {
    id,
    peerNodeId: 99n,
    subscriptions: {
      size: subs,
      [Symbol.iterator]: () => [][Symbol.iterator](),
    },
    isClosing: false,
    timestamp: Time.nowUs,
    isPeerActive: false,
    fabric: { fabricIndex: 1 },
    initiateClose: vi.fn(async () => {}),
    initiateForceClose: vi.fn(async () => {}),
    closeSubscriptions: vi.fn(async () => 0),
  };
}

// a commissioner holds the failsafe while its CASE session has no subscription
let failsafeArmed = false;

function makeSupervisor(
  sessions: FakeSession[],
  featureFlags: object = {},
  provider: object = {},
) {
  const handlers: {
    subscriptionsChanged?: Handler;
    added?: Handler;
    deleted?: Handler;
    fabricAdded?: Handler;
  } = {};
  // every handler currently on each event, to catch stacked or leaked ones
  const registered: Record<string, Set<Handler>> = {};
  const event = (name: keyof typeof handlers) => {
    const fns = new Set<Handler>();
    registered[name] = fns;
    return {
      on: (fn: Handler) => {
        handlers[name] = fn;
        fns.add(fn);
      },
      off: (fn: Handler) => fns.delete(fn),
    };
  };
  const imOriginal = vi.fn((_e: unknown, _m: unknown) => {});
  const interactionServer = { onNewExchange: imOriginal };
  const list = Object.assign(sessions, {
    added: event("added"),
    deleted: event("deleted"),
  });
  const sessionManager = {
    sessions: list,
    subscriptionsChanged: event("subscriptionsChanged"),
  };
  const fabricManager = { events: { added: event("fabricAdded") } };
  const env = {
    has: (type: { name?: string }) =>
      type?.name === "FailsafeContext" && failsafeArmed,
    get: (type: { name?: string }) =>
      type?.name === "InteractionServer"
        ? interactionServer
        : type?.name === "FabricManager"
          ? fabricManager
          : sessionManager,
  };
  const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const sup = new SessionSupervisor(
    log as never,
    { env } as never,
    { id: "b", featureFlags, ...provider } as unknown as BridgeDataProvider,
    () => ({ id: "b", name: "b" }),
    0,
  );
  const internals = sup as unknown as {
    wireSessionDiagnostics(): void;
    startWedgeWatchdog(): void;
    staleSessionTimers: Map<number, unknown>;
    deadSessionTimer: unknown;
    rotationTimer: unknown;
    wedgeWatchdogTimer: unknown;
    mdnsAddressTimer: unknown;
  };
  internals.wireSessionDiagnostics();
  const imRequest = (session: FakeSession, messageType: number) =>
    interactionServer.onNewExchange(
      { session } as never,
      { payloadHeader: { messageType } } as never,
    );
  return {
    sup,
    internals,
    handlers,
    registered,
    list,
    imRequest,
    interactionServer,
    imOriginal,
    log,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  failsafeArmed = false;
});

afterEach(() => {
  vi.useRealTimers();
});

describe("stale session keep and re-arm", () => {
  it("keeps a 0-sub session while it talks, closes it once quiet", async () => {
    const s = fakeSession(1);
    const { handlers } = makeSupervisor([s]);

    handlers.subscriptionsChanged?.(s as never);
    await vi.advanceTimersByTimeAsync(100_000);
    s.timestamp = Time.nowUs;

    // re-checks every 60s, the first one 300s past the last traffic is t=420s
    await vi.advanceTimersByTimeAsync(310_000);
    expect(s.initiateClose).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(s.initiateClose).toHaveBeenCalled();
  });
});

describe("dead session cleanup", () => {
  it("closes a quiet 0-sub session and re-checks a kept one", async () => {
    const lost = fakeSession(1);
    lost.timestamp = Time.nowUs - STALE_SESSION_QUIET_WINDOW_MS;
    const idle = fakeSession(2);
    const { handlers } = makeSupervisor([lost, idle]);

    handlers.subscriptionsChanged?.(lost as never);
    await vi.advanceTimersByTimeAsync(DEAD_SESSION_TIMEOUT_MS);
    expect(lost.initiateClose).toHaveBeenCalled();
    expect(idle.initiateClose).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(
      STALE_SESSION_QUIET_WINDOW_MS - DEAD_SESSION_TIMEOUT_MS - 1,
    );
    expect(idle.initiateClose).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(idle.initiateClose).toHaveBeenCalled();
  });
});

describe("0-sub session replaced by a new session", () => {
  it("closes it once quiet, not before", async () => {
    const old = fakeSession(1);
    const fresh = fakeSession(2, 1);
    const { handlers } = makeSupervisor([old, fresh]);

    handlers.added?.(fresh as never);
    await vi.advanceTimersByTimeAsync(STALE_SESSION_QUIET_WINDOW_MS - 1);
    expect(old.initiateClose).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(old.initiateClose).toHaveBeenCalled();
    expect(fresh.initiateClose).not.toHaveBeenCalled();
  });

  it("waits the priming floor under fastSessionRecovery", async () => {
    const old = fakeSession(1);
    const fresh = fakeSession(2, 1);
    const { handlers } = makeSupervisor([old, fresh], {
      fastSessionRecovery: true,
    });

    handlers.added?.(fresh as never);
    await vi.advanceTimersByTimeAsync(PRIMING_GRACE_MS - 1);
    expect(old.initiateClose).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(old.initiateClose).toHaveBeenCalled();
  });
});

describe("armed failsafe under fastSessionRecovery", () => {
  it("dead session timer closes nothing until the failsafe ends", async () => {
    const lost = fakeSession(1);
    const phone = fakeSession(2);
    phone.peerNodeId = 7n;
    const { handlers } = makeSupervisor([lost, phone], {
      fastSessionRecovery: true,
    });
    failsafeArmed = true;

    handlers.subscriptionsChanged?.(lost as never);
    await vi.advanceTimersByTimeAsync(FAST_DEAD_SESSION_TIMEOUT_MS * 3);
    expect(phone.initiateClose).not.toHaveBeenCalled();
    expect(lost.initiateClose).not.toHaveBeenCalled();

    failsafeArmed = false;
    await vi.advanceTimersByTimeAsync(FAST_DEAD_SESSION_TIMEOUT_MS);
    expect(phone.initiateClose).toHaveBeenCalled();
    expect(lost.initiateClose).toHaveBeenCalled();
  });

  it("replaced session timer waits for the failsafe to end", async () => {
    const old = fakeSession(1);
    const fresh = fakeSession(2, 1);
    const { handlers } = makeSupervisor([old, fresh], {
      fastSessionRecovery: true,
    });
    failsafeArmed = true;

    handlers.added?.(fresh as never);
    await vi.advanceTimersByTimeAsync(PRIMING_GRACE_MS * 2);
    expect(old.initiateClose).not.toHaveBeenCalled();

    failsafeArmed = false;
    await vi.advanceTimersByTimeAsync(FAST_DEAD_SESSION_TIMEOUT_MS);
    expect(old.initiateClose).toHaveBeenCalled();
    expect(fresh.initiateClose).not.toHaveBeenCalled();
  });
});

describe("session deleted", () => {
  it("clears its stale timer", async () => {
    const s = fakeSession(1);
    s.timestamp = Time.nowUs - STALE_SESSION_QUIET_WINDOW_MS;
    const { handlers, internals, list } = makeSupervisor([s]);

    handlers.subscriptionsChanged?.(s as never);
    expect(internals.staleSessionTimers.has(1)).toBe(true);
    list.splice(0);
    handlers.deleted?.(s as never);
    expect(internals.staleSessionTimers.size).toBe(0);
  });
});

describe("session closed log level", () => {
  const closedAt = (fn: ReturnType<typeof vi.fn>) =>
    fn.mock.calls.filter((c) => String(c[0]).startsWith("Session closed:"))
      .length;

  it("info for a stale close the bridge started", async () => {
    const s = fakeSession(1, 1);
    s.timestamp = Time.nowUs - STALE_SESSION_QUIET_WINDOW_MS;
    const { handlers, list, log } = makeSupervisor([s]);
    handlers.subscriptionsChanged?.(s as never);
    s.subscriptions.size = 0;
    handlers.subscriptionsChanged?.(s as never);
    await vi.advanceTimersByTimeAsync(DEAD_SESSION_TIMEOUT_MS);
    expect(s.initiateClose).toHaveBeenCalled();

    list.splice(0);
    handlers.deleted?.(s as never);
    expect(closedAt(log.info)).toBe(1);
    expect(closedAt(log.warn)).toBe(0);
  });

  it("warn when a subscribed peer loses its last session", () => {
    const s = fakeSession(1, 1);
    const { handlers, list, log } = makeSupervisor([s]);
    handlers.subscriptionsChanged?.(s as never);

    list.splice(0);
    handlers.deleted?.(s as never);
    expect(log.warn).toHaveBeenCalledWith(
      "Session closed: id=1 peer=99 | remaining sessions=0",
    );
    expect(closedAt(log.info)).toBe(0);
  });
});

describe("wedge watchdog", () => {
  function setup(wedgeWatchdog: boolean) {
    const wedged = fakeSession(1, 1);
    const active = fakeSession(2, 1);
    active.peerNodeId = 98n;
    const younger = fakeSession(3, 1);
    const sessions = [wedged, active];
    const ctx = makeSupervisor(sessions, { wedgeWatchdog });
    ctx.internals.startWedgeWatchdog();
    return { ...ctx, wedged, active, younger };
  }

  it("closes nothing with the flag off", async () => {
    const { wedged, active } = setup(false);

    await vi.advanceTimersByTimeAsync(2 * WEDGE_IM_SILENCE_MS);

    expect(wedged.initiateClose).not.toHaveBeenCalled();
    expect(active.initiateClose).not.toHaveBeenCalled();
  });

  it("spares a younger and a recently active session", async () => {
    const { wedged, active, younger, handlers, list, imRequest } = setup(true);

    await vi.advanceTimersByTimeAsync(30 * 60_000);
    list.push(younger);
    handlers.added?.(younger as never);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    imRequest(active, MessageType.ReadRequest);

    // t=45min is not past the silence threshold, the 50min check is
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(wedged.initiateClose).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(wedged.initiateClose).toHaveBeenCalled();
    expect(active.initiateClose).not.toHaveBeenCalled();
    expect(younger.initiateClose).not.toHaveBeenCalled();
  });
});

describe("wedge watchdog per peer", () => {
  // older owns the subscription, the peer talks on newer
  async function olderRotated(newer: FakeSession, request: boolean) {
    const older = fakeSession(1, 1);
    const { internals, handlers, list, imRequest } = makeSupervisor([older], {
      wedgeWatchdog: true,
    });
    internals.startWedgeWatchdog();
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    list.push(newer);
    handlers.added?.(newer as never);
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    if (request) imRequest(newer, MessageType.ReadRequest);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    return older.initiateClose.mock.calls.length > 0;
  }

  it("spares an older session while the peer talks on a newer one", async () => {
    expect(await olderRotated(fakeSession(2), true)).toBe(false);
  });

  it("rotates it when the peer is silent on all its sessions", async () => {
    expect(await olderRotated(fakeSession(2), false)).toBe(true);
  });

  it("does not count a request from another peer", async () => {
    const other = fakeSession(2);
    other.peerNodeId = 98n;
    expect(await olderRotated(other, true)).toBe(true);
  });

  it("does not count a request on another fabric", async () => {
    const other = fakeSession(2);
    other.fabric = { fabricIndex: 2 };
    expect(await olderRotated(other, true)).toBe(true);
  });

  it("throttles the replacement session of a rotated peer, not another peer", async () => {
    const older = fakeSession(1, 1);
    const { internals, handlers, list } = makeSupervisor([older], {
      wedgeWatchdog: true,
    });
    internals.startWedgeWatchdog();
    await vi.advanceTimersByTimeAsync(50 * 60_000);
    expect(older.initiateClose).toHaveBeenCalled();

    list.splice(0);
    handlers.deleted?.(older as never);
    const newer = fakeSession(2, 1);
    const other = fakeSession(3, 1);
    other.peerNodeId = 98n;
    for (const s of [newer, other]) {
      list.push(s);
      handlers.added?.(s as never);
    }

    // both are wedged 50min later, only the other peer may rotate yet
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(other.initiateClose).toHaveBeenCalled();
    expect(newer.initiateClose).not.toHaveBeenCalled();
    // the first check past the minimum interval since the rotation
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(newer.initiateClose).toHaveBeenCalled();
  });

  // The log from #595: each rotated hub was back within a minute, subscribed
  // and went on acknowledging reports.
  describe("back-off (#595)", () => {
    const minutes = (n: number) => vi.advanceTimersByTimeAsync(n * 60_000);

    function watchdog(featureFlags = { wedgeWatchdog: true }) {
      const ctx = makeSupervisor([], featureFlags);
      const start = Date.now();
      ctx.internals.startWedgeWatchdog();
      let nextId = 1;

      function quietHub(peerNodeId: bigint) {
        const rotations: number[] = [];
        const hub = {
          rotations,
          session: undefined as FakeSession | undefined,
          awayMin: 1,
          connect() {
            const s = fakeSession(nextId++, 1);
            s.peerNodeId = peerNodeId;
            s.initiateClose.mockImplementation(async () => {
              rotations.push((Date.now() - start) / 60_000);
              hub.disconnect(s);
              setTimeout(() => hub.connect(), hub.awayMin * 60_000);
            });
            ctx.list.push(s);
            ctx.handlers.added?.(s as never);
            ctx.imRequest(s, MessageType.SubscribeRequest);
            hub.session = s;
          },
          disconnect(s: FakeSession) {
            ctx.list.splice(ctx.list.indexOf(s), 1);
            ctx.handlers.deleted?.(s as never);
          },
          request: (type: number) => ctx.imRequest(hub.session!, type),
        };
        hub.connect();
        return hub;
      }
      return { ...ctx, quietHub };
    }

    it("waits 1 h, 2 h, then 4 h between rotations", async () => {
      const hub = watchdog().quietHub(99n);
      await minutes(13 * 60);
      // the first check past the interval, the checks run every 5 min
      expect(hub.rotations).toEqual([50, 115, 240, 485, 730]);
    });

    it("is not reset by a subscribe", async () => {
      const hub = watchdog().quietHub(99n);
      await minutes(170);
      hub.request(MessageType.SubscribeRequest);
      await minutes(5 * 60);
      expect(hub.rotations).toEqual([50, 115, 240]);
    });

    it.each([
      MessageType.ReadRequest,
      MessageType.InvokeRequest,
    ])("starts over after a command, type %s", async (type) => {
      const hub = watchdog().quietHub(99n);
      await minutes(242);
      hub.request(type);
      // the controller reconnects by itself before the next check
      hub.disconnect(hub.session!);
      hub.connect();
      await minutes(5 * 60);
      expect(hub.rotations).toEqual([50, 115, 240, 305, 370, 495]);
    });

    it("keeps two controllers apart", async () => {
      const { quietHub } = watchdog();
      const quiet = quietHub(99n);
      const talking = quietHub(98n);
      await minutes(120);
      talking.request(MessageType.ReadRequest);
      await minutes(130);
      expect(quiet.rotations).toEqual([50, 115, 240]);
      expect(talking.rotations).toEqual([50, 115, 180, 245]);
    });

    it("counts sessions of one controller closed together once", async () => {
      const { quietHub, list, handlers } = watchdog();
      const hub = quietHub(99n);
      const second = fakeSession(50, 1);
      list.push(second);
      handlers.added?.(second as never);
      second.initiateClose.mockImplementation(async () =>
        hub.disconnect(second),
      );
      await minutes(120);
      expect(second.initiateClose).toHaveBeenCalledTimes(1);
      expect(hub.rotations).toEqual([50, 115]);
    });

    it("remembers a controller that stays away for hours", async () => {
      const hub = watchdog().quietHub(99n);
      await minutes(60);
      hub.awayMin = 3 * 60;
      await minutes(60);
      hub.awayMin = 1;
      // rotated at 115, back at 295, quiet for 45 min at 345, then 4 h
      await minutes(10 * 60);
      expect(hub.rotations).toEqual([50, 115, 345, 590]);
    });

    it("logs the shadow rule only when that one fires", async () => {
      const { quietHub, internals, list, handlers, log } = watchdog();
      const shadowLines = () =>
        log.info.mock.calls.map(String).filter((l) => l.includes("wedge v2"));
      quietHub(99n);
      await minutes(50);
      expect(log.info).toHaveBeenCalledWith(
        expect.stringContaining("Wedge watchdog: rotating session 1"),
      );
      expect(shadowLines()).toEqual([]);

      // churning, so no session the silence rule would touch
      const churning = fakeSession(60, 1);
      churning.peerNodeId = 98n;
      list.push(churning);
      handlers.added?.(churning as never);
      await minutes(44);
      const { lastImRequestAt, subscribeTimesMs, giveUpTimesMs } =
        internals as unknown as Record<string, WeakMap<object, unknown>>;
      const now = Date.now();
      lastImRequestAt.set(churning, now);
      subscribeTimesMs.set(churning, [now - 20, now - 15, now]);
      giveUpTimesMs.set(churning, [now - 12, now - 5]);
      await minutes(6);
      expect(shadowLines()).toEqual([
        expect.stringContaining("would rotate session 60"),
      ]);
      expect(churning.initiateClose).not.toHaveBeenCalled();
    });

    it("starts over when the setting is switched off and on", async () => {
      const featureFlags = { wedgeWatchdog: true };
      const { quietHub, sup } = watchdog(featureFlags);
      sup.start();
      const hub = quietHub(99n);
      await minutes(115);
      // any other setting keeps the back-off
      sup.reconfigure();
      await minutes(125);
      expect(hub.rotations).toEqual([50, 115, 240]);

      featureFlags.wedgeWatchdog = false;
      sup.reconfigure();
      await minutes(60);
      featureFlags.wedgeWatchdog = true;
      sup.reconfigure();
      // quiet since 241, so the first check rotates, then 1 h again
      await minutes(75);
      expect(hub.rotations).toEqual([50, 115, 240, 305, 370]);
      sup.stop();
    });

    it("forgets a controller that is gone for good", async () => {
      const { quietHub, internals } = watchdog();
      const hub = quietHub(99n);
      const { wedgeRotations } = internals as unknown as {
        wedgeRotations: Map<string, unknown>;
      };
      await minutes(45);
      hub.awayMin = 24 * 60;
      await minutes(5);
      expect(wedgeRotations.size).toBe(1);
      await minutes(4 * 60 + 5);
      expect(wedgeRotations.size).toBe(0);
    });
  });

  // older carries the full v2 churn signature, the peer invokes on newer
  async function olderV2Flagged(request: boolean) {
    const older = fakeSession(1, 1);
    const newer = fakeSession(2);
    const { sup, internals, handlers, list, imRequest } = makeSupervisor([
      older,
    ]);
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    list.push(newer);
    handlers.added?.(newer as never);
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    if (request) imRequest(newer, MessageType.InvokeRequest);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    const now = Date.now();
    const rings = internals as unknown as {
      subscribeTimesMs: WeakMap<object, number[]>;
      giveUpTimesMs: WeakMap<object, number[]>;
    };
    rings.subscribeTimesMs.set(older, [now - 20, now - 15, now - 10]);
    rings.giveUpTimesMs.set(older, [now - 12, now - 5]);
    return sup.getSessionInfo().sessions.find((s) => s.id === 1)
      ?.wedgeV2WouldRotate;
  }

  it("v2 spares an older session while the peer invokes on a newer one", async () => {
    expect(await olderV2Flagged(true)).toBe(false);
  });

  it("v2 flags it when the peer is command silent on all its sessions", async () => {
    expect(await olderV2Flagged(false)).toBe(true);
  });
});

describe("subscription ended by the peer side (#543)", () => {
  function watched() {
    const s = fakeSession(1, 1);
    const subHandlers: {
      added?: (sub: unknown) => void;
      deleted?: (sub: unknown) => void;
    } = {};
    Object.assign(s.subscriptions, {
      added: { on: (fn: (sub: unknown) => void) => (subHandlers.added = fn) },
      deleted: {
        on: (fn: (sub: unknown) => void) => (subHandlers.deleted = fn),
      },
    });
    const harness = makeSupervisor([s]);
    const sub = { subscriptionId: 0x1a2b, isTerminated: true };
    subHandlers.added?.(sub);
    const ended = () =>
      harness.log.info.mock.calls.filter((c) =>
        String(c[0]).includes("ended after"),
      );
    return { s, sub, subHandlers, ended, ...harness };
  }

  it("names peer, fabric, session and lifetime", async () => {
    const { sub, subHandlers, ended, log } = watched();
    await vi.advanceTimersByTimeAsync(90_000);
    subHandlers.deleted?.(sub);
    expect(ended()).toEqual([
      [
        "Subscription 00001a2b on session 1 (peer 99, fabric 1) ended after 90s",
      ],
    ]);
    expect(log.debug).toHaveBeenCalledWith(
      expect.stringContaining("wedge v2 give-up recorded"),
    );
  });

  it("stays quiet when the session is closing", async () => {
    const { s, sub, subHandlers, ended } = watched();
    await vi.advanceTimersByTimeAsync(90_000);
    s.isClosing = true;
    subHandlers.deleted?.(sub);
    expect(ended()).toEqual([]);
  });

  it("stays quiet when a new subscribe replaced it", async () => {
    const { s, sub, subHandlers, ended, imRequest } = watched();
    await vi.advanceTimersByTimeAsync(90_000);
    imRequest(s, MessageType.SubscribeRequest);
    subHandlers.deleted?.(sub);
    expect(ended()).toEqual([]);
  });
});

describe("lifecycle", () => {
  const timed = () =>
    makeSupervisor([], { wedgeWatchdog: true }, { sessionMaxAgeHours: 1 });

  it("reconfigure after stop arms no timer", () => {
    const { sup } = timed();
    sup.start();
    sup.stop();
    sup.reconfigure();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reconfigure before start arms no timer", () => {
    timed().sup.reconfigure();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reconfigure while running re-arms the timers", () => {
    const { sup, internals } = timed();
    sup.start();
    const count = vi.getTimerCount();
    const { rotationTimer, wedgeWatchdogTimer } = internals;
    sup.reconfigure();
    expect(vi.getTimerCount()).toBe(count);
    expect(internals.rotationTimer).not.toBe(rotationTimer);
    expect(internals.wedgeWatchdogTimer).not.toBe(wedgeWatchdogTimer);
  });

  it("start twice then stop leaves no handler and no timer", () => {
    const { sup, registered } = timed();
    sup.start();
    sup.start();
    for (const fns of Object.values(registered)) expect(fns.size).toBe(1);
    sup.stop();
    for (const fns of Object.values(registered)) expect(fns.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("warns once per added Alexa fabric after a second start", () => {
    const { sup, registered, log } = makeSupervisor([], {}, { port: 5541 });
    sup.start();
    sup.start();
    for (const fn of registered.fabricAdded)
      fn({ rootVendorId: 4631 } as never);
    const warns = log.warn.mock.calls.filter((c) =>
      String(c[0]).includes("Fabric added by Amazon Alexa"),
    );
    expect(warns).toHaveLength(1);
  });

  it("stop clears the mdns address watch", () => {
    const { sup, internals } = makeSupervisor([]);
    sup.start();
    expect(internals.mdnsAddressTimer).not.toBeNull();
    sup.stop();
    expect(internals.mdnsAddressTimer).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("arms the dead session timer at zero subscriptions, cancels it on recovery", async () => {
    const s = fakeSession(1);
    s.timestamp = Time.nowUs - STALE_SESSION_QUIET_WINDOW_MS;
    const { handlers, internals } = makeSupervisor([s]);

    handlers.subscriptionsChanged?.(s as never);
    await Promise.resolve();
    expect(internals.deadSessionTimer).not.toBeNull();
    s.subscriptions.size = 1;
    handlers.subscriptionsChanged?.(s as never);
    expect(internals.deadSessionTimer).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  // matter.js 0.18.1 moves a subscription to a newer CASE session as a
  // delete on the old one, then an add on the new one
  it("does not report a subscription move as all lost", async () => {
    const old = fakeSession(1, 1);
    const fresh = fakeSession(2);
    const { handlers, internals, log } = makeSupervisor([old, fresh]);
    const emit = vi.spyOn(diagnosticEventBus, "emit");

    old.subscriptions.size = 0;
    handlers.subscriptionsChanged?.(old as never);
    fresh.subscriptions.size = 1;
    handlers.subscriptionsChanged?.(fresh as never);
    await Promise.resolve();

    expect(internals.deadSessionTimer).toBeNull();
    expect(log.info).not.toHaveBeenCalledWith(
      expect.stringContaining("All subscriptions lost"),
    );
    const totals = emit.mock.calls
      .filter((c) => c[0] === "subscription_changed")
      .map(
        (c) => (c[2] as { details: { totalSubs: number } }).details.totalSubs,
      );
    expect(totals).toEqual([1, 1]);
    emit.mockRestore();
  });

  it("still reports a real loss after the move check", async () => {
    const s = fakeSession(1, 1);
    const { handlers, internals, log } = makeSupervisor([s]);

    s.subscriptions.size = 0;
    handlers.subscriptionsChanged?.(s as never);
    expect(internals.deadSessionTimer).toBeNull();
    await Promise.resolve();
    expect(internals.deadSessionTimer).not.toBeNull();
    expect(log.info).toHaveBeenCalledWith(
      expect.stringContaining("All subscriptions lost"),
    );
  });

  it("drops a pending loss check once stopped", async () => {
    const s = fakeSession(1, 1);
    const { sup, handlers, internals, log } = makeSupervisor([s]);
    sup.start();

    s.subscriptions.size = 0;
    handlers.subscriptionsChanged?.(s as never);
    sup.stop();
    await Promise.resolve();
    expect(internals.deadSessionTimer).toBeNull();
    expect(log.info).not.toHaveBeenCalledWith(
      expect.stringContaining("All subscriptions lost"),
    );
  });

  it("logs a throw in the deferred loss report instead of crashing", async () => {
    const s = fakeSession(1, 1);
    const { handlers, log } = makeSupervisor([s]);
    const emit = vi
      .spyOn(diagnosticEventBus, "emit")
      .mockImplementationOnce(() => {
        throw new Error("boom");
      });

    s.subscriptions.size = 0;
    // the microtask has no caller to throw into, vitest would flag it
    expect(() => handlers.subscriptionsChanged?.(s as never)).not.toThrow();
    await Promise.resolve();
    expect(emit).toHaveBeenCalledOnce();
    expect(log.warn).toHaveBeenCalledWith(
      "Deferred subscription report failed:",
      expect.any(Error),
    );
    emit.mockRestore();
  });

  it("runs the original request handler when the bookkeeping throws", () => {
    const { interactionServer, imOriginal } = makeSupervisor([]);
    const exchange = { session: fakeSession(1) };
    const message = {
      get payloadHeader(): never {
        throw new Error("boom");
      },
    };
    interactionServer.onNewExchange(exchange, message);
    // compared by identity, a deep compare would hit the throwing getter
    expect(imOriginal).toHaveBeenCalledOnce();
    expect(imOriginal.mock.calls[0][0]).toBe(exchange);
    expect(imOriginal.mock.calls[0][1]).toBe(message);
  });
});
