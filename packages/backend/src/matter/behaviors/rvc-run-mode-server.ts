import type { HomeAssistantEntityInformation } from "@home-assistant-matter-hub/common";
import { Logger, Seconds, type Timer } from "@matter/general";
import type { Agent, Endpoint } from "@matter/main";
import {
  RvcRunModeServer as Base,
  RvcOperationalStateBehavior,
  ServiceAreaBehavior,
} from "@matter/main/behaviors";
import { RvcOperationalState, ServiceArea } from "@matter/main/clusters";
import { ModeBase } from "@matter/main/clusters/mode-base";
import { RvcRunMode } from "@matter/main/clusters/rvc-run-mode";
import { EntityStateProvider } from "../../services/bridges/entity-state-provider.js";
import type { HomeAssistantAction } from "../../services/home-assistant/home-assistant-actions.js";
import { applyPatchState } from "../../utils/apply-patch-state.js";
import { trimToLength } from "../../utils/trim-to-length.js";
import { updateEntityState } from "../endpoints/update-entity-state.js";
import { HomeAssistantEntityBehavior } from "./home-assistant-entity-behavior.js";
import { inferCleanedAreaProgress } from "./infer-cleaned-area-progress.js";
import { commandFromAlexa } from "./level-control-server.js";
import { clampCurrentMode } from "./utils/clamp-current-mode.js";
import type { ValueGetter, ValueSetter } from "./utils/cluster-config.js";

const logger = Logger.get("RvcRunModeServer");

export enum RvcSupportedRunMode {
  Idle = 0,
  Cleaning = 1,
}

export interface RvcRunModeServerConfig {
  getCurrentMode: ValueGetter<RvcSupportedRunMode>;
  getSupportedModes: ValueGetter<RvcRunMode.ModeOption[]>;
  /** Optional start precondition, evaluated before dispatch or optimistic state. */
  getStartError?: ValueGetter<string | undefined>;

  /** undefined: the selected rooms cannot be cleaned, nothing to send */
  start: (value: undefined, agent: Agent) => HomeAssistantAction | undefined;
  returnToBase: ValueSetter<void>;
  pause: ValueSetter<void>;
  /** Optional: Clean a specific room by mode value, undefined when it cannot */
  cleanRoom?: (mode: number, agent: Agent) => HomeAssistantAction | undefined;
  /** Optional: Current service area names, to follow renames */
  getAreaNames?: ValueGetter<{ areaId: number; name: string }[]>;
  /** Optional: ServiceArea id for a room mode, when labels differ from area names */
  getAreaIdForMode?: (mode: number, agent: Agent) => number | undefined;
}

export interface RvcRunModeServerInitialState {
  supportedModes: RvcRunMode.ModeOption[];
  currentMode: number;
}

/** Base mode value for room-specific cleaning modes */
export const ROOM_MODE_BASE = 100;

/** Check if a mode value represents a room-specific cleaning mode */
export function isRoomMode(mode: number): boolean {
  return mode >= ROOM_MODE_BASE;
}

/** The config had nothing to send for the rooms asked for (#568). */
function roomNotAvailable(): ModeBase.ChangeToModeResponse {
  return {
    status: ModeBase.ModeChangeStatus.GenericFailure,
    statusText: "Room not available",
  };
}

/**
 * Per-endpoint cleaning session state.
 *
 * Stored in a module-level WeakMap keyed by Agent (stable per endpoint)
 * instead of as private instance properties on the behavior class.
 *
 * matter.js behavior methods run on transient proxy instances, private
 * fields reset to their initial value on every invocation.  A WeakMap
 * keyed by the stable Agent identity survives across calls and is
 * automatically cleaned up when the endpoint is garbage-collected.
 */
export interface CleaningSession {
  /** Areas that the vacuum has already finished cleaning in this session */
  completedAreas: Set<number>;
  /** Last known currentArea, used to detect room transitions */
  lastCurrentArea: number | null;
  /** Snapshot of selectedAreas taken when cleaning starts.
   *  serviceArea.state.selectedAreas is controller-managed persistent
   *  state per Matter spec § 1.17.6.3, the controller may change it
   *  mid-session, so progress tracking uses this snapshot for the
   *  lifetime of the cleaning run. */
  activeAreas: number[];
  /** Diagnostic short-circuit reasons already logged this session.
   *  updateCurrentRoomFromSensor() is called on every HA state event;
   *  without this guard a failing path would flood the log. Cleared
   *  when the vacuum returns to Idle. */
  loggedShortCircuits: Set<string>;
  /** True once we've seen the vacuum actually in Cleaning state this
   *  session. Tells real end-of-cleaning from the brief idle right
   *  after dispatch (where we keep currentArea, not clear it). */
  observedCleaning: boolean;
  /** Per-area actions fired one at a time as the vacuum docks between
   *  rooms. Roborock's app_segment_clean replaces the segment list on
   *  each call, so dispatching all N upfront only cleans one room. */
  pendingDispatches: { areaId: number; action: HomeAssistantAction }[];
  /** Cumulative cleaned area (m2) at clean start, so a lifetime sensor maps
   *  to per-clean progress (#368). null when no cleanedAreaEntity is set. */
  cleanedAreaBaseline: number | null;
  /** Controller selection hidden while a clean started outside Matter or by
   *  Alexa runs, put back when it ends (#492). */
  parkedAreas: number[];
  /** HA reported cleaning last, or a controller start is on its way. A
   *  late cleaning update after a controller stop is not a new clean. */
  haCleaning: boolean;
  /** The call of a controller start HA has not reported cleaning for yet. */
  startAction?: HomeAssistantAction;
  /** When startAction went out, only while that start is held against an HA
   *  that still says idle or docked (#595). */
  startedAt?: number;
  /** Run mode before HA reported unavailable or unknown, so the update
   *  after the blip compares against it instead of the offline Idle. */
  modeBeforeOffline?: number;
  /** Controller start with an empty selection, which means every area.
   *  The robot may clean in its own order, so rooms only advance from a
   *  sensor. */
  wholeHome?: boolean;
}

