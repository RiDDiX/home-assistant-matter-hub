import * as os from "node:os";
import {
  alexaPairingPortProblem,
  type IgnoredController,
  ignoredControllerKey,
  normalizeCompressedFabricId,
} from "@home-assistant-matter-hub/common";
import { type Environment, hex, type Logger, Time } from "@matter/general";
import { Network } from "@matter/main";
import { InteractionServer } from "@matter/main/node";
import {
  DeviceAdvertiser,
  type Fabric,
  FabricManager,
  FailsafeContext,
  MdnsService,
  MessageType,
  SessionManager,
} from "@matter/main/protocol";
import { FilteredNetwork } from "../../core/app/filtered-network.js";
import {
  collectAdvertisedAddresses,
  diffAdvertisedAddresses,
  runMdnsAddressWatchTick,
} from "../../matter/mdns-address-watch.js";
import { diagnosticEventBus } from "../diagnostics/diagnostic-event-bus.js";
import type { BridgeDataProvider } from "./bridge-data-provider.js";
import { ignoredControllers, pairingGraces } from "./ignored-controllers.js";
import { acquirePairingTrace, releasePairingTrace } from "./pairing-trace.js";
import {
  deadSessionTimeoutMs,
  PRIMING_GRACE_MS,
  parseSessionMaxAgeHours,
  ROTATION_CHECK_INTERVAL_MS,
  replacedSessionTimeoutMs,
  SESSION_MAX_AGE_HOURS_RANGE,
  seedExistingSessionStarts,
  staleSessionQuietWindowMs,
  staleSessionShouldClose,
} from "./session-rotation.js";
import {
  type SubscriptionSummary,
  summarizeSubscriptions,
} from "./subscription-summary.js";
import {
  countRecent,
  decideWedgeRotation,
  decideWedgeRotationV2,
  WEDGE_GIVE_UP_QUIET_MS,
  WEDGE_MAX_ROTATE_INTERVAL_MS,
  WEDGE_RING_SIZE,
} from "./wedge-watchdog.js";

// Marks an InteractionServer whose onNewExchange we already wrapped so re-wiring
// never stacks wrappers. A restart mints a fresh InteractionServer without the
// marker, so it gets wrapped again.
const imWrapMarker = Symbol("hamh.wedgeImWrap");

// First initiator messages that reach onNewExchange and mean the controller is
// actually consuming, not just re-subscribing. TimedRequest follow-ups ride
// the same exchange, so each type here is stamped exactly once per exchange.
const commandMessageTypes: number[] = [
  MessageType.ReadRequest,
  MessageType.WriteRequest,
  MessageType.InvokeRequest,
  MessageType.TimedRequest,
];

// On shutdown, wait at most this long for active sessions to close cleanly.
// A clean close tells the controller to drop its CASE session right away
// instead of holding a stale one until its own timeout, which is what leaves
// a controller showing the bridge as unresponsive after a restart.
const SHUTDOWN_SESSION_CLOSE_TIMEOUT_MS = 2_500;

// How often to re-check the interface addresses mDNS advertises. A dynamic ISP
// IPv6 prefix change swaps the global address behind the cached operational
// records, so poll and re-announce when the set moves (#415).
const MDNS_ADDRESS_CHECK_INTERVAL_MS = 60_000;

// Sessions the bridge closed itself, their close is no warning
const bridgeClosed = new WeakSet<object>();

// Sessions of ignored controllers the bridge turned away (#565). The
// controller keeps retrying, so their open and close are no news.
const turnedAway = new WeakSet<object>();

// A turned-away controller retries, its notice repeats at most this often.
const IGNORED_NOTICE_INTERVAL_MS = 10 * 60_000;

// Turned-away controllers the health view keeps per bridge, newest last.
const IGNORED_PEERS_MAX = 32;

// After CommissioningComplete the commissioner still reads the bridge
// structure, an older Echo took about 6 minutes for that (#543). Ignored
// controllers of the fabric that was just committed keep their sessions
// until then.
const IGNORED_COMMISSIONING_GRACE_MS = 10 * 60_000;

interface IgnoredPeer {
  peerNodeId: string;
  fabricIndex: number | null;
  compressedFabricId: string;
  peerAddress: string | null;
  lastSeenAt: number;
  lastNoticeAt?: number;
  // sessions closed without a notice of their own
  closedSinceNotice: number;
}

// Shape of a session the ignore check reads, both from the session lists and
// from exchange.session.
interface PeerSession {
  id?: unknown;
  peerNodeId?: unknown;
  fabric?: { fabricIndex?: unknown; globalId?: unknown };
  isClosing?: boolean;
  channel?: { networkAddress?: { ip?: unknown } };
}

// The IP the session's peer last sent from. The UI shows it to tell the
// controllers apart, it is no key, DHCP can move it.
function peerAddressOf(s: PeerSession): string | null {
  try {
    const ip = s.channel?.networkAddress?.ip;
    return typeof ip === "string" ? ip : null;
  } catch {
    // a closed session has no channel left
    return null;
  }
}

// Close the subscriptions first, the way matter.js closes its own sessions
// gracefully. A close deferred by open exchanges then leaves no window where
// they keep reporting on another session of the same peer (#287).
function closeGracefully(
  s: {
    initiateClose(shutdownLogic?: () => Promise<void>): Promise<void>;
    closeSubscriptions(flush?: boolean): Promise<number>;
    initiateForceClose(context: { cause: Error }): Promise<void>;
  },
  forceReason: string,
): Promise<void> {
  bridgeClosed.add(s);
  return s
    .initiateClose(async () => {
      await s.closeSubscriptions(true);
    })
    .catch(() => s.initiateForceClose({ cause: new Error(forceReason) }));
}

// Ids as matter.js logs them, so "Subscription N ..." notices map to a
// session (#543).
function subscriptionIds(s: {
  subscriptions: Iterable<{ subscriptionId: number }>;
}): string {
  return Array.from(s.subscriptions, (x) => x.subscriptionId).join(",");
}

// The same peer and fabric identity newestPeerStamp compares.
function peerKey(s: {
  peerNodeId: unknown;
  fabric?: { fabricIndex?: unknown };
}): string {
  return `${s.fabric?.fabricIndex}:${s.peerNodeId}`;
}

// Everything a bridge does to its controller sessions once the node runs:
// diagnostics, stale and dead session cleanup, rotation, the wedge watchdog
// and the mDNS address watch. Bridge and ServerModeBridge carried this twice,
// 97% identical, and every fix landed in one copy first.
export class SessionSupervisor {
  private deadSessionTimer: ReturnType<typeof setTimeout> | null = null;
  private staleSessionTimers = new Map<number, ReturnType<typeof setTimeout>>();

  // Age-based session rotation (#287): track when each session opened so an
  // aged controller session can be rotated, forcing it to re-subscribe.
  private sessionStartedAt = new Map<number, number>();
  private rotationTimer: ReturnType<typeof setInterval> | null = null;
  private maxSessionAgeMs = 0;

  // Wedge watchdog: last inbound Interaction Model request time per session,
  // keyed by the long-lived session object so it clears when the session goes
  // away. The last rotation is kept per peer, the rotated session is gone and
  // its replacement must still be throttled. silent counts the rotations since
  // the peer's last command-class request.
  private lastImRequestAt = new WeakMap<object, number>();
  private wedgeRotations = new Map<string, { at: number; silent: number }>();
  private wedgeWatchdogTimer: ReturnType<typeof setInterval> | null = null;

  // V2 shadow signals (#365): last command-class request per session, plus
  // rings of subscribe and delivery give-up times (newest WEDGE_RING_SIZE).
  private lastCommandImAt = new WeakMap<object, number>();
  // Last invoke or write to a device per peer, for the health view. stop()
  // keeps it, a bridge restart is no HAMH restart.
  private peerCommands = new Map<
    string,
    { fabricIndex: number; peerNodeId: string; at: number }
  >();
  private subscribeTimesMs = new WeakMap<object, number[]>();
  private giveUpTimesMs = new WeakMap<object, number[]>();
  private subscriptionStartedAt = new WeakMap<object, number>();
  // Sessions whose subscriptions.deleted we already hooked for give-ups.
  private wedgeHookedSessions = new WeakSet<object>();
  // matter.js ends the subscriptions before the session leaves the list
  private subscribedSessions = new WeakSet<object>();