const cleaningSessions = new WeakMap<object, CleaningSession>();

/** Forget the last job's rooms, queue and baseline. */
function resetSession(s: CleaningSession, activeAreas: number[] = []) {
  s.activeAreas = activeAreas;
  s.completedAreas.clear();
  s.lastCurrentArea = null;
  s.loggedShortCircuits.clear();
  s.pendingDispatches = [];
  s.cleanedAreaBaseline = null;
  s.wholeHome = false;
}

/** HA can take 15 s to report cleaning, mop washing robots even longer. */
const startHold = Seconds(30);

/**
 * How much longer a controller start counts as running while HA still says
 * idle or docked, 0 when HA decides. HA pushes the old state again whenever
 * a mapped entity changes, for example the clean mode Apple sets right
 * before its start (#595).
 */
export function pendingStartMs(endpoint: object, haState: string): number {
  const s = getSession(endpoint);
  if (!s.startAction || s.observedCleaning || s.startedAt === undefined) {
    return 0;
  }
  if (haState !== "idle" && haState !== "docked") return 0;
  return Math.max(0, s.startedAt + startHold - Date.now());
}

/**
 * HA may have nothing new to send, so push its state again for the run mode
 * and the operational state server. The session stays, a robot that washes its
 * mop first reports cleaning later.
 */
export function endStartHold(endpoint: Endpoint) {
  const s = getSession(endpoint);
  s.startedAt = undefined;
  if (!s.observedCleaning) updateEntityState(endpoint).catch(() => {});
}

export const idleOperationalStates = new Set<number>([
  RvcOperationalState.OperationalState.Stopped,
  RvcOperationalState.OperationalState.Charging,
  RvcOperationalState.OperationalState.Docked,
]);

export function newCleaningSession(): CleaningSession {
  return {
    completedAreas: new Set(),
    lastCurrentArea: null,
    activeAreas: [],
    loggedShortCircuits: new Set(),
    observedCleaning: false,
    pendingDispatches: [],
    cleanedAreaBaseline: null,
    parkedAreas: [],
    haCleaning: false,
  };
}

export function getSession(endpoint: object): CleaningSession {
  let session = cleaningSessions.get(endpoint);
  if (!session) {
    session = newCleaningSession();
    cleaningSessions.set(endpoint, session);
  }
  return session;
}

/** progress sits behind a ServiceArea feature, the base state type lacks it. */
function progressState(serviceArea: InstanceType<typeof ServiceAreaBehavior>) {
  return serviceArea.state as typeof serviceArea.state & {
    progress?: ServiceArea.Progress[];
  };
}

/**
 * Session and ServiceArea state before a start, put back when the config has
 * nothing to send, so a running job keeps its rooms and progress (#568).
 */
function saveStartState(s: CleaningSession, agent: Agent): () => void {
  const session = {
    ...s,
    // resetSession adds it, an absent key would survive the assign
    wholeHome: s.wholeHome,
    completedAreas: new Set(s.completedAreas),
    loggedShortCircuits: new Set(s.loggedShortCircuits),
  };
  let area:
    | {
        selectedAreas: number[];
        currentArea?: number | null;
        progress?: ServiceArea.Progress[];
      }
    | undefined;
  try {
    const state = progressState(agent.get(ServiceAreaBehavior));
    area = {
      selectedAreas: [...state.selectedAreas],
      currentArea: state.currentArea,
      // plain copies, like updateProgress writes them
      progress: state.progress?.map((p) => ({
        areaId: p.areaId,
        status: p.status,
      })),
    };
  } catch {
    // ServiceArea not available
  }
  return () => {
    Object.assign(s, session);
    if (!area) return;
    const state = progressState(agent.get(ServiceAreaBehavior));
    state.selectedAreas = area.selectedAreas;
    state.currentArea = area.currentArea;
    if (area.progress) state.progress = area.progress;
  };
}

// biome-ignore lint/correctness/noUnusedVariables: Biome thinks this is unused, but it's used by the function below
class RvcRunModeServerBase extends Base {
  declare state: RvcRunModeServerBase.State;
  declare internal: RvcRunModeServerBase.Internal;

  override async initialize() {
    // supportedModes and currentMode are set via .set() before initialize,
    // so matter.js has the modes ready at pairing time.
    clampCurrentMode(this.state, RvcSupportedRunMode.Idle);
    await super.initialize();
    const homeAssistant = await this.agent.load(HomeAssistantEntityBehavior);
    this.update(homeAssistant.entity);
    // offline: true makes the reactor run in its own LocalActorContext
    // with a fresh transaction, instead of the parent's postCommit phase.
    // Without this, reactor writes are buffered but never produce
    // subscription reports (the parent transaction has already finalized),
    // so controllers like Apple Home never see state transitions.
    this.reactTo(homeAssistant.onChange, this.update, {
      offline: true,
      lock: true,
    });
    this.reactTo(homeAssistant.events.actionFailed, this.dropFailedStart, {
      offline: true,
      lock: true,
    });
  }