  // Watches the advertised interface addresses so a dynamic ISP IPv6 prefix
  // change forces a fresh operational announcement (#415).
  private mdnsAddressTimer: ReturnType<typeof setInterval> | null = null;
  private advertisedAddressSnapshot: string[] = [];
  // Skip a tick while the previous one is still awaiting refresh, so a slow
  // refreshOperationalAdvertisement can't overlap and re-announce off a stale
  // snapshot.
  private mdnsCheckInFlight = false;
  private mdnsFailedRetries = 0;
  private mdnsNotifiedSnapshot: string[] | undefined;

  // Session lifecycle diagnostic handlers (non-destructive, logging only).
  // biome-ignore lint/suspicious/noExplicitAny: matter.js internal types
  private sessionDiagHandler?: (session: any, subscription: any) => void;
  // biome-ignore lint/suspicious/noExplicitAny: matter.js internal types
  private sessionAddedHandler?: (session: any) => void;
  // biome-ignore lint/suspicious/noExplicitAny: matter.js internal types
  private sessionDeletedHandler?: (session: any) => void;
  private imServerAddedHandler?: (is: InteractionServer) => void;

  // Warns when Alexa pairs on a non-5540 port, the fabric rolls back later (#401).
  // biome-ignore lint/suspicious/noExplicitAny: matter.js internal types
  private fabricAddedHandler?: (fabric: any) => void;

  private failsafeAddedHandler?: (failsafe?: FailsafeContext) => void;
  private failsafeDeletedHandler?: () => void;
  private pairingTraceHeld = false;

  // Ignored controllers this bridge turned away, by ignoredControllerKey
  // (#565), and the listener that applies a changed ignore list.
  private ignoredPeers = new Map<string, IgnoredPeer>();
  private ignoreListUnsubscribe?: () => void;
  private ignoreGraceTimer: ReturnType<typeof setTimeout> | null = null;

  // the onNewExchange wrapper outlives stop(), so it must not arm timers then;
  // a supervisor that never started counts as stopped
  private stopped = true;

  constructor(
    private readonly log: Logger,
    // only ever server.env.get(...), so both node types fit
    private readonly server: { env: Environment },
    private readonly dataProvider: BridgeDataProvider,
    // the diagnostic events need the real bridge data getter, its device
    // count comes from the aggregator on one side and the node on the other
    private readonly bridgeInfo: () => { id: string; name: string },
    private readonly defaultMaxAgeHours: number,
  ) {}

  // before server.start(), so nothing the node takes in goes unseen;
  // rewiring is idempotent
  start(): void {
    this.stopped = false;
    this.wireSessionDiagnostics();
    this.watchIgnoreList();
    // a grace that ran into a restart of this bridge still ends on time
    this.armPairingGraceTimer();
    this.wireFabricWarnings();
    this.wirePairingTrace();
    this.startSessionRotation();
    this.startWedgeWatchdog();
    this.startMdnsAddressWatch();
  }

  // before server.cancel(); unwireSessionDiagnostics also stops the timers
  stop(): void {
    this.stopped = true;
    this.ignoreListUnsubscribe?.();
    this.ignoreListUnsubscribe = undefined;
    this.ignoredPeers.clear();
    // the grace itself outlives a restart, see pairingGraces
    if (this.ignoreGraceTimer) {
      clearTimeout(this.ignoreGraceTimer);
      this.ignoreGraceTimer = null;
    }
    this.unwireSessionDiagnostics();
    this.unwireFabricWarnings();
    this.unwirePairingTrace();
    this.holdPairingTrace(false);
    this.wedgeRotations.clear();
  }

  // matter.js rethrows an observer error into the emitter, so a supervisor
  // handler must never throw into a session add or remove
  private guarded<A extends unknown[]>(
    what: string,
    fn: (...args: A) => void,
  ): (...args: A) => void {
    return (...args) => {
      try {
        fn(...args);
      } catch (e) {
        this.log.warn(`${what} failed:`, e);
      }
    };
  }

  // one bridge data read per event, the getter builds the whole bridge state
  private bridgeIds(): { bridgeId: string; bridgeName: string } {
    const { id, name } = this.bridgeInfo();
    return { bridgeId: id, bridgeName: name };
  }

  // bridge config changed while running
  reconfigure(): void {
    // nothing would clear the intervals after stop()
    if (this.stopped) return;
    this.startSessionRotation();
    this.startWedgeWatchdog();
  }

  getSessionInfo(): {
    sessions: Array<{
      id: number;
      peerNodeId: string;
      fabricIndex: number | null;
      compressedFabricId: string | null;
      peerAddress: string | null;
      subscriptionCount: number;
      subscriptions: SubscriptionSummary[];
      lastActiveMsAgo: number | null;
      lastAnyActivityMsAgo: number | null;
      lastImRequestMsAgo: number | null;
      lastCommandImRequestMsAgo: number | null;
      subscribesLast30Min: number;
      giveUpsLast30Min: number;
      wedgeV2WouldRotate: boolean;
      isPeerActive: boolean;
      ageMsFromOpen: number | null;
    }>;
    totalSessions: number;
    totalSubscriptions: number;
    fabrics: Array<{
      fabricIndex: number;
      sessions: number;
      subscriptions: number;
    }>;
    ignoredPeers: Array<{
      peerNodeId: string;
      fabricIndex: number | null;
      compressedFabricId: string;
      peerAddress: string | null;
      lastSeenMsAgo: number;
    }>;
    lastCommands: Array<{
      fabricIndex: number;
      peerNodeId: string;
      lastCommandMsAgo: number;
    }>;
  } {
    try {
      const sessionManager = this.server.env.get(SessionManager);
      const sessions = [...sessionManager.sessions];
      let totalSubscriptions = 0;
      const fabricMap = new Map<
        number,
        { sessions: number; subscriptions: number }
      >();
      const sessionList = sessions.map((s) => {
        const subCount = s.subscriptions.size;
        totalSubscriptions += subCount;
        // Scope descriptor per subscription so the health view can tell a
        // whole-node wildcard from an endpoint-specific one (#365 class).
        const subscriptions = summarizeSubscriptions(s.subscriptions);
        const fi =
          typeof s.fabric?.fabricIndex === "number"
            ? s.fabric.fabricIndex
            : null;
        if (fi !== null) {
          const existing = fabricMap.get(fi) ?? {
            sessions: 0,
            subscriptions: 0,
          };
          existing.sessions++;
          existing.subscriptions += subCount;
          fabricMap.set(fi, existing);
        }
        // #365: per-session liveness so a wedged subscription (counted alive
        // but the controller stopped processing) can be told from a healthy
        // one. activeTimestamp advances only on inbound from the peer.
        const nowMs = Date.now();
        const lastActiveMsAgo =
          typeof s.activeTimestamp === "number" && s.activeTimestamp > 0
            ? Time.nowUs - s.activeTimestamp
            : null;
        const lastAnyActivityMsAgo =
          typeof s.timestamp === "number" ? Time.nowUs - s.timestamp : null;
        const lastImAt = this.lastImRequestAt.get(s);
        const lastImRequestMsAgo = lastImAt != null ? nowMs - lastImAt : null;
        const startedAt = this.sessionStartedAt.get(s.id);
        // V2 shadow signals (#365): command silence, subscribe/give-up churn
        // and what the v2 rule would decide right now.
        const lastCmdAt = this.lastCommandImAt.get(s);
        const lastCommandImRequestMsAgo =
          lastCmdAt != null ? nowMs - lastCmdAt : null;
        const subscribeTimes = this.subscribeTimesMs.get(s) ?? [];
        const giveUpTimes = this.giveUpTimesMs.get(s) ?? [];
        const lastRotatedAt = this.wedgeRotations.get(peerKey(s))?.at;
        const peerCmdAt = this.newestPeerStamp(
          this.lastCommandImAt,
          s,
          sessions,
        );
        const wedgeV2WouldRotate = decideWedgeRotationV2({
          subscriptionCount: subCount,
          sessionAgeMs: startedAt != null ? nowMs - startedAt : 0,
          commandSilenceMs: peerCmdAt != null ? nowMs - peerCmdAt : null,
          subscribeTimesMs: subscribeTimes,
          giveUpTimesMs: giveUpTimes,
          nowMs,
          lastRotatedMsAgo:
            lastRotatedAt != null ? nowMs - lastRotatedAt : null,
        });
        return {
          id: s.id,
          peerNodeId: String(s.peerNodeId),
          fabricIndex: fi,
          compressedFabricId:
            normalizeCompressedFabricId(s.fabric?.globalId) ?? null,
          peerAddress: peerAddressOf(s),
          subscriptionCount: subCount,
          subscriptions,
          lastActiveMsAgo,
          lastAnyActivityMsAgo,
          lastImRequestMsAgo,
          lastCommandImRequestMsAgo,
          subscribesLast30Min: countRecent(subscribeTimes, nowMs),
          giveUpsLast30Min: countRecent(giveUpTimes, nowMs),
          wedgeV2WouldRotate,
          isPeerActive: Boolean(s.isPeerActive),
          ageMsFromOpen: startedAt != null ? nowMs - startedAt : null,
        };
      });
      const fabrics = [...fabricMap.entries()].map(([fabricIndex, data]) => ({
        fabricIndex,
        sessions: data.sessions,
        subscriptions: data.subscriptions,
      }));
      return {
        sessions: sessionList,
        totalSessions: sessions.length,
        totalSubscriptions,
        fabrics,
        ignoredPeers: this.ignoredPeerInfo(),
        lastCommands: this.lastCommandInfo(),
      };
    } catch {
      return {
        sessions: [],
        totalSessions: 0,
        totalSubscriptions: 0,
        fabrics: [],
        ignoredPeers: this.ignoredPeerInfo(),
        lastCommands: this.lastCommandInfo(),
      };
    }
  }