  /**
   * The start call failed in HA (#446), so the rooms, queue and operating
   * area it set up are not real. Other failed calls leave the job alone.
   * Limit: after a newer call on the entity HomeAssistantActions does not
   * emit the start's failure, so only an HA error state ends that start.
   */
  private dropFailedStart(action: string, target: string | undefined) {
    const s = getSession(this.endpoint);
    const start = s.startAction;
    if (!start || s.observedCleaning || action !== start.action) return;
    // the target HomeAssistantActions resolves for a call
    const startTarget =
      start.target === false
        ? undefined
        : start.target || this.agent.get(HomeAssistantEntityBehavior).entityId;
    if (target === startTarget) this.abandonStart();
  }

  /** A start that never ran: show no rooms, or the queue's cleaned ones. */
  private abandonStart() {
    const s = getSession(this.endpoint);
    // Clears the current area first, that room never ran and is Skipped
    this.clearAreaProgress();
    if (s.completedAreas.size > 0) this.finalizeProgressOnStop();
    resetSession(s);
    s.haCleaning = false;
    s.startAction = undefined;
    this.restoreParkedAreas();
  }

  /** Dispatch a start and remember its call for dropFailedStart. */
  private dispatchStart(action: HomeAssistantAction) {
    this.agent.get(HomeAssistantEntityBehavior).callAction(action);
    const s = getSession(this.endpoint);
    s.startAction = action;
    s.startedAt = undefined;
  }

  /**
   * Hold a controller start, see pendingStartMs. Only while the robot shows
   * Running, a returning one keeps its own state and the run mode must match.
   * A job HA confirmed before this start ends when HA says so.
   */
  private holdStart(running: boolean) {
    const s = getSession(this.endpoint);
    if (running && !s.observedCleaning) s.startedAt = Date.now();
    this.internal.startHold ??= this.reactorTimer(
      "rvc-start-hold",
      startHold,
      this.startHoldExpired,
      { offline: true },
    );
    this.internal.startHold.start();
  }

  private startHoldExpired() {
    endStartHold(this.endpoint);
  }

  /**
   * Dispatch the start the config resolves. Nothing to send or a throw puts
   * the session back, matter.js only rolls back cluster state (#568).
   */
  private startOrRestore(
    resolve: () => HomeAssistantAction | undefined,
    restore: () => void,
  ): boolean {
    try {
      const action = resolve();
      if (action) this.dispatchStart(action);
      else restore();
      return action !== undefined;
    } catch (e) {
      restore();
      throw e;
    }
  }

  private clearAreaProgress() {
    try {
      const serviceArea = this.agent.get(ServiceAreaBehavior);
      progressState(serviceArea).progress = [];
      serviceArea.state.currentArea = null;
    } catch {
      // ServiceArea not available
    }
  }