  // Ignored controllers this bridge turned away, so the health view can show
  // them as ignored instead of simply gone (#565).
  private ignoredPeerInfo() {
    const now = Date.now();
    return [...this.ignoredPeers.values()].map((p) => ({
      peerNodeId: p.peerNodeId,
      fabricIndex: p.fabricIndex,
      compressedFabricId: p.compressedFabricId,
      peerAddress: p.peerAddress,
      lastSeenMsAgo: now - p.lastSeenAt,
    }));
  }

  // A removed fabric drops out here, a factory reset clears the fabric table
  // without an event.
  private lastCommandInfo() {
    try {
      const fabrics = this.server.env.maybeGet(FabricManager)?.fabrics;
      if (fabrics) {
        const live = new Set<number>(fabrics.map((f) => f.fabricIndex));
        for (const [key, { fabricIndex }] of this.peerCommands) {
          if (!live.has(fabricIndex)) this.peerCommands.delete(key);
        }
      }
    } catch {
      // FabricManager not yet available
    }
    const now = Time.nowUs;
    return [...this.peerCommands.values()].map((c) => ({
      fabricIndex: c.fabricIndex,
      peerNodeId: c.peerNodeId,
      lastCommandMsAgo: Math.round(now - c.at),
    }));
  }

  private wireSessionDiagnostics() {
    // Drop any existing listener first, or a restart stacks a second handler
    // and every session close is logged twice.
    this.unwireSessionDiagnostics();
    try {
      const sessionManager = this.server.env.get(SessionManager);
      seedExistingSessionStarts(this.sessionStartedAt, sessionManager.sessions);
      const hookGiveUpsWithPeers = (sess: {
        peerNodeId?: unknown;
        fabric?: { fabricIndex?: unknown };
        subscriptions?: {
          deleted?: { on?: (fn: (sub: unknown) => void) => void };
        };
      }) =>
        this.hookSubscriptionGiveUps(sess, () =>
          [...sessionManager.sessions].filter(
            (s) =>
              s.peerNodeId === sess.peerNodeId &&
              s.fabric?.fabricIndex === sess.fabric?.fabricIndex,
          ),
        );
      // Sessions alive before the wire (controller connected during startup)
      // must be watched too, the added event already fired without us.
      for (const sess of sessionManager.sessions) {
        hookGiveUpsWithPeers(sess);
        if (sess.subscriptions.size > 0) this.subscribedSessions.add(sess);
      }
      const reportTotals = (session: {
        id: number;
        peerNodeId: unknown;
        subscriptions: { size: number };
      }) => {
        const sessions = [...sessionManager.sessions];
        let totalSubs = 0;
        for (const s of sessions) {
          totalSubs += s.subscriptions.size;
        }
        if (session.subscriptions.size > 0) {
          this.subscribedSessions.add(session);
        }
        this.log.debug(
          `Session ${session.id} (peer ${session.peerNodeId}): subscriptions=${session.subscriptions.size} | total: sessions=${sessions.length} subscriptions=${totalSubs}`,
        );
        diagnosticEventBus.emit(
          "subscription_changed",
          `Session ${session.id}: ${session.subscriptions.size} subs (total ${totalSubs})`,
          {
            ...this.bridgeIds(),
            details: {
              sessionId: session.id,
              sessionSubs: session.subscriptions.size,
              totalSessions: sessions.length,
              totalSubs,
            },
          },
        );
        if (totalSubs === 0 && sessions.length > 0) {
          this.log.info(
            `All subscriptions lost, ${sessions.length} session(s) still active, waiting for controller to re-subscribe`,
          );
          if (!this.deadSessionTimer) {
            const timeoutMs = deadSessionTimeoutMs(
              this.dataProvider.featureFlags,
            );
            this.deadSessionTimer = setTimeout(() => {
              this.deadSessionTimer = null;
              this.closeDeadSessions();
            }, timeoutMs);
            this.log.info(
              `Scheduled dead session cleanup in ${timeoutMs / 1000}s`,
            );
          }
        } else if (totalSubs > 0 && this.deadSessionTimer) {
          clearTimeout(this.deadSessionTimer);
          this.deadSessionTimer = null;
          this.log.info(
            "Subscriptions recovered, canceled dead session cleanup",
          );
        }
      };
      const handler = (session: Parameters<typeof reportTotals>[0]) => {
        // A subscription moving to a newer session is a delete then an add,
        // so look at an empty bridge again once the add had its turn.
        if (
          session.subscriptions.size === 0 &&
          [...sessionManager.sessions].every((s) => s.subscriptions.size === 0)
        ) {
          queueMicrotask(() => {
            // No matter.js observer around us here, a throw would be uncaught
            try {
              if (this.sessionDiagHandler === wired) reportTotals(session);
            } catch (e) {
              this.log.warn("Deferred subscription report failed:", e);
            }
          });
        } else {
          reportTotals(session);
        }
        // Per-session stale tracking: schedule cleanup for individual
        // sessions that lose all subscriptions even when the bridge
        // as a whole still has active subscriptions from other peers.
        if (
          session.subscriptions.size === 0 &&
          !this.staleSessionTimers.has(session.id)
        ) {
          this.staleSessionTimers.set(
            session.id,
            setTimeout(() => {
              this.staleSessionTimers.delete(session.id);
              this.closeStaleSession(session.id);
            }, deadSessionTimeoutMs(this.dataProvider.featureFlags)),
          );
        } else if (
          session.subscriptions.size > 0 &&
          this.staleSessionTimers.has(session.id)
        ) {
          clearTimeout(this.staleSessionTimers.get(session.id)!);
          this.staleSessionTimers.delete(session.id);
        }
      };
      const wired = this.guarded("Subscription change handling", handler);
      this.sessionDiagHandler = wired;
      sessionManager.subscriptionsChanged.on(this.sessionDiagHandler);

      const onAdded = (newSession: {
        id: number;
        peerNodeId: unknown;
        fabric?: { fabricIndex: unknown; globalId?: unknown };
        subscriptions?: {
          deleted?: { on?: (fn: (sub: unknown) => void) => void };
        };
      }) => {
        const ignored = ignoredControllers.find(
          newSession.fabric?.globalId,
          newSession.peerNodeId,
        );
        if (ignored && !this.pairingExempt(newSession)) {
          // after the matter.js observers, the handshake is still finishing
          queueMicrotask(() => {
            try {
              this.turnAway(newSession, ignored);
            } catch (e) {
              this.log.debug(`Ignored controller close failed: ${e}`);
            }
          });
          return;
        }
        this.sessionStartedAt.set(newSession.id, Date.now());
        hookGiveUpsWithPeers(newSession);
        this.log.info(
          `Session opened: id=${newSession.id} peer=${newSession.peerNodeId}`,
        );
        diagnosticEventBus.emit(
          "session_opened",
          `Session ${newSession.id} opened (peer ${newSession.peerNodeId})`,
          {
            ...this.bridgeIds(),
            details: { sessionId: newSession.id },
          },
        );
        // Clean up stale sessions from the same peer that have lost all
        // subscriptions. matter.js 0.16.10 CaseServer does not close
        // previous sessions when establishing a new CASE session, causing
        // unbounded session accumulation over time (#105).
        for (const s of [...sessionManager.sessions]) {
          if (
            s !== newSession &&
            !s.isClosing &&
            s.peerNodeId === newSession.peerNodeId &&
            s.fabric?.fabricIndex === newSession.fabric?.fabricIndex &&
            s.subscriptions.size === 0
          ) {
            // A subscription only counts once its priming report finished,
            // so closing here would abort a controller mid-interview. Hand
            // the session to the stale timer instead: it keeps anything that
            // gained subscriptions and still closes a dead one.
            this.log.info(
              `Session ${s.id} (peer ${s.peerNodeId}, 0 subs) replaced by session ${newSession.id}, closing it once it goes quiet`,
            );
            // Replace any shorter timer armed earlier, it would fire mid
            // priming.
            const staleId = s.id;
            const armed = this.staleSessionTimers.get(staleId);
            if (armed) clearTimeout(armed);
            this.staleSessionTimers.set(
              staleId,
              setTimeout(() => {
                this.staleSessionTimers.delete(staleId);
                // keep the priming floor across re-arms
                this.closeStaleSession(staleId, PRIMING_GRACE_MS);
              }, replacedSessionTimeoutMs(this.dataProvider.featureFlags)),
            );
          }
        }
        // Older sessions that still hold subscriptions stay open: matter.js
        // moves those subscriptions to a newer session with the same CATs or
        // ends them itself, which hands the emptied session to the stale timer.
      };
      this.sessionAddedHandler = this.guarded("Session open handling", onAdded);
      const onDeleted = (session: {
        id: number;
        peerNodeId: unknown;
        fabric?: { fabricIndex?: unknown };
        isPase?: boolean;
      }) => {
        this.sessionStartedAt.delete(session.id);
        // its timer has nothing left to close
        const armed = this.staleSessionTimers.get(session.id);
        if (armed) {
          clearTimeout(armed);
          this.staleSessionTimers.delete(session.id);
        }
        if (turnedAway.has(session)) {
          this.log.debug(
            `Session closed: id=${session.id} peer=${session.peerNodeId} (ignored controller)`,
          );
          return;
        }
        const sessions = [...sessionManager.sessions];
        // only a subscribed peer losing its last session to something the
        // bridge did not start is worth a warning
        const unexpected =
          !bridgeClosed.has(session) &&
          !session.isPase &&
          this.subscribedSessions.has(session) &&
          !sessions.some((s) => peerKey(s) === peerKey(session));
        this.log[unexpected ? "warn" : "info"](
          `Session closed: id=${session.id} peer=${session.peerNodeId} | remaining sessions=${sessions.length}`,
        );
        diagnosticEventBus.emit(
          "session_closed",
          `Session ${session.id} closed (peer ${session.peerNodeId})`,
          {
            ...this.bridgeIds(),
            details: {
              sessionId: session.id,
              remainingSessions: sessions.length,
            },
          },
        );
      };
      this.sessionDeletedHandler = this.guarded(
        "Session close handling",
        onDeleted,
      );
      sessionManager.sessions.added.on(this.sessionAddedHandler);
      sessionManager.sessions.deleted.on(this.sessionDeletedHandler);
      this.wireImRequestTracking();
    } catch {
      // SessionManager not yet available
    }
  }