  private update(entity: HomeAssistantEntityInformation) {
    if (!entity.state || !entity.state.attributes) {
      return;
    }
    const s = getSession(this.endpoint);
    const previousMode = s.modeBeforeOffline ?? this.state.currentMode;
    const newMode = this.state.config.getCurrentMode(entity.state, this.agent);
    const offline = ["unavailable", "unknown"].includes(entity.state.state);
    const startHeld =
      newMode === RvcSupportedRunMode.Idle &&
      this.state.currentMode !== RvcSupportedRunMode.Idle &&
      pendingStartMs(this.endpoint, entity.state.state) > 0;

    applyPatchState(
      this.state,
      {
        // undefined skips the write, the room modes stay while offline
        currentMode: startHeld ? undefined : newMode,
        supportedModes: offline
          ? undefined
          : this.state.config.getSupportedModes(entity.state, this.agent),
      },
      { force: true },
    );
    // An offline vacuum has not finished a room or the job, and unavailable
    // drops the rooms, keep the last names
    if (offline) {
      s.modeBeforeOffline = previousMode;
      return;
    }
    s.modeBeforeOffline = undefined;
    this.renameAreas(entity.state);
    if (startHeld) return;

    // An error before HA ever reported cleaning: the start never ran
    if (
      entity.state.state === "error" &&
      s.startAction &&
      !s.observedCleaning
    ) {
      this.abandonStart();
    }

    // changeToMode already set currentMode=Cleaning, so the cleaning event
    // often arrives without a transition. Latch the flag here instead.
    if (newMode === RvcSupportedRunMode.Cleaning) {
      s.observedCleaning = true;
      s.startAction = undefined;
    }
    const wasHaCleaning = s.haCleaning;
    s.haCleaning = newMode === RvcSupportedRunMode.Cleaning;

    if (previousMode !== newMode) {
      if (newMode === RvcSupportedRunMode.Idle) {
        // End of session (or mid-session dock) cleanup.
        //
        // lastCurrentArea is only set when a currentRoomEntity sensor
        // tracks room transitions; finalize the last room only in that
        // case so completedAreas stays accurate.
        if (s.lastCurrentArea !== null) {
          s.completedAreas.add(s.lastCurrentArea);
          s.lastCurrentArea = null;
        }
        // Between-rooms gap: fire the next queued action and skip the
        // end-of-cleaning cleanup. Gated on observedCleaning so the
        // brief idle right after the first dispatch doesn't fire it.
        // A fault ends the queued job, the robot gets no next room.
        if (entity.state.state === "error") {
          s.pendingDispatches = [];
        }
        if (s.pendingDispatches.length > 0 && s.observedCleaning) {
          try {
            const serviceArea = this.agent.get(ServiceAreaBehavior);
            const prev = serviceArea.state.currentArea;
            if (typeof prev === "number") {
              s.completedAreas.add(prev);
            }
            const next = s.pendingDispatches.shift();
            if (next) {
              // Not held, the dock between two rooms shows as before
              this.dispatchStart(next.action);
              s.observedCleaning = false;
              this.trySetCurrentArea(next.areaId);
            }
          } catch {
            // ServiceArea or HA behavior not available
          }
          s.loggedShortCircuits.clear();
          return;
        }
        // Real end of cleaning. Skip on the brief post-dispatch idle
        // (observedCleaning false there).
        if (s.observedCleaning) {
          try {
            const serviceArea = this.agent.get(ServiceAreaBehavior);
            const last = serviceArea.state.currentArea;
            if (typeof last === "number") {
              s.completedAreas.add(last);
              serviceArea.state.currentArea = null;
            }
            // A fault ends the job, the rooms it never reached are Skipped
            if (entity.state.state === "error") {
              this.finalizeProgressOnStop();
            } else {
              this.updateProgressFromTracking(serviceArea);
            }
          } catch {
            // ServiceArea not available
          }
          s.observedCleaning = false;
          // Clear a finished job or the next HA clean stays stuck on its
          // rooms. A mid-job recharge keeps them (#490). A whole-home job
          // may never visit every area, so it always ends here and drops
          // the unvisited ones from progress (#562). Without a
          // cleaningJobEntity a mid-job recharge ends it too.
          if (s.activeAreas.every((id) => s.completedAreas.has(id))) {
            resetSession(s);
          } else if (s.wholeHome) {
            this.clearAreaProgress();
            resetSession(s);
          }
          this.restoreParkedAreas();
        }
        s.loggedShortCircuits.clear();
      } else if (newMode === RvcSupportedRunMode.Cleaning) {
        // Resume after mid-session idle. Set currentArea to the first
        // not-yet-completed area as a fallback; if a currentRoom sensor
        // is configured, updateCurrentRoomFromSensor() below will
        // override this with the actual room the vacuum is in. A
        // whole-home job guesses too, Apple shows Preparing without an
        // operating area (#562).
        if (s.activeAreas.length > 0 && s.lastCurrentArea === null) {
          const firstPending = s.activeAreas.find(
            (id) => !s.completedAreas.has(id),
          );
          if (firstPending !== undefined) {
            this.trySetCurrentArea(firstPending);
          }
        } else if (s.activeAreas.length === 0 && !wasHaCleaning) {
          this.parkSelectedAreas();
        }
      }
    }

    // The session WeakMap doesn't survive restarts but cluster state
    // does, so currentArea can be stale on boot. Force it null when
    // idle with no active session.
    if (newMode === RvcSupportedRunMode.Idle && s.activeAreas.length === 0) {
      try {
        const serviceArea = this.agent.get(ServiceAreaBehavior);
        if (serviceArea.state.currentArea !== null) {
          serviceArea.state.currentArea = null;
        }
      } catch {
        // ServiceArea not available
      }
    }

    // Dynamic room tracking while cleaning: prefer a currentRoom sensor, else
    // infer the room from a cumulative cleaned-area sensor (#368).
    if (newMode === RvcSupportedRunMode.Cleaning) {
      const mapping = this.agent.get(HomeAssistantEntityBehavior).state.mapping;
      if (mapping?.currentRoomEntity) {
        this.updateCurrentRoomFromSensor();
      } else if (mapping?.cleanedAreaEntity) {
        this.updateCurrentRoomFromCleanedArea();
      }
    }
  }

  /**
   * A room renamed in HA keeps its id, so relabel the area in place. A
   * rebuild would cost the controller its selection and progress (#501).
   */
  private renameAreas(state: HomeAssistantEntityInformation["state"]) {
    const getAreaNames = this.state.config.getAreaNames;
    if (!getAreaNames) return;
    try {
      const names = new Map(
        getAreaNames(state, this.agent).map((a) => [a.areaId, a.name]),
      );
      const serviceArea = this.agent.get(ServiceAreaBehavior);
      let renamed = false;
      const areas = serviceArea.state.supportedAreas.map((area) => {
        const name = names.get(area.areaId);
        const info = area.areaInfo.locationInfo;
        if (!name || !info || info.locationName === name) return area;
        renamed = true;
        return {
          ...area,
          areaInfo: {
            ...area.areaInfo,
            locationInfo: { ...info, locationName: name },
          },
        };
      });
      if (renamed) {
        serviceArea.state.supportedAreas = areas;
        logger.info(
          `Renamed service areas: ${areas.map((a) => `${a.areaId}:${a.areaInfo.locationInfo?.locationName}`).join(", ")}`,
        );
      }
    } catch {
      // ServiceArea not available
    }
  }

  /**
   * Emit a diagnostic INFO log exactly once per cleaning session for a
   * given short-circuit reason. Prevents log flooding while still
   * surfacing the silent paths that would otherwise be invisible.
   */
  private logShortCircuitOnce(reason: string, message: string) {
    const s = getSession(this.endpoint);
    if (s.loggedShortCircuits.has(reason)) return;
    s.loggedShortCircuits.add(reason);
    logger.info(message);
  }

  /**
   * Read the currentRoomEntity sensor and update currentArea + progress
   * to reflect which room the vacuum is actually in right now.
   */
  private updateCurrentRoomFromSensor() {
    try {
      const s = getSession(this.endpoint);
      const homeAssistant = this.agent.get(HomeAssistantEntityBehavior);
      const currentRoomEntityId =
        homeAssistant.state.mapping?.currentRoomEntity;
      if (!currentRoomEntityId) {
        this.logShortCircuitOnce(
          "no-mapping",
          "currentRoom sensor: no currentRoomEntity in mapping, " +
            "auto-detect did not run or sensor not on same HA device",
        );
        return;
      }

      const stateProvider = this.agent.env.get(EntityStateProvider);
      const roomState = stateProvider.getState(currentRoomEntityId);
      if (!roomState || !roomState.state) {
        this.logShortCircuitOnce(
          "no-state",
          `currentRoom sensor: no state available for ${currentRoomEntityId}`,
        );
        return;
      }

      const serviceArea = this.agent.get(ServiceAreaBehavior);

      // currentArea follows the robot, including rooms outside the job (#501).
      // Try selected rooms first so a shared room_id hits the floor being cleaned.
      const supportedAreaIds = serviceArea.state.supportedAreas.map(
        (a) => a.areaId,
      );

      // Match by numeric room/segment ID (preferred) or by room name.
      // Dreame sensors use "room_id", others may use "segment_id".
      const sensorAttrs = roomState.attributes as {
        segment_id?: number;
        room_id?: number;
      };
      const segmentId = sensorAttrs.segment_id ?? sensorAttrs.room_id;
      const roomName = roomState.state;

      const findArea = (isAllowedArea: (id: number) => boolean) => {
        // Strategy 1: Direct segmentId match (areaId === room_id, e.g. Dreame floor 0).
        if (segmentId != null && isAllowedArea(segmentId)) {
          return segmentId;
        }

        // Strategy 2: Look up segmentId in supportedAreas to find the
        // corresponding areaId. Dreame multi-floor vacuums offset room IDs
        // per floor (areaId = floorIndex * 10000 + room_id), so the raw
        // sensor room_id won't match directly for floor > 0. Also handles
        // cases where areaId is a hash of a string room ID.
        if (segmentId != null) {
          for (const area of serviceArea.state.supportedAreas) {
            if (
              isAllowedArea(area.areaId) &&
              area.areaId % 10000 === segmentId
            ) {
              return area.areaId;
            }
          }
        }

        // Strategy 3: Match by location name in supportedAreas. Names over
        // 128 bytes are cut there; a cut name with a collision number won't match.
        if (roomName) {
          const name = (
            trimToLength(roomName, 128, "") ?? roomName
          ).toLowerCase();
          const area = serviceArea.state.supportedAreas.find(
            (a) =>
              a.areaInfo.locationInfo?.locationName?.toLowerCase() === name,
          );
          if (area && isAllowedArea(area.areaId)) {
            return area.areaId;
          }
        }
        return null;
      };

      const matchedAreaId =
        findArea((id) => s.activeAreas.includes(id)) ??
        findArea((id) => supportedAreaIds.includes(id));

      if (matchedAreaId === null) {
        logger.info(
          `currentRoom sensor: no match for "${roomName}" (segmentId=${segmentId}), ` +
            `activeAreas=[${s.activeAreas.join(", ")}], ` +
            `supportedAreas=[${serviceArea.state.supportedAreas.map((a) => `${a.areaId}:${a.areaInfo.locationInfo?.locationName}`).join(", ")}]`,
        );
        return;
      }

      // Driving through a room outside the controller job: show it, but
      // leave the selected room unfinished until the next selected one.
      if (s.activeAreas.length > 0 && !s.activeAreas.includes(matchedAreaId)) {
        if (serviceArea.state.currentArea !== matchedAreaId) {
          serviceArea.state.currentArea = matchedAreaId;
          logger.info(
            `currentRoom sensor: passing through area ${matchedAreaId} ("${roomName}")`,
          );
        }
        return;
      }
      if (matchedAreaId === s.lastCurrentArea) {
        if (serviceArea.state.currentArea !== matchedAreaId) {
          this.trySetCurrentArea(matchedAreaId);
        }
        return;
      }

      // Room transition detected, mark previous area as completed
      if (s.lastCurrentArea !== null) {
        s.completedAreas.add(s.lastCurrentArea);
      }
      s.lastCurrentArea = matchedAreaId;

      logger.info(
        `currentRoom sensor: transition to area ${matchedAreaId} ("${roomName}"), ` +
          `completed: [${[...s.completedAreas].join(", ")}]`,
      );

      this.trySetCurrentArea(matchedAreaId);
    } catch (e) {
      // Only suppress expected errors (EntityStateProvider or ServiceArea not available)
      const msg = e instanceof Error ? e.message : String(e);
      if (!msg.includes("No provider for") && !msg.includes("not supported")) {
        logger.warn(`currentRoom sensor update failed: ${msg}`);
      }
    }
  }

  /**
   * Snapshot the controller selection in the order the vacuum will actually
   * clean it. Roborock-class devices clean a batch of segments in ascending
   * id order and ignore the order they were dispatched in, so tracking has
   * to follow that instead of the tap order (#368).
   */
  private orderSelectedAreas(selectedAreas: number[]): number[] {
    const areas = [...selectedAreas];
    try {
      const mapping = this.agent.get(HomeAssistantEntityBehavior).state.mapping;
      if (mapping?.vacuumAscendingRoomOrder) {
        areas.sort((a, b) => a - b);
      }
    } catch {
      // HomeAssistant behavior not available
    }
    return areas;
  }

  /** Read the cumulative cleaned-area sensor (m2), or null if not configured. */
  private readCleanedAreaSqm(): number | null {
    try {
      const mapping = this.agent.get(HomeAssistantEntityBehavior).state.mapping;
      const entityId = mapping?.cleanedAreaEntity;
      if (!entityId) {
        return null;
      }
      return this.agent.env.get(EntityStateProvider).getNumericState(entityId);
    } catch {
      return null;
    }
  }