  // Stamp the time of every inbound Interaction Model request per session by
  // wrapping InteractionServer.onNewExchange. The wedge watchdog reads these to
  // tell a live-but-consuming controller from one that only keeps acking.
  private wireImRequestTracking() {
    try {
      this.wrapImRequests(this.server.env.get(InteractionServer));
    } catch {
      // InteractionServer not yet available
    }
    // the node installs it during server.start(), wrap it before any exchange
    try {
      this.imServerAddedHandler = this.guarded(
        "IM request tracking",
        (is: InteractionServer) => this.wrapImRequests(is),
      );
      this.server.env
        .eventsFor(InteractionServer)
        .added.on(this.imServerAddedHandler);
    } catch {
      // environment not available
    }
  }

  private wrapImRequests(is: InteractionServer) {
    const marked = is as unknown as Record<symbol, unknown>;
    if (marked[imWrapMarker]) {
      return;
    }
    const original = is.onNewExchange.bind(is);
    is.onNewExchange = (exchange, message) => {
      // An ignored controller gets nothing served, also not on a session
      // whose handshake still runs and so never passed the added hook (#565).
      try {
        const session = exchange.session as PeerSession | undefined;
        const ignored =
          session &&
          ignoredControllers.find(session.fabric?.globalId, session.peerNodeId);
        if (session && ignored && this.turnAway(session, ignored)) {
          return exchange.close(new Error("ignored controller"));
        }
      } catch (e) {
        this.log.debug(`Ignored controller check failed: ${e}`);
      }
      // bookkeeping must never swallow the request
      try {
        const session = exchange.session;
        if (session) {
          const now = Date.now();
          this.lastImRequestAt.set(session, now);
          const type = message?.payloadHeader?.messageType;
          if (type === MessageType.SubscribeRequest) {
            this.pushWedgeRing(this.subscribeTimesMs, session, now);
            this.armSubscribeWatchdog(session);
          } else if (type != null && commandMessageTypes.includes(type)) {
            this.lastCommandImAt.set(session, now);
            const rotation = this.wedgeRotations.get(peerKey(session));
            if (rotation) rotation.silent = 0;
          }
        }
      } catch (e) {
        this.log.debug(`IM request tracking failed: ${e}`);
      }
      return original(exchange, message);
    };
    // onNewExchange has no decoded request yet, these two do
    const { handleInvokeRequest, handleWriteRequest } = is;
    is.handleInvokeRequest = (exchange, request, ...rest) => {
      this.trackPeerCommand(exchange.session, () =>
        request.invokeRequests.map((r) => r.commandPath.endpointId),
      );
      return handleInvokeRequest.call(is, exchange, request, ...rest);
    };
    is.handleWriteRequest = (exchange, request, ...rest) => {
      this.trackPeerCommand(exchange.session, () =>
        request.writeRequests.map((r) => r.path.endpointId),
      );
      return handleWriteRequest.call(is, exchange, request, ...rest);
    };
    marked[imWrapMarker] = true;
  }

  // Pairing, fabric labels, ACLs and the rest of the administration address
  // the root endpoint, devices never do. A group command names no endpoint.
  private trackPeerCommand(
    session: PeerSession & { peerNodeId: unknown },
    endpoints: () => (number | undefined)[],
  ) {
    try {
      const fabricIndex = session.fabric?.fabricIndex;
      if (
        typeof fabricIndex !== "number" ||
        endpoints().every((endpoint) => endpoint === 0)
      ) {
        return;
      }
      this.peerCommands.set(peerKey(session), {
        fabricIndex,
        peerNodeId: String(session.peerNodeId),
        at: Time.nowUs,
      });
    } catch (e) {
      this.log.debug(`Command tracking failed: ${e}`);
    }
  }

  // Apply the ignore list now and on every change (#565): close the sessions
  // of every ignored controller, and forget turned-away controllers that are
  // no longer ignored.
  private watchIgnoreList() {
    this.ignoreListUnsubscribe?.();
    const apply = () => {
      for (const [key, peer] of this.ignoredPeers) {
        if (
          !ignoredControllers.find(peer.compressedFabricId, peer.peerNodeId)
        ) {
          this.ignoredPeers.delete(key);
        }
      }
      this.closeIgnoredSessions();
    };
    this.ignoreListUnsubscribe = ignoredControllers.subscribe(apply);
    apply();
  }

  // The failsafe added a fabric and CommissioningComplete committed it: its
  // ignored controllers keep their sessions for the grace (#565). Expiry and
  // rollback never get here.
  private startPairingGrace(compressedFabricId: string) {
    pairingGraces.start(
      this.dataProvider.id,
      compressedFabricId,
      Date.now() + IGNORED_COMMISSIONING_GRACE_MS,
    );
    this.armPairingGraceTimer();
  }

  // close what a grace let through once it ends, then wait for the next one
  private armPairingGraceTimer() {
    if (this.ignoreGraceTimer) {
      clearTimeout(this.ignoreGraceTimer);
      this.ignoreGraceTimer = null;
    }
    const remaining = pairingGraces.nextEndMs(this.dataProvider.id);
    if (this.stopped || remaining <= 0) return;
    this.ignoreGraceTimer = setTimeout(() => {
      this.ignoreGraceTimer = null;
      this.closeIgnoredSessions();
      this.armPairingGraceTimer();
    }, remaining);
  }

  // An ignored controller is let through only when its fabric is the one
  // this bridge is being paired into: while the failsafe that added the
  // fabric is armed, and for the grace after CommissioningComplete. Ignored
  // controllers of other fabrics are turned away at once, also during a
  // failsafe.
  private pairingExempt(session: PeerSession): boolean {
    const fabric = normalizeCompressedFabricId(session.fabric?.globalId);
    if (fabric === undefined) return false;
    return (
      fabric === this.fabricBeingPaired() ||
      pairingGraces.covers(this.dataProvider.id, fabric)
    );
  }

  // The fabric the armed failsafe added through AddNOC, not one it only
  // updates.
  private fabricBeingPaired(): string | undefined {
    try {
      const failsafe = this.server.env.maybeGet(FailsafeContext);
      if (
        failsafe === undefined ||
        failsafe.fabricIndex === undefined ||
        failsafe.forUpdateNoc
      ) {
        return undefined;
      }
      return normalizeCompressedFabricId(failsafe.associatedFabric?.globalId);
    } catch {
      return undefined;
    }
  }

  // A grace starts only once the fabric is committed.
  private watchCommissioning(failsafe?: FailsafeContext) {
    try {
      failsafe?.commissioned.on(
        this.guarded("Commissioning grace", () => {
          if (failsafe.fabricIndex === undefined || failsafe.forUpdateNoc) {
            return;
          }
          const fabric = normalizeCompressedFabricId(
            failsafe.associatedFabric?.globalId,
          );
          if (fabric !== undefined) this.startPairingGrace(fabric);
        }),
      );
    } catch (e) {
      this.log.debug(`Commissioning watch failed: ${e}`);
    }
  }

  private closeIgnoredSessions() {
    try {
      const sessionManager = this.server.env.get(SessionManager);
      for (const s of [...sessionManager.sessions]) {
        const ignored = ignoredControllers.find(
          s.fabric?.globalId,
          s.peerNodeId,
        );
        if (ignored) this.turnAway(s, ignored);
      }
    } catch {
      // SessionManager not yet available or disposed
    }
  }

  // Close a session of an ignored controller (#565). The close is silent, as
  // with a firewall: after a CloseSession a matter.js controller re-established
  // the session about 300 times a second, without one it first runs into its
  // own timeouts. It still retries, so the notice repeats at most every
  // IGNORED_NOTICE_INTERVAL_MS per controller. Returns false while
  // pairingExempt(): the controller the ecosystem picked to pair this bridge
  // must be able to finish, its sessions close once the grace ends.
  private turnAway(session: PeerSession, entry: IgnoredController): boolean {
    if (turnedAway.has(session)) return true;
    if (this.pairingExempt(session)) return false;
    turnedAway.add(session);
    const now = Date.now();
    const key = ignoredControllerKey(entry.compressedFabricId, entry.nodeId);
    const fabricIndex =
      typeof session.fabric?.fabricIndex === "number"
        ? session.fabric.fabricIndex
        : null;
    const known = this.ignoredPeers.get(key);
    const peer: IgnoredPeer = {
      peerNodeId: entry.nodeId,
      compressedFabricId: entry.compressedFabricId,
      fabricIndex,
      peerAddress: peerAddressOf(session) ?? known?.peerAddress ?? null,
      lastSeenAt: now,
      lastNoticeAt: known?.lastNoticeAt,
      closedSinceNotice: known?.closedSinceNotice ?? 0,
    };
    // re-insert so the oldest controller is the first to drop out; the
    // wrapped onNewExchange outlives stop(), which already cleared the rows
    if (!this.stopped) {
      this.ignoredPeers.delete(key);
      this.ignoredPeers.set(key, peer);
      if (this.ignoredPeers.size > IGNORED_PEERS_MAX) {
        const oldest = this.ignoredPeers.keys().next().value;
        if (oldest !== undefined) this.ignoredPeers.delete(oldest);
      }
    }
    if (
      peer.lastNoticeAt === undefined ||
      now - peer.lastNoticeAt >= IGNORED_NOTICE_INTERVAL_MS
    ) {
      const address = peer.peerAddress ? ` at ${peer.peerAddress}` : "";
      const since = peer.closedSinceNotice
        ? `, ${peer.closedSinceNotice} more closed since the last notice`
        : "";
      this.log.info(
        `Ignored controller (peer ${session.peerNodeId}, fabric ${session.fabric?.fabricIndex}${address}): closing session ${session.id}${since}`,
      );
      peer.lastNoticeAt = now;
      peer.closedSinceNotice = 0;
    } else {
      peer.closedSinceNotice++;
    }
    const closable = session as PeerSession & {
      initiateForceClose?: (context: { cause: Error }) => Promise<void>;
    };
    if (
      closable.isClosing ||
      typeof closable.initiateForceClose !== "function"
    ) {
      return true;
    }
    closable
      .initiateForceClose({ cause: new Error("ignored controller") })
      .catch(() => {});
    return true;
  }

  // Keep only the newest WEDGE_RING_SIZE timestamps per session.
  private pushWedgeRing(
    ring: WeakMap<object, number[]>,
    session: object,
    now: number,
  ) {
    const times = ring.get(session) ?? [];
    times.push(now);
    if (times.length > WEDGE_RING_SIZE) {
      times.splice(0, times.length - WEDGE_RING_SIZE);
    }
    ring.set(session, times);
  }

  // Watch this session's subscriptions for server-side delivery give-ups
  // (#365 v2 shadow). isTerminated true fires both on a peer cancel and on
  // the 3-strikes delivery give-up; only the give-up arrives without a
  // coincident inbound IM request, so that is the discriminator.
  private hookSubscriptionGiveUps(
    session: {
      id?: unknown;
      peerNodeId?: unknown;
      fabric?: { fabricIndex?: unknown };
      isClosing?: boolean;
      subscriptions?: {
        added?: { on?: (fn: (sub: unknown) => void) => void };
        deleted?: { on?: (fn: (sub: unknown) => void) => void };
      };
    },
    peerSessions?: () => Iterable<object>,
  ) {
    const key = session as object;
    if (this.wedgeHookedSessions.has(key)) {
      return;
    }
    const deleted = session.subscriptions?.deleted;
    if (typeof deleted?.on !== "function") {
      return;
    }
    this.wedgeHookedSessions.add(key);
    session.subscriptions?.added?.on?.(
      this.guarded("Subscription start tracking", (sub) => {
        if (sub) this.subscriptionStartedAt.set(sub as object, Date.now());
      }),
    );
    const onDeleted = (sub: unknown) => {
      if ((sub as { isTerminated?: boolean })?.isTerminated !== true) {
        return;
      }
      const now = Date.now();
      const fresh = (s: object) => {
        const at = this.lastImRequestAt.get(s);
        return at != null && now - at <= WEDGE_GIVE_UP_QUIET_MS;
      };
      // Fresh inbound alongside the termination: a peer cancel, not a
      // give-up. keepSubscriptions=false on a sibling session cancels this
      // session's subs too and stamps only the sibling, so the whole peer
      // has to be quiet before this counts.
      if (fresh(key)) {
        return;
      }
      for (const s of peerSessions?.() ?? []) {
        if (s !== key && fresh(s)) {
          return;
        }
      }
      this.pushWedgeRing(this.giveUpTimesMs, key, now);
      // Cross-checkable against matter.js "Giving up on subscription" notices:
      // a recorded give-up WITHOUT that notice was an InvalidSubscription or
      // Failure answer from a live controller, not a delivery give-up.
      const subscriptionId = (sub as { subscriptionId?: number })
        ?.subscriptionId;
      this.log.debug(`wedge v2 give-up recorded sub=${subscriptionId}`);
      // A closing session ends its subscriptions itself, HAMH rotations included.
      if (session.isClosing) {
        return;
      }
      const startedAt = this.subscriptionStartedAt.get(sub as object);
      const lived =
        startedAt != null ? `${Math.round((now - startedAt) / 1000)}s` : "?s";
      this.log.info(
        `Subscription ${subscriptionId != null ? hex.fixed(subscriptionId, 8) : "?"} on session ${session.id} (peer ${session.peerNodeId}, fabric ${session.fabric?.fabricIndex}) ended after ${lived}`,
      );
    };
    deleted.on(this.guarded("Subscription end tracking", onDeleted));
  }