  /**
   * For batch vacuums that report cumulative cleaned area but not the current
   * room, infer currentArea + progress from the cleaned area and the per-room
   * sizeSqm. Display-only and batch-only; skipped unless every selected area
   * has a size. The currentRoom sensor path takes priority (#368).
   */
  private updateCurrentRoomFromCleanedArea() {
    try {
      const s = getSession(this.endpoint);
      // Batch only: sequential dispatch already advances currentArea as the
      // vacuum docks between rooms. A whole-home job may clean in its own
      // order, so the sizes would only make up a room (#562).
      if (
        s.wholeHome ||
        s.pendingDispatches.length > 0 ||
        s.activeAreas.length === 0
      ) {
        return;
      }
      const mapping = this.agent.get(HomeAssistantEntityBehavior).state.mapping;
      const entityId = mapping?.cleanedAreaEntity;
      if (!entityId) {
        return;
      }
      const raw = this.agent.env
        .get(EntityStateProvider)
        .getNumericState(entityId);
      if (raw == null) {
        this.logShortCircuitOnce(
          "no-cleaned-area-state",
          `cleanedArea sensor: no numeric state for ${entityId}`,
        );
        return;
      }

      // All-or-nothing: only infer when every selected area has a usable size,
      // otherwise leave the first-area fallback in place.
      const customAreas = mapping?.customServiceAreas;
      const ordered: { areaId: number; sizeSqm: number }[] = [];
      // Attribution always walks ascending: with vacuumAscendingRoomOrder set
      // activeAreas already is, and without it this preserves the long-standing
      // assumption that batch vacuums clean rooms in ascending id order (#368).
      for (const areaId of [...s.activeAreas].sort((a, b) => a - b)) {
        const size = customAreas?.[areaId - 1]?.sizeSqm;
        if (typeof size !== "number" || !Number.isFinite(size) || size <= 0) {
          this.logShortCircuitOnce(
            "no-sizes",
            "cleanedArea sensor: not every selected area has a sizeSqm",
          );
          return;
        }
        ordered.push({ areaId, sizeSqm: size });
      }

      // Re-baseline if the sensor dropped below the baseline (per-clean reset).
      if (s.cleanedAreaBaseline == null || raw < s.cleanedAreaBaseline) {
        s.cleanedAreaBaseline = raw;
      }
      const cleaned = Math.max(0, raw - s.cleanedAreaBaseline);

      const { currentArea, completed } = inferCleanedAreaProgress(
        cleaned,
        ordered,
      );
      logger.debug(
        `cleanedArea: raw=${raw} baseline=${s.cleanedAreaBaseline} ` +
          `cleaned=${cleaned} sizes=[${ordered
            .map((o) => `${o.areaId}:${o.sizeSqm}`)
            .join(",")}] -> current=${currentArea} ` +
          `completed=[${completed.join(",")}]`,
      );
      for (const id of completed) {
        s.completedAreas.add(id);
      }
      if (currentArea === s.lastCurrentArea) {
        return;
      }
      s.lastCurrentArea = currentArea;
      this.trySetCurrentArea(currentArea);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (!msg.includes("No provider for") && !msg.includes("not supported")) {
        logger.warn(`cleanedArea room update failed: ${msg}`);
      }
    }
  }

  /**
   * Safely update ServiceArea.currentArea and progress.
   * When areaId is set, marks it as Operating in progress.
   * When areaId is null (Idle), marks all Operating/Pending as Completed.
   * No-op if ServiceArea is not available on this endpoint.
   */
  private trySetCurrentArea(areaId: number | null) {
    try {
      const serviceArea = this.agent.get(ServiceAreaBehavior);
      if (serviceArea.state.currentArea !== areaId) {
        serviceArea.state.currentArea = areaId;
        logger.debug(`currentArea set to ${areaId}`);
      }
      this.updateProgress(serviceArea, areaId);
    } catch {
      // ServiceArea not available on this endpoint
    }
  }

  /**
   * Update progress entries to reflect the current operating area.
   * - null: mark all areas as Completed (cleaning done)
   * - areaId: mark that area as Operating, others as Pending
   *
   * Uses the activeAreas snapshot (plain number array) instead of
   * managed state entries, which avoids infinite recursion in
   * matter.js property getters during transaction pre-commit.
   */
  private updateProgress(
    serviceArea: InstanceType<typeof ServiceAreaBehavior>,
    areaId: number | null,
  ) {
    const s = getSession(this.endpoint);
    if (s.activeAreas.length === 0) return;

    const state = progressState(serviceArea);

    if (areaId === null) {
      // Cleaning finished, mark all active areas as Completed
      state.progress = s.activeAreas.map((id) => ({
        areaId: id,
        status: ServiceArea.OperationalStatus.Completed,
      }));
    } else {
      // Mark current area as Operating, completed areas as Completed,
      // remaining areas as Pending.
      state.progress = s.activeAreas.map((id) => ({
        areaId: id,
        status:
          id === areaId
            ? ServiceArea.OperationalStatus.Operating
            : s.completedAreas.has(id)
              ? ServiceArea.OperationalStatus.Completed
              : ServiceArea.OperationalStatus.Pending,
      }));
    }
  }

  /**
   * Update progress entries from tracking state without any area
   * operating. Used on mid-session transitions (e.g. vacuum-then-mop
   * tool swap) where the vacuum is temporarily idle but the session
   * is not finished: completed areas stay Completed, remaining areas
   * stay Pending.
   */
  private updateProgressFromTracking(
    serviceArea: InstanceType<typeof ServiceAreaBehavior>,
  ) {
    const s = getSession(this.endpoint);
    if (s.activeAreas.length === 0) return;

    progressState(serviceArea).progress = s.activeAreas.map((id) => ({
      areaId: id,
      status: s.completedAreas.has(id)
        ? ServiceArea.OperationalStatus.Completed
        : ServiceArea.OperationalStatus.Pending,
    }));
  }

  /**
   * Stop before finishing: mark the areas the vacuum actually reached as
   * Completed and the rest as Skipped (an out-of-band stop per the Matter
   * ServiceArea spec), then clear currentArea. The old path marked every
   * area Completed, which told Apple Home rooms were cleaned when they were
   * not, so they got dropped from the next selection (#367).
   */
  private finalizeProgressOnStop() {
    const s = getSession(this.endpoint);
    try {
      const serviceArea = this.agent.get(ServiceAreaBehavior);
      if (s.activeAreas.length > 0) {
        const last = serviceArea.state.currentArea;
        progressState(serviceArea).progress = s.activeAreas.map((id) => ({
          areaId: id,
          status:
            s.completedAreas.has(id) || id === last || id === s.lastCurrentArea
              ? ServiceArea.OperationalStatus.Completed
              : ServiceArea.OperationalStatus.Skipped,
        }));
      }
      serviceArea.state.currentArea = null;
    } catch {
      // ServiceArea not available
    }
  }

  /**
   * A clean started from HA, the vendor app, Alexa or a room switch is not
   * the last job with a selection. Keeping that job's rooms made
   * Apple Home show "cleaning 3 rooms" for a one room clean (#492).
   */
  private parkSelectedAreas() {
    const s = getSession(this.endpoint);
    try {
      const serviceArea = this.agent.get(ServiceAreaBehavior);
      const state = progressState(serviceArea);
      if (state.selectedAreas.length > 0) {
        s.parkedAreas = [...state.selectedAreas];
        state.selectedAreas = [];
      }
      if (state.progress?.length) {
        state.progress = [];
      }
    } catch {
      // ServiceArea not available
    }
  }

  /**
   * Put the parked selection back once the outside clean is over. Apple
   * Home does not re-send a selection it thinks is still set (#317).
   * A newer controller selection wins.
   */
  private restoreParkedAreas() {
    const s = getSession(this.endpoint);
    if (s.parkedAreas.length === 0) return;
    try {
      const serviceArea = this.agent.get(ServiceAreaBehavior);
      if (serviceArea.state.selectedAreas.length === 0) {
        serviceArea.state.selectedAreas = s.parkedAreas;
      }
    } catch {
      // ServiceArea not available
    }
    s.parkedAreas = [];
  }

  /**
   * HA can take 15 s to report cleaning after a start. Apple Home drops its
   * own "Vacuuming" after about 10 s and shows Cleaning + Docked as "Ready,
   * Resume Cleaning Later" until then (#496). holdStart keeps it until HA
   * confirms the start or the hold ends (#595).
   */
  private showRunning() {
    let running = false;
    try {
      const opState = this.agent.get(RvcOperationalStateBehavior);
      if (idleOperationalStates.has(opState.state.operationalState)) {
        opState.state.operationalState =
          RvcOperationalState.OperationalState.Running;
      }
      running =
        opState.state.operationalState ===
        RvcOperationalState.OperationalState.Running;
    } catch {
      // RvcOperationalState not available
    }
    this.holdStart(running);
  }

  /**
   * Find the ServiceArea area ID that corresponds to a run mode value,
   * by default by matching the mode label to the area location name.
   */
  private findAreaIdForMode(mode: number): number | null {
    try {
      const resolved = this.state.config.getAreaIdForMode?.(mode, this.agent);
      if (resolved !== undefined) return resolved;
      const serviceArea = this.agent.get(ServiceAreaBehavior);
      const modeEntry = this.state.supportedModes.find((m) => m.mode === mode);
      if (!modeEntry) return null;

      const area = serviceArea.state.supportedAreas.find(
        (a) => a.areaInfo.locationInfo?.locationName === modeEntry.label,
      );
      return area?.areaId ?? null;
    } catch {
      return null;
    }
  }

  /** Explicit controller stop or dock: the job is over, queued rooms too. */
  endSession() {
    const s = getSession(this.endpoint);
    this.finalizeProgressOnStop();
    this.restoreParkedAreas();
    resetSession(s);
    s.observedCleaning = false;
    s.startAction = undefined;
    s.modeBeforeOffline = undefined;
  }