  // A subscription that dies before its first report never joins the session,
  // so no event fires to reap the session (#487).
  private armSubscribeWatchdog(session: { id?: unknown }) {
    if (this.stopped) return;
    const sessionId = session.id;
    if (typeof sessionId !== "number") return;
    // Replace any shorter timer armed earlier, it would fire mid priming.
    const armed = this.staleSessionTimers.get(sessionId);
    if (armed) clearTimeout(armed);
    this.staleSessionTimers.set(
      sessionId,
      setTimeout(() => {
        this.staleSessionTimers.delete(sessionId);
        this.closeStaleSession(sessionId, PRIMING_GRACE_MS);
      }, replacedSessionTimeoutMs(this.dataProvider.featureFlags)),
    );
  }

  // A commissioner holds no subscription while the failsafe is armed, and
  // the fast quiet window would close it mid commissioning.
  private failsafeArmed(): boolean {
    try {
      return this.server.env.has(FailsafeContext);
    } catch {
      return false;
    }
  }

  private closeStaleSession(sessionId: number, minQuietMs = 0) {
    try {
      const sessionManager = this.server.env.get(SessionManager);
      for (const s of [...sessionManager.sessions]) {
        if (s.id !== sessionId || s.isClosing || s.subscriptions.size > 0) {
          continue;
        }
        const idleSec = Math.round((Time.nowUs - s.timestamp) / 1000);
        if (
          this.failsafeArmed() ||
          !staleSessionShouldClose(
            s,
            Math.max(
              staleSessionQuietWindowMs(this.dataProvider.featureFlags),
              minQuietMs,
            ),
          )
        ) {
          // 0 subs but recent traffic: the peer is recovering, not dead.
          // Re-arm and only close once it goes quiet, so a controller can
          // re-subscribe on this session instead of being forced offline (#287/#398).
          this.log.info(
            `Keeping session ${s.id} (peer ${s.peerNodeId}, 0 subs, last traffic ${idleSec}s ago)`,
          );
          const armed = this.staleSessionTimers.get(sessionId);
          if (armed) clearTimeout(armed);
          this.staleSessionTimers.set(
            sessionId,
            setTimeout(() => {
              this.staleSessionTimers.delete(sessionId);
              // carry the floor, or the re-arm drops back to no quiet window
              this.closeStaleSession(sessionId, minQuietMs);
            }, deadSessionTimeoutMs(this.dataProvider.featureFlags)),
          );
          break;
        }
        this.log.info(
          `Closing stale session ${s.id} (peer ${s.peerNodeId}, no subscriptions, no traffic for ${idleSec}s)`,
        );
        bridgeClosed.add(s);
        s.initiateClose()
          .catch(() => {
            // Graceful close failed (peer unreachable), force-close locally
            return s.initiateForceClose({
              cause: new Error("graceful close failed, forcing"),
            });
          })
          .catch(() => {});
        break;
      }
    } catch (e) {
      // SessionManager may be disposed
      this.log.debug(`Stale session ${sessionId} close skipped: ${e}`);
    }
  }

  private closeDeadSessions() {
    try {
      const sessionManager = this.server.env.get(SessionManager);
      const sessions = [...sessionManager.sessions];
      const closes: Promise<void>[] = [];
      let kept = 0;
      for (const s of sessions) {
        if (s.isClosing || s.subscriptions.size > 0) {
          continue;
        }
        // A per-session timer already owns this one, and it may be priming
        // right now, which shows as 0 subscriptions (#424).
        if (this.staleSessionTimers.has(s.id)) {
          continue;
        }
        const idleSec = Math.round((Time.nowUs - s.timestamp) / 1000);
        if (
          this.failsafeArmed() ||
          !staleSessionShouldClose(
            s,
            staleSessionQuietWindowMs(this.dataProvider.featureFlags),
          )
        ) {
          // Recent traffic: leave it so the peer can re-subscribe (#287/#398).
          this.log.info(
            `Keeping session ${s.id} (peer ${s.peerNodeId}, 0 subs, last traffic ${idleSec}s ago)`,
          );
          kept++;
          continue;
        }
        this.log.info(
          `Closing dead session ${s.id} (peer ${s.peerNodeId}, no subscriptions, no traffic for ${idleSec}s)`,
        );
        bridgeClosed.add(s);
        closes.push(
          s.initiateClose().catch(() => {
            // Graceful close failed (peer unreachable), force-close locally
            return s.initiateForceClose({
              cause: new Error("graceful close failed, forcing"),
            });
          }),
        );
      }
      void Promise.allSettled(closes);
      if (kept > 0 && !this.deadSessionTimer) {
        // Some peers are still active; re-check after another interval.
        this.deadSessionTimer = setTimeout(() => {
          this.deadSessionTimer = null;
          this.closeDeadSessions();
        }, deadSessionTimeoutMs(this.dataProvider.featureFlags));
      }
    } catch {
      // SessionManager may be disposed
    }
  }