  override changeToMode(
    request: ModeBase.ChangeToModeRequest,
  ): ModeBase.ChangeToModeResponse {
    const s = getSession(this.endpoint);
    const homeAssistant = this.agent.get(HomeAssistantEntityBehavior);
    const { newMode } = request;

    // Validate mode exists in supportedModes (matches matter.js base behavior)
    if (
      newMode !== this.state.currentMode &&
      !this.state.supportedModes.some((m) => m.mode === newMode)
    ) {
      return {
        status: ModeBase.ModeChangeStatus.UnsupportedMode,
        statusText: `Unsupported mode: ${newMode}`,
      };
    }

    // A refused start leaves mode, session, progress and operational state alone.
    // Read the current HA precondition, not a cached Matter state.
    if (newMode !== RvcSupportedRunMode.Idle) {
      const reason = this.state.config.getStartError?.(
        homeAssistant.entity.state,
        this.agent,
      );
      if (reason) {
        return {
          status: ModeBase.ModeChangeStatus.GenericFailure,
          statusText: trimToLength(reason, 64, "...") ?? "Robot is not ready",
        };
      }
    }

    const restore = saveStartState(s, this.agent);
    if (newMode !== RvcSupportedRunMode.Idle) {
      if (!commandFromAlexa(this.context, this.env)) {
        // Apple starts its unchanged selection without re-sending it (#317)
        this.restoreParkedAreas();
      } else if (
        isRoomMode(newMode) ||
        !(s.observedCleaning || s.startAction)
      ) {
        // Alexa neither sees nor sets a selection (#497), an old one from Apple
        // must not replace what it asked for. A plain start during a job starts
        // that job's rooms again, HA paused counts as cleaning here.
        this.parkSelectedAreas();
      }
      s.haCleaning = true;
    }

    // Check for room-specific cleaning mode
    if (isRoomMode(newMode)) {
      // When selectedAreas exist (e.g. Apple Home sends selectAreas before
      // changeToMode), prefer area-based cleaning over mode-based room selection.
      let serviceArea: ServiceAreaBehavior | undefined;
      try {
        serviceArea = this.agent.get(ServiceAreaBehavior);
      } catch {
        // ServiceArea not available, fall through to mode-based room cleaning
      }
      if (serviceArea && serviceArea.state.selectedAreas?.length > 0) {
        // Snapshot, the controller may change its selection during the job
        resetSession(
          s,
          this.orderSelectedAreas(serviceArea.state.selectedAreas),
        );
        // Dispatch reads selectedAreas, so write the order back in case the
        // selection was stored before the flag changed (#368).
        serviceArea.state.selectedAreas = [...s.activeAreas];
        s.cleanedAreaBaseline = this.readCleanedAreaSqm();
        this.trySetCurrentArea(s.activeAreas[0]);
        const start = () => this.state.config.start(void 0, this.agent);
        if (!this.startOrRestore(start, restore)) return roomNotAvailable();
        this.showRunning();
        this.state.currentMode = newMode;
        return {
          status: ModeBase.ModeChangeStatus.Success,
          statusText: "Starting room cleaning",
        };
      }

      if (this.state.config.cleanRoom) {
        const areaId = this.findAreaIdForMode(newMode);
        resetSession(s, areaId !== null ? [areaId] : []);
        this.trySetCurrentArea(areaId);
        if (areaId === null) this.clearAreaProgress();
        const start = () => this.state.config.cleanRoom?.(newMode, this.agent);
        if (!this.startOrRestore(start, restore)) return roomNotAvailable();
        this.showRunning();
        this.state.currentMode = newMode;
        return {
          status: ModeBase.ModeChangeStatus.Success,
          statusText: "Starting room cleaning",
        };
      }
    }

    switch (newMode) {
      case RvcSupportedRunMode.Cleaning: {
        // A new job, also without a selection: drop rooms and queue left over
        resetSession(s);
        // Set currentArea from selectedAreas if a controller pre-selected areas
        try {
          const serviceArea = this.agent.get(ServiceAreaBehavior);
          if (serviceArea.state.selectedAreas?.length > 0) {
            s.activeAreas = this.orderSelectedAreas(
              serviceArea.state.selectedAreas,
            );
            // Same write-back as the area-based branch above (#368).
            serviceArea.state.selectedAreas = [...s.activeAreas];
            s.cleanedAreaBaseline = this.readCleanedAreaSqm();
            this.trySetCurrentArea(s.activeAreas[0]);
          } else if (serviceArea.state.supportedAreas.length > 1) {
            // An empty selection is every area (#562). Like a selection, the
            // first one shows as operating until a room sensor knows better,
            // Apple shows Preparing without one. A vacuum without rooms only
            // has the default "Home" area and keeps the old empty progress.
            s.activeAreas = serviceArea.state.supportedAreas
              .map((a) => a.areaId)
              .sort((a, b) => a - b);
            s.wholeHome = true;
            this.trySetCurrentArea(s.activeAreas[0]);
          }
        } catch {
          // ServiceArea not available
        }
        // no job rooms: show none, not the last job's
        if (s.activeAreas.length === 0) this.clearAreaProgress();
        const start = () => this.state.config.start(void 0, this.agent);
        if (!this.startOrRestore(start, restore)) return roomNotAvailable();
        this.showRunning();
        break;
      }
      case RvcSupportedRunMode.Idle:
        // Throws while HA is unreachable, the robot keeps its job then
        homeAssistant.callAction(
          this.state.config.returnToBase(void 0, this.agent),
        );
        this.endSession();
        break;
      default:
        homeAssistant.callAction(this.state.config.pause(void 0, this.agent));
        break;
    }
    this.state.currentMode = newMode;
    return {
      status: ModeBase.ModeChangeStatus.Success,
      statusText: "Mode switched",
    };
  }
}

namespace RvcRunModeServerBase {
  export class Internal extends Base.Internal {
    startHold?: Timer;
  }
  export class State extends Base.State {
    config!: RvcRunModeServerConfig;
  }
}

/** Matter GoHome ends the job like a stop to Idle does. */
export function endCleaningSession(agent: Agent) {
  if (agent.has(RvcRunModeServerBase)) {
    agent.get(RvcRunModeServerBase).endSession();
  }
}

/**
 * Create an RvcRunMode behavior with initial state.
 * The initialState MUST include supportedModes - Matter.js requires this at pairing time.
 */
export function RvcRunModeServer(
  config: RvcRunModeServerConfig,
  initialState?: RvcRunModeServerInitialState,
) {
  const defaultModes: RvcRunMode.ModeOption[] = [
    {
      label: "Idle",
      mode: RvcSupportedRunMode.Idle,
      modeTags: [{ value: RvcRunMode.ModeTag.Idle }],
    },
    {
      label: "Cleaning",
      mode: RvcSupportedRunMode.Cleaning,
      modeTags: [{ value: RvcRunMode.ModeTag.Cleaning }],
    },
  ];

  return RvcRunModeServerBase.set({
    config,
    supportedModes: initialState?.supportedModes ?? defaultModes,
    currentMode: initialState?.currentMode ?? RvcSupportedRunMode.Idle,
  });
}