  // Close every active session on shutdown so each controller is told to drop
  // its CASE session instead of being left with a stale one. Subscriptions
  // are closed first like in rotation, and the wait (capped) lets the close
  // reach the peer before the server is canceled.
  async closeActiveSessions() {
    try {
      const sessionManager = this.server.env.get(SessionManager);
      const closes: Promise<void>[] = [];
      for (const s of [...sessionManager.sessions]) {
        if (s.isClosing) {
          continue;
        }
        closes.push(closeGracefully(s, "graceful close failed, forcing"));
      }
      if (closes.length === 0) {
        return;
      }
      this.log.info(`Closing ${closes.length} active session(s) on shutdown`);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, SHUTDOWN_SESSION_CLOSE_TIMEOUT_MS);
      });
      try {
        await Promise.race([Promise.allSettled(closes), timeout]);
      } finally {
        // Clear the timer so it can't keep the event loop alive once the
        // closes settle first.
        clearTimeout(timer);
      }
    } catch {
      // SessionManager may be disposed
    }
  }

  private unwireSessionDiagnostics() {
    try {
      const sessionManager = this.server.env.get(SessionManager);
      if (this.sessionDiagHandler) {
        sessionManager.subscriptionsChanged.off(this.sessionDiagHandler);
      }
      if (this.sessionAddedHandler) {
        sessionManager.sessions.added.off(this.sessionAddedHandler);
      }
      if (this.sessionDeletedHandler) {
        sessionManager.sessions.deleted.off(this.sessionDeletedHandler);
      }
    } catch {
      // Already disposed
    }
    try {
      if (this.imServerAddedHandler) {
        this.server.env
          .eventsFor(InteractionServer)
          .added.off(this.imServerAddedHandler);
      }
    } catch {
      // Already disposed
    }
    this.sessionDiagHandler = undefined;
    this.sessionAddedHandler = undefined;
    this.sessionDeletedHandler = undefined;
    this.imServerAddedHandler = undefined;
    if (this.deadSessionTimer) {
      clearTimeout(this.deadSessionTimer);
      this.deadSessionTimer = null;
    }
    for (const timer of this.staleSessionTimers.values()) {
      clearTimeout(timer);
    }
    this.staleSessionTimers.clear();
    this.stopSessionRotation();
    this.stopWedgeWatchdog();
    this.stopMdnsAddressWatch();
    this.sessionStartedAt.clear();
  }

  // Warn at the fabric-added event when Alexa pairs on a non-5540 port. Alexa
  // completes AddNOC but never CASEs, so the fabric rolls back on failsafe
  // expiry ~20s later and the committed-fabric warning path never sees it (#401).
  private wireFabricWarnings() {
    // Drop the old listener first so a restart does not double-register.
    this.unwireFabricWarnings();
    try {
      const fabrics = this.server.env.get(FabricManager);
      const onAdded = (fabric: {
        fabricIndex: number;
        rootVendorId: number;
      }) => {
        // a new fabric can get the index of a removed one
        for (const [key, { fabricIndex }] of this.peerCommands) {
          if (fabricIndex === fabric.fabricIndex) this.peerCommands.delete(key);
        }
        const port = this.dataProvider.port;
        if (alexaPairingPortProblem(fabric.rootVendorId, port)) {
          this.log.warn(
            `Fabric added by Amazon Alexa (vendor ${fabric.rootVendorId}) on port ${port}. Alexa reliably completes pairing only on port 5540, this attempt will most likely roll back about 20s after AddNOC. Recreate the bridge on port 5540 (#401)`,
          );
        }
      };
      this.fabricAddedHandler = this.guarded("Fabric added handling", onAdded);
      fabrics.events.added.on(this.fabricAddedHandler);
    } catch {
      // FabricManager not yet available
    }
  }

  private unwireFabricWarnings() {
    try {
      const fabrics = this.server.env.get(FabricManager);
      if (this.fabricAddedHandler) {
        fabrics.events.added.off(this.fabricAddedHandler);
      }
    } catch {
      // Already disposed
    }
    this.fabricAddedHandler = undefined;
  }

  // Commissioning Reads log at debug only, and reporters send INFO logs.
  private wirePairingTrace() {
    this.unwirePairingTrace();
    try {
      const events = this.server.env.eventsFor(FailsafeContext);
      this.failsafeAddedHandler = this.guarded(
        "Failsafe start handling",
        (failsafe?: FailsafeContext) => {
          this.holdPairingTrace(true);
          this.watchCommissioning(failsafe);
        },
      );
      this.failsafeDeletedHandler = this.guarded(
        "Failsafe end handling",
        () => {
          this.holdPairingTrace(false);
          // what the failsafe let through closes now, unless the grace keeps it
          queueMicrotask(() => this.closeIgnoredSessions());
        },
      );
      events.added.on(this.failsafeAddedHandler);
      events.deleted.on(this.failsafeDeletedHandler);
    } catch {
      // environment not available
    }
    this.holdPairingTrace(this.failsafeArmed());
  }

  private unwirePairingTrace() {
    try {
      const events = this.server.env.eventsFor(FailsafeContext);
      if (this.failsafeAddedHandler) {
        events.added.off(this.failsafeAddedHandler);
      }
      if (this.failsafeDeletedHandler) {
        events.deleted.off(this.failsafeDeletedHandler);
      }
    } catch {
      // Already disposed
    }
    this.failsafeAddedHandler = undefined;
    this.failsafeDeletedHandler = undefined;
  }

  private holdPairingTrace(hold: boolean) {
    if (hold === this.pairingTraceHeld) return;
    this.pairingTraceHeld = hold;
    // runs inside matter.js observers, which rethrow into the pairing
    try {
      if (hold) {
        acquirePairingTrace();
        this.log.info(
          "Commissioning failsafe armed, InteractionServer logs at debug until it ends",
        );
      } else {
        releasePairingTrace();
      }
    } catch (e) {
      this.log.warn("Pairing trace switch failed:", e);
    }
  }

  // Start periodic age-based session rotation (#287). Aging out a controller's
  // session forces it to re-establish and re-subscribe, recovering a wedged
  // Alexa subscription that would otherwise stay stuck until a restart.
  private startSessionRotation() {
    this.stopSessionRotation();
    const hours = this.readSessionMaxAgeHours();
    if (hours === 0) {
      this.log.info("Session rotation off (no max age set)");
      return;
    }
    this.maxSessionAgeMs = hours * 60 * 60 * 1000;
    this.rotationTimer = setInterval(
      () => this.rotateAgedSessions(),
      ROTATION_CHECK_INTERVAL_MS,
    );
    this.log.info(
      `Session rotation: max age ${hours}h, check every ${ROTATION_CHECK_INTERVAL_MS / 60_000}min`,
    );
  }

  private stopSessionRotation() {
    if (this.rotationTimer) {
      clearInterval(this.rotationTimer);
      this.rotationTimer = null;
    }
  }

  // Opt-in wedge watchdog: reuse the rotation check cadence (5min) to look for
  // the one session wedged on "Updating" and rotate just that one.
  private startWedgeWatchdog() {
    this.stopWedgeWatchdog();
    if (!this.dataProvider.featureFlags?.wedgeWatchdog) {
      // switched on again it starts over, other settings keep the back-off
      this.wedgeRotations.clear();
      return;
    }
    this.wedgeWatchdogTimer = setInterval(
      () => this.runWedgeWatchdogCheck(),
      ROTATION_CHECK_INTERVAL_MS,
    );
    this.log.info(
      `Wedge watchdog: checking every ${ROTATION_CHECK_INTERVAL_MS / 60_000}min`,
    );
  }

  private stopWedgeWatchdog() {
    if (this.wedgeWatchdogTimer) {
      clearInterval(this.wedgeWatchdogTimer);
      this.wedgeWatchdogTimer = null;
    }
  }

  // A subscription follows its controller to a newer session with the same
  // CATs. Silence still counts per peer and fabric to stay on the safe side.
  private newestPeerStamp(
    stamps: WeakMap<object, number>,
    s: { peerNodeId: unknown; fabric?: { fabricIndex?: unknown } },
    sessions: (typeof s)[],
  ): number | undefined {
    let newest: number | undefined;
    for (const p of sessions) {
      if (
        p.peerNodeId !== s.peerNodeId ||
        p.fabric?.fabricIndex !== s.fabric?.fabricIndex
      ) {
        continue;
      }
      const at = stamps.get(p);
      if (at != null && (newest == null || at > newest)) newest = at;
    }
    return newest;
  }

  // Rotate exactly the sessions the pure rule flags as wedged. Closing is the
  // same graceful-then-force path age rotation uses, so a false positive just
  // re-CASEs the controller.
  private runWedgeWatchdogCheck() {
    try {
      const sessionManager = this.server.env.get(SessionManager);
      const now = Date.now();
      const closes: Promise<void>[] = [];
      const sessions = [...sessionManager.sessions];
      // a peer that is still here keeps its back-off, drop only the gone ones
      const livePeers = new Set(sessions.map(peerKey));
      for (const [key, { at }] of this.wedgeRotations) {
        if (now - at > WEDGE_MAX_ROTATE_INTERVAL_MS && !livePeers.has(key)) {
          this.wedgeRotations.delete(key);
        }
      }
      // stamped after the loop, so wedged sessions of one peer all go together
      // and count as one rotation
      const rotatedPeers = new Set<string>();
      for (const s of sessions) {
        if (s.isClosing) continue;
        const startedAt = this.sessionStartedAt.get(s.id);
        const sessionAgeMs = startedAt != null ? now - startedAt : 0;
        const lastImAt = this.newestPeerStamp(
          this.lastImRequestAt,
          s,
          sessions,
        );
        const lastImRequestMsAgo = lastImAt != null ? now - lastImAt : null;
        const rotation = this.wedgeRotations.get(peerKey(s));
        const lastRotatedMsAgo = rotation ? now - rotation.at : null;
        const v1 = decideWedgeRotation({
          subscriptionCount: s.subscriptions.size,
          sessionAgeMs,
          lastImRequestMsAgo,
          lastRotatedMsAgo,
          silentRotations: rotation?.silent ?? 0,
        });
        // V2 shadow (#365): evaluate and log only, so the soak can compare
        // both rules before v2 is allowed to close anything.
        const lastCmdAt = this.newestPeerStamp(
          this.lastCommandImAt,
          s,
          sessions,
        );
        const commandSilenceMs = lastCmdAt != null ? now - lastCmdAt : null;
        const subscribeTimes = this.subscribeTimesMs.get(s) ?? [];
        const giveUpTimes = this.giveUpTimesMs.get(s) ?? [];
        const v2 = decideWedgeRotationV2({
          subscriptionCount: s.subscriptions.size,
          sessionAgeMs,
          commandSilenceMs,
          subscribeTimesMs: subscribeTimes,
          giveUpTimesMs: giveUpTimes,
          nowMs: now,
          lastRotatedMsAgo,
        });
        if (v2) {
          const cmdSilenceMin = Math.round(
            (commandSilenceMs ?? sessionAgeMs) / 60_000,
          );
          this.log.info(
            `wedge v2 would rotate session ${s.id}: cmdSilenceMin=${cmdSilenceMin} subscribes30m=${countRecent(subscribeTimes, now)} giveUps30m=${countRecent(giveUpTimes, now)}`,
          );
        }
        if (!v1) {
          continue;
        }
        const silenceMin = Math.round(
          (lastImRequestMsAgo ?? sessionAgeMs) / 60_000,
        );
        this.log.info(
          `Wedge watchdog: rotating session ${s.id} (subs [${subscriptionIds(s)}]), no inbound interaction for ${silenceMin}min`,
        );
        rotatedPeers.add(peerKey(s));
        closes.push(closeGracefully(s, "wedge watchdog, forcing"));
      }
      for (const key of rotatedPeers) {
        const silent = (this.wedgeRotations.get(key)?.silent ?? 0) + 1;
        this.wedgeRotations.set(key, { at: now, silent });
      }
      void Promise.allSettled(closes);
    } catch {
      // SessionManager may be disposed
    }
  }

  // Poll the interface addresses mDNS advertises and re-announce when they
  // change. matter.js caches the operational records at first announcement, so
  // a dynamic ISP IPv6 prefix change keeps advertising the dead global address
  // until a restart (#415). refreshOperationalAdvertisement re-runs the lookup.
  private startMdnsAddressWatch() {
    this.stopMdnsAddressWatch();
    const { netInterface, stripGlobalIpv6, ipv4Enabled } =
      this.readMdnsWatchSettings();
    this.advertisedAddressSnapshot = collectAdvertisedAddresses(
      os.networkInterfaces(),
      netInterface,
      stripGlobalIpv6,
      ipv4Enabled,
    );
    this.mdnsFailedRetries = 0;
    this.mdnsNotifiedSnapshot = undefined;
    this.mdnsAddressTimer = setInterval(() => {
      if (this.mdnsCheckInFlight) return;
      this.mdnsCheckInFlight = true;
      this.checkAdvertisedAddresses()
        .catch((e) => {
          this.log.warn("mDNS address check failed:", e);
        })
        .finally(() => {
          this.mdnsCheckInFlight = false;
        });
    }, MDNS_ADDRESS_CHECK_INTERVAL_MS);
  }

  private stopMdnsAddressWatch() {
    if (this.mdnsAddressTimer) {
      clearInterval(this.mdnsAddressTimer);
      this.mdnsAddressTimer = null;
    }
  }

  // Read the mDNS settings the shared setup applied. MdnsService lives on the
  // root env and stripGlobalIpv6 swaps in a FilteredNetwork, so both are
  // visible from the bridge env.
  private readMdnsWatchSettings(): {
    netInterface?: string;
    stripGlobalIpv6: boolean;
    ipv4Enabled: boolean;
  } {
    try {
      const mdns = this.server.env.get(MdnsService);
      const stripGlobalIpv6 =
        this.server.env.get(Network) instanceof FilteredNetwork;
      return {
        netInterface: mdns.limitedToNetInterface,
        stripGlobalIpv6,
        ipv4Enabled: mdns.enableIpv4,
      };
    } catch {
      return { stripGlobalIpv6: false, ipv4Enabled: true };
    }
  }

  private async checkAdvertisedAddresses() {
    const { netInterface, stripGlobalIpv6, ipv4Enabled } =
      this.readMdnsWatchSettings();
    const advertiser = this.server.env.get(DeviceAdvertiser);
    const fabrics = this.server.env.get(FabricManager);
    const { snapshot, failedRetries, notifiedSnapshot } =
      await runMdnsAddressWatchTick({
        readInterfaces: () => os.networkInterfaces(),
        netInterface,
        stripGlobalIpv6,
        ipv4Enabled,
        currentSnapshot: this.advertisedAddressSnapshot,
        failedRetries: this.mdnsFailedRetries,
        notifiedSnapshot: this.mdnsNotifiedSnapshot,
        fabrics: () => fabrics.fabrics,
        refresh: (fabric) =>
          advertiser.refreshOperationalAdvertisement(fabric as Fabric),
        onChange: (prev, curr) => {
          const { added, removed } = diffAdvertisedAddresses(prev, curr);
          this.log.warn(
            `Advertised address set changed (${prev.length} -> ${curr.length} addresses), re-announcing operational mDNS (#415), added: [${added.join(", ")}] removed: [${removed.join(", ")}]`,
          );
        },
        onRefreshError: (fabric, e) => {
          this.log.warn(
            `mDNS re-announce failed for fabric ${(fabric as Fabric).fabricIndex}:`,
            e,
          );
        },
      });
    this.advertisedAddressSnapshot = snapshot;
    this.mdnsFailedRetries = failedRetries;
    this.mdnsNotifiedSnapshot = notifiedSnapshot;
  }

  // Env var unset or garbage falls back to defaultMaxAgeHours, 0 (rotation
  // opt-in) on both bridge types.
  private readSessionMaxAgeHours(): number {
    const { min, max } = SESSION_MAX_AGE_HOURS_RANGE;
    const fromConfig = this.dataProvider.sessionMaxAgeHours;
    if (fromConfig != null && Number.isFinite(fromConfig) && fromConfig >= 0) {
      if (fromConfig === 0) return 0;
      if (fromConfig < min) return min;
      if (fromConfig > max) return max;
      return fromConfig;
    }
    const raw = process.env.HAMH_MATTER_SESSION_MAX_AGE_HOURS;
    if (raw == null || raw === "") {
      return this.defaultMaxAgeHours;
    }
    const parsed = parseSessionMaxAgeHours(raw);
    if (parsed == null) {
      this.log.warn(
        `Invalid HAMH_MATTER_SESSION_MAX_AGE_HOURS=${raw}, ${
          this.defaultMaxAgeHours === 0
            ? "disabling session rotation"
            : `falling back to ${this.defaultMaxAgeHours}h`
        }`,
      );
      return this.defaultMaxAgeHours;
    }
    return parsed;
  }

  // Gracefully close sessions older than maxSessionAgeMs that still hold
  // subscriptions, so the controller re-establishes CASE and re-subscribes.
  // 0-sub sessions are handled by the dead/stale-session path.
  private rotateAgedSessions() {
    if (this.maxSessionAgeMs === 0) return;
    try {
      const sessionManager = this.server.env.get(SessionManager);
      const now = Date.now();
      const closes: Promise<void>[] = [];
      for (const s of [...sessionManager.sessions]) {
        const startedAt = this.sessionStartedAt.get(s.id);
        if (startedAt == null) continue;
        const ageMs = now - startedAt;
        if (
          ageMs < this.maxSessionAgeMs ||
          s.isClosing ||
          s.subscriptions.size === 0
        ) {
          continue;
        }
        const ageMin = Math.round(ageMs / 60_000);
        this.log.info(
          `Rotating session ${s.id} (peer ${s.peerNodeId}, age ${ageMin}min, subs ${s.subscriptions.size} [${subscriptionIds(s)}])`,
        );
        closes.push(closeGracefully(s, "session rotation, forcing"));
      }
      void Promise.allSettled(closes);
    } catch {
      // SessionManager may be disposed
    }
  }
}
