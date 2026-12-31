import type {
  HomeAssistantEntityInformation,
  HomeAssistantEntityState,
} from "@home-assistant-matter-hub/common";
import { classifyController } from "@home-assistant-matter-hub/common";
import {
  type Duration,
  type Environment,
  Logger,
  Millis,
  Seconds,
} from "@matter/general";
import type { Endpoint, FabricIndex } from "@matter/main";
// OnOffServer comes from matter.js, not from ./on-off-server.js, because that
// module already imports this one and the cycle would break at load time.
import { OnOffServer } from "@matter/main/behaviors";
import { LevelControl } from "@matter/main/clusters/level-control";
import { FabricManager } from "@matter/main/protocol";
import { BridgeDataProvider } from "../../services/bridges/bridge-data-provider.js";
import type { HomeAssistantAction } from "../../services/home-assistant/home-assistant-actions.js";
import { applyPatchState } from "../../utils/apply-patch-state.js";
import type { FeatureSelection } from "../../utils/feature-selection.js";
import {
  endColorMove,
  peekPendingColorStaging,
} from "./color-control-server.js";
import { DefaultTransitionLevelControlServer as Base } from "./default-transition-level-control-server.js";
import { HomeAssistantEntityBehavior } from "./home-assistant-entity-behavior.js";
import { setOptimisticOnOff } from "./on-off-server.js";
import type { ValueGetter, ValueSetter } from "./utils/cluster-config.js";

// Which controller sent the current command, resolved through its fabric.
// Unknown for a local write or a fabric the node does not know, and unknown
// never counts as Alexa (#460).
export function commandFromAlexa(
  context: { fabric?: FabricIndex },
  env: Environment,
): boolean {
  const fabricIndex = context.fabric;
  if (fabricIndex == null) return false;
  const fabric = env.maybeGet(FabricManager)?.maybeFor(fabricIndex);
  return fabric != null && classifyController(fabric.rootVendorId) === "alexa";
}

// Track when lights were turned on to detect Alexa's brightness reset pattern
const lastTurnOnTimestamps = new Map<string, number>();
const LAST_TURN_ON_TTL_MS = 60_000;

// Track when lights were turned off via Matter, to detect Google's
// off-then-store-level sequence (#434).
const lastTurnOffTimestamps = new Map<
  string,
  { ts: number; haLastChanged: string | undefined }
>();
const DEFAULT_OFF_SUPPRESSION_WINDOW_MS = 1000;
let offSuppressionWindowMs = DEFAULT_OFF_SUPPRESSION_WINDOW_MS;

// Test seam: shrink the window so the "window expired" path is reachable
// without a 1s wait. Production code never calls this.
export function setOffSuppressionWindowMsForTests(ms: number): void {
  offSuppressionWindowMs = ms;
}
export { DEFAULT_OFF_SUPPRESSION_WINDOW_MS };

// Track optimistic level writes to prevent stale HA state from overwriting them.
// After a controller command, the HA state update with the OLD brightness can
// arrive before HA processes the new command, causing the UI to revert.
// Instead of a blanket cooldown, we track the expected level and only skip HA
// updates that report a DIFFERENT (stale) value. Updates confirming the expected
// value (within tolerance) are accepted immediately.
interface OptimisticLevelState {
  expectedLevel: number;
  timestamp: number;
}
const optimisticLevelState = new Map<string, OptimisticLevelState>();
const OPTIMISTIC_TIMEOUT_MS = 3000;
const OPTIMISTIC_TOLERANCE = 5;

// Sweep stale entries so removed entities don't linger forever in either
// map. Cheap enough to call on every set/get of the involved entity.
function sweepOptimisticLevel(now: number) {
  for (const [key, value] of optimisticLevelState) {
    if (now - value.timestamp > OPTIMISTIC_TIMEOUT_MS) {
      optimisticLevelState.delete(key);
    }
  }
}
function sweepLastTurnOn(now: number) {
  for (const [key, ts] of lastTurnOnTimestamps) {
    if (now - ts > LAST_TURN_ON_TTL_MS) {
      lastTurnOnTimestamps.delete(key);
    }
  }
}
function sweepLastTurnOff(now: number) {
  for (const [key, entry] of lastTurnOffTimestamps) {
    if (now - entry.ts > LAST_TURN_ON_TTL_MS) {
      lastTurnOffTimestamps.delete(key);
    }
  }
}

// A Move with a rate is one long HA transition. Stop works out how far it got.
interface RunningMove {
  startLevel: number;
  targetLevel: number;
  startedAt: number;
  durationMs: number;
  // MoveWithOnOff Down, HA may report the light off before the fade is over
  endsOff: boolean;
  // What HA showed before the move, that level can still come in late
  haLevel?: number;
  // The last level HA reported was on the way
  progressed?: boolean;
  // last_changed of an off that says nothing about the fade
  knownOff?: string;
}
const runningMoves = new Map<string, RunningMove>();

// undefined once the move is over
function reachedLevel(move: RunningMove | undefined): number | undefined {
  if (move == null) return undefined;
  const done = (Date.now() - move.startedAt) / move.durationMs;
  return done < 1
    ? Math.round(move.startLevel + (move.targetLevel - move.startLevel) * done)
    : undefined;
}

// Called by OnOffServer once an On or Off went out, HA ends the fade then
export function endRunningMove(entityId: string) {
  runningMoves.delete(entityId);
}

// The level of a scene recalled while the light is off. The On of the scene, or
// any later one, takes it along.
const stagedLevels = new Map<string, { owner: Endpoint; data: object }>();

export function peekStagedLevel(entityId: string): object | undefined {
  return stagedLevels.get(entityId)?.data;
}

export function clearStagedLevel(entityId: string) {
  stagedLevels.delete(entityId);
}

/**
 * Called by OnOffServer when a light is turned on via Matter command.
 * Used to detect Alexa's brightness reset pattern.
 */
export function notifyLightTurnedOn(entityId: string): void {
  const now = Date.now();
  sweepLastTurnOn(now);
  lastTurnOnTimestamps.set(entityId, now);
}

/**
 * Called by OnOffServer when a light is turned off via Matter command.
 * Used to detect Google's off-then-store-level sequence (#434).
 */
export function notifyLightTurnedOff(
  entityId: string,
  haLastChanged: string | undefined,
) {
  const now = Date.now();
  sweepLastTurnOff(now);
  lastTurnOffTimestamps.set(entityId, { ts: now, haLastChanged });
}

const logger = Logger.get("LevelControlServer");

export interface LevelControlConfig {
  getValuePercent: ValueGetter<number | null>;
  // undefined: a level has nothing to do in HA
  moveToLevelPercent: (
    ...args: Parameters<ValueSetter<number>>
  ) => HomeAssistantAction | undefined;
}

const FeaturedBase = Base.with("OnOff", "Lighting");

export class LevelControlServerBase extends FeaturedBase {
  declare state: LevelControlServerBase.State;
  private byCommand = false;

  override async [Symbol.asyncDispose]() {
    const { entityId } = this.agent.get(HomeAssistantEntityBehavior);
    if (stagedLevels.get(entityId)?.owner === this.endpoint) {
      stagedLevels.delete(entityId);
    }
    await super[Symbol.asyncDispose]();
  }

  override async initialize() {
    // Set default values BEFORE super.initialize() to prevent validation errors.
    // The Lighting feature requires currentLevel to be in valid range (1-254).
    // If the light is OFF, brightness from HA is null, which could cause issues.
    if (this.state.currentLevel == null) {
      this.state.currentLevel = 1; // Minimum valid level for Lighting feature
    }
    if (this.state.minLevel == null) {
      this.state.minLevel = 1;
    }
    if (this.state.maxLevel == null) {
      this.state.maxLevel = 0xfe; // 254
    }
    // Force onLevel to null so the base class's handleOnOffChange never
    // overwrites currentLevel when the device turns on. Without this,
    // Apple Home lights jump to 100% on every turn-on (#225).
    this.state.onLevel = null;

    try {
      await super.initialize();
    } catch (error) {
      logger.error("super.initialize() failed:", error);
      throw error;
    }
    const homeAssistant = await this.agent.load(HomeAssistantEntityBehavior);
    this.update(homeAssistant.entity);
    this.reactTo(homeAssistant.onChange, this.update, { lock: true });
    this.reactTo(homeAssistant.events.actionFailed, this.dropOptimistic);
  }

  private dropOptimistic() {
    const { entityId } = this.agent.get(HomeAssistantEntityBehavior);
    optimisticLevelState.delete(entityId);
    runningMoves.delete(entityId);
  }

  // matter.js stops a move once OnOff goes off. That must not send a level.
  override handleOnOffChange(onOff: boolean) {
    if (onOff) {
      return super.handleOnOffChange(onOff);
    }
    const { entityId } = this.agent.get(HomeAssistantEntityBehavior);
    if (!runningMoves.get(entityId)?.endsOff) {
      runningMoves.delete(entityId);
    }
    return super.stopLogic();
  }

  private update(entity: HomeAssistantEntityInformation) {
    if (!entity.state || !entity.state.attributes) {
      return;
    }
    const { state } = entity;
    if (state.state === "on" && this.isOn()) {
      stagedLevels.delete(entity.entity_id);
    }
    const config = this.state.config;

    const minLevel = 1;
    const maxLevel = 0xfe;

    // Get brightness as percentage (0.0-1.0) from Home Assistant.
    // Map the fraction onto the full 1..254 scale (fraction * 254) so it stays
    // in step with the config's brightness math and round-trips cleanly (#402).
    const currentLevelPercent = config.getValuePercent(state, this.agent);
    let currentLevel =
      currentLevelPercent != null
        ? Math.round(currentLevelPercent * maxLevel)
        : null;

    if (currentLevel != null) {
      currentLevel = Math.min(Math.max(minLevel, currentLevel), maxLevel);
    }

    const move = runningMoves.get(entity.entity_id);
    if (move != null && this.overruled(move, state, currentLevel)) {
      runningMoves.delete(entity.entity_id);
    }

    // Protect optimistic level from stale HA state updates.
    // Accept updates that confirm the expected value; skip stale ones.
    const optimistic = optimisticLevelState.get(entity.entity_id);
    if (optimistic != null && currentLevel != null) {
      if (Date.now() - optimistic.timestamp > OPTIMISTIC_TIMEOUT_MS) {
        optimisticLevelState.delete(entity.entity_id);
      } else if (
        Math.abs(currentLevel - optimistic.expectedLevel) <=
        OPTIMISTIC_TOLERANCE
      ) {
        optimisticLevelState.delete(entity.entity_id);
      } else {
        currentLevel = null;
      }
    }

    applyPatchState(this.state, {
      minLevel: minLevel,
      maxLevel: maxLevel,
      ...(currentLevel != null ? { currentLevel: currentLevel } : {}),
    });
  }

  // Whether something else in HA took over from a running move
  private overruled(
    move: RunningMove,
    state: HomeAssistantEntityState,
    level: number | null,
  ): boolean {
    const late = Date.now() - move.startedAt > OPTIMISTIC_TIMEOUT_MS;
    if (state.state === "off" && move.endsOff) {
      // Many lights report the off they fade to at once. One that comes later,
      // or after a level on the way, was switched off by someone else.
      if (move.progressed || (late && state.last_changed !== move.knownOff)) {
        return true;
      }
      move.knownOff = state.last_changed;
      return false;
    }
    // A light group reports a mean, which drops when a member joins from off
    if (
      level == null ||
      state.state !== "on" ||
      "entity_id" in state.attributes ||
      (move.haLevel != null &&
        Math.abs(level - move.haLevel) <= OPTIMISTIC_TOLERANCE)
    ) {
      return false;
    }
    move.haLevel = undefined;
    const direction = move.targetLevel < move.startLevel ? -1 : 1;
    const done = (level - move.startLevel) * direction;
    // A level ahead of the fade is the target or a late one from before it
    const reached = reachedLevel(move) ?? move.targetLevel;
    move.progressed =
      done > OPTIMISTIC_TOLERANCE &&
      (level - reached) * direction <= OPTIMISTIC_TOLERANCE;
    // Set brighter or darker than where the move began, HA is not on it anymore
    return late && done < -OPTIMISTIC_TOLERANCE;
  }

  override stepLogic(
    stepMode: LevelControl.StepMode,
    stepSize: number,
    transitionTime: Duration | null,
    withOnOff = false,
  ) {
    const homeAssistant = this.agent.get(HomeAssistantEntityBehavior);
    const config = this.state.config;
    const entityId = homeAssistant.entity.entity_id;

    const currentPercent = config.getValuePercent(
      homeAssistant.entity.state,
      this.agent,
    );
    // Most lights report no brightness while off, a step up that sets OnOff
    // turns them on from the remembered level. Other entities mapped to a
    // dimmable type have no brightness to step from.
    const fromOff =
      currentPercent == null &&
      withOnOff &&
      stepMode === LevelControl.StepMode.Up &&
      entityId.startsWith("light.") &&
      homeAssistant.entity.state?.state === "off";
    const reached = reachedLevel(runningMoves.get(entityId));
    if (currentPercent == null && !fromOff && reached == null) {
      return;
    }

    // Step from the optimistic Matter level so rapid steps accumulate. Only
    // trust it while a fresh optimistic write is still pending; once that
    // expires (or never existed) the HA read wins, so a command HA never
    // confirmed can't seed later steps.
    const now = Date.now();
    const optimistic = optimisticLevelState.get(entityId);
    const optimisticFresh =
      optimistic != null && now - optimistic.timestamp <= OPTIMISTIC_TIMEOUT_MS;
    const currentLevel =
      reached ??
      ((currentPercent == null || optimisticFresh) &&
      this.state.currentLevel != null
        ? this.state.currentLevel
        : Math.round((currentPercent ?? 0) * this.maxLevel));

    const direction = stepMode === LevelControl.StepMode.Up ? 1 : -1;
    const targetLevel = Math.max(
      this.minLevel,
      Math.min(this.maxLevel, currentLevel + stepSize * direction),
    );

    const targetPercent = targetLevel / this.maxLevel;
    const action = config.moveToLevelPercent(targetPercent, this.agent);
    if (action == null) {
      return;
    }
    if (reached == null) {
      const setsOnOff = this.levelSetsOnOff(action);
      // Some lights keep brightness while off, only a step up that sets OnOff
      // may turn them on.
      if (setsOnOff && !(withOnOff && direction > 0)) {
        return;
      }
      if (currentLevel === targetLevel && !setsOnOff) {
        return;
      }
    }
    this.applyStagedColor(action);
    this.applyTransition(action, transitionTime, reached != null);

    // Update currentLevel immediately so controllers get instant feedback
    this.showLevel(targetLevel);

    this.turnOnWithLevel(action);
    homeAssistant.callAction(action);
    runningMoves.delete(entityId);
    stagedLevels.delete(entityId);
  }

  // HA has no continuous move, one long transition to the end of the range
  // comes closest.
  override moveLogic(
    moveMode: LevelControl.MoveMode,
    rate: number | null,
    withOnOff = false,
    options: LevelControl.Options = {},
  ) {
    const up = moveMode === LevelControl.MoveMode.Up;
    const targetLevel = up ? this.maxLevel : this.minLevel;
    const endsOff = !up && withOnOff;
    const homeAssistant = this.agent.get(HomeAssistantEntityBehavior);
    const { entityId } = homeAssistant;
    // light.turn_off would leave the switches of a group on
    if (
      (endsOff && !entityId.startsWith("light.")) ||
      this.state.config.moveToLevelPercent(
        targetLevel / this.maxLevel,
        this.agent,
      )?.action !== "light.turn_on"
    ) {
      return super.moveLogic(moveMode, rate, withOnOff, options);
    }
    // During a fade to off the light is still on
    const reached = reachedLevel(runningMoves.get(entityId));
    const isOn = this.isOn() || reached != null;
    if (!isOn && !(up && withOnOff)) {
      return;
    }
    const startLevel = reached ?? (isOn ? this.currentLevel : this.minLevel);
    const transition = Millis(
      rate ? (Math.abs(targetLevel - startLevel) / rate) * 1000 : 0,
    );
    // This and a Stop after it are not the level Google stores after an Off (#434)
    lastTurnOffTimestamps.delete(entityId);
    if (endsOff) {
      const action: HomeAssistantAction = { action: "light.turn_off" };
      this.applyTransition(action, transition);
      const onOff = this.agent.get(OnOffServer) as OnOffServer & {
        endTimedOn?: () => void;
      };
      applyPatchState(onOff.state, { onOff: false });
      setOptimisticOnOff(entityId, false);
      homeAssistant.callAction(action);
      endColorMove(this.agent);
      // Last, a call that throws must leave the countdown running
      onOff.endTimedOn?.();
      runningMoves.delete(entityId);
    } else {
      this.sendLevel(targetLevel, transition);
    }
    if (transition > 0) {
      const { state } = homeAssistant.entity;
      const shown = this.state.config.getValuePercent(state, this.agent);
      runningMoves.set(entityId, {
        startLevel,
        targetLevel,
        startedAt: Date.now(),
        durationMs: transition,
        endsOff,
        haLevel: shown != null ? shown * this.maxLevel : undefined,
        knownOff: state.state === "off" ? state.last_changed : undefined,
      });
    }
  }

  override stopLogic(options: LevelControl.Options = {}) {
    const { entityId } = this.agent.get(HomeAssistantEntityBehavior);
    const level = reachedLevel(runningMoves.get(entityId));
    if (level != null) {
      this.sendLevel(level, null);
    }
    return super.stopLogic(options);
  }

  override stop(request: LevelControl.StopRequest) {
    return super.stop(this.duringFade(request));
  }

  override move(request: LevelControl.MoveRequest) {
    return super.move(this.duringFade(request));
  }

  override step(request: LevelControl.StepRequest) {
    return super.step(this.duringFade(request));
  }

  // OnOff is false from the start of a fade to off, but the light is still on.
  // matter.js would drop a command without ExecuteIfOff.
  private duringFade<
    T extends {
      optionsMask: LevelControl.Options;
      optionsOverride: LevelControl.Options;
    },
  >(request: T): T {
    const { entityId } = this.agent.get(HomeAssistantEntityBehavior);
    if (this.isOn() || reachedLevel(runningMoves.get(entityId)) == null) {
      return request;
    }
    return {
      ...request,
      optionsMask: { ...request.optionsMask, executeIfOff: true },
      optionsOverride: { ...request.optionsOverride, executeIfOff: true },
    };
  }

  override moveToLevel(request: LevelControl.MoveToLevelRequest) {
    this.byCommand = true;
    try {
      return super.moveToLevel(this.duringFade(request));
    } finally {
      this.byCommand = false;
    }
  }

  override moveToLevelWithOnOff(request: LevelControl.MoveToLevelRequest) {
    this.byCommand = true;
    try {
      return super.moveToLevelWithOnOff(request);
    } finally {
      this.byCommand = false;
    }
  }

  // matter.js calls this directly for a scene. The scene has its own OnOff, so
  // the level must not turn on what is off, it waits for the On instead.
  override moveToLevelLogic(level: number, transitionTime: Duration | null) {
    const action = this.state.config.moveToLevelPercent(
      level / this.maxLevel,
      this.agent,
    );
    if (this.byCommand || this.isOn() || !action?.action.endsWith(".turn_on")) {
      this.sendLevel(level, transitionTime);
      return;
    }
    this.showLevel(level);
    this.applyTransition(action, transitionTime);
    if (action.data) {
      stagedLevels.set(this.agent.get(HomeAssistantEntityBehavior).entityId, {
        owner: this.endpoint,
        data: action.data,
      });
    }
  }

  private isOn(): boolean {
    return (
      this.agent.has(OnOffServer) && this.agent.get(OnOffServer).state.onOff
    );
  }

  // Shown at once and shielded from a stale HA update
  private showLevel(level: number) {
    const { entityId } = this.agent.get(HomeAssistantEntityBehavior);
    const now = Date.now();
    this.state.currentLevel = level;
    sweepOptimisticLevel(now);
    optimisticLevelState.set(entityId, {
      expectedLevel: level,
      timestamp: now,
    });
  }

  private sendLevel(level: number, transitionTime: Duration | null) {
    const homeAssistant = this.agent.get(HomeAssistantEntityBehavior);
    const config = this.state.config;
    const entityId = homeAssistant.entity.entity_id;
    const endsMove = reachedLevel(runningMoves.get(entityId)) != null;

    // Google's "turn off the room" sends onOff.off and roughly 10ms later a
    // moveToLevelWithOnOff carrying the level it wants remembered, with an
    // all-zero optionsMask. Options cannot tell the two cases apart: per spec
    // ExecuteIfOff only gates the non-WithOnOff commands, and we pin
    // executeIfOff true on purpose for Alexa (see LevelControlServer below).
    // So this is a deliberate deviation from the reference implementation:
    // while a Matter off for this entity is fresh and the OnOff attribute
    // still reads false, keep the level on the Matter attribute so the
    // controller UI stays consistent, and send nothing to HA (#434).
    const lastTurnOff = lastTurnOffTimestamps.get(entityId);
    const sinceTurnOff =
      lastTurnOff != null ? Date.now() - lastTurnOff.ts : null;
    // Tiebreaker: right after the off HA still reports the stale "on", so
    // plain state cannot discriminate. A wall switch relighting the lamp
    // inside the window shows as an "on" whose last_changed DIFFERS from the
    // one captured at off time; identity beats clock comparison, HA and hub
    // clocks need not agree. Known residual: the stamp is not fabric scoped,
    // so two controllers fighting over one lamp inside the window resolve to
    // the off; that ambiguity is inherent and bounded by the window.
    const haState = homeAssistant.entity.state;
    const freshHaOn =
      haState?.state === "on" &&
      lastTurnOff != null &&
      haState.last_changed !== lastTurnOff.haLastChanged;
    if (
      sinceTurnOff != null &&
      sinceTurnOff < offSuppressionWindowMs &&
      !freshHaOn &&
      this.agent.has(OnOffServer) &&
      this.agent.get(OnOffServer).state.onOff === false
    ) {
      this.showLevel(Math.min(Math.max(this.minLevel, level), this.maxLevel));
      stagedLevels.delete(entityId);
      logger.debug(
        `[${entityId}] Storing level ${level} without calling HA - moveToLevel arrived ` +
          `${sinceTurnOff}ms after a Matter off while still off (#434)`,
      );
      return;
    }

    // Level 1..254 maps to a full-scale 0..1 fraction (level / 254). Combined
    // with the config's *255 this makes Google's level 30 arrive as brightness
    // 30 instead of 29, and keeps the round-trip stable (#402).
    const levelPercent = level / this.maxLevel;

    // Alexa workaround (#142, opt-in): after subscription renewal Alexa sends
    // on() followed by moveToLevel(254) within ~50ms, resetting brightness to
    // 100%. Apple Home's room-level "set to 100%" Siri command uses the same
    // on() + moveToLevel(254) pattern (#306), so this has to stay behind a
    // feature flag, dropping the command by default breaks Apple Home. It also
    // only applies to the Alexa fabric: on a bridge shared with Apple Home the
    // flag swallowed every Siri "set to 100%" (#460).
    const { featureFlags } = this.env.get(BridgeDataProvider);
    if (
      featureFlags?.alexaPreserveBrightnessOnTurnOn === true &&
      commandFromAlexa(this.context, this.env)
    ) {
      const lastTurnOn = lastTurnOnTimestamps.get(entityId);
      const timeSinceTurnOn = lastTurnOn ? Date.now() - lastTurnOn : Infinity;
      if (level >= this.maxLevel && timeSinceTurnOn < 200) {
        logger.debug(
          `[${entityId}] Ignoring moveToLevel(${level}) - Alexa brightness reset detected ` +
            `(${timeSinceTurnOn}ms after turn-on)`,
        );
        return;
      }
    }

    const action = config.moveToLevelPercent(levelPercent, this.agent);
    if (action == null) {
      this.state.currentLevel = level;
      return;
    }
    const current = config.getValuePercent(
      homeAssistant.entity.state,
      this.agent,
    );
    // Skip a level HA already shows, but not while an earlier write is still
    // in flight: HA's stale value would swallow the newer target.
    // Some lights keep brightness while off, so off never counts, and an
    // assumed_state entity may not show the real level at all. HA can also
    // still say on after a Matter Off, the level has to turn the light back on.
    // A running move has to end even at the level HA shows right now.
    const pending = optimisticLevelState.get(entityId);
    if (
      !endsMove &&
      homeAssistant.entity.state?.state !== "off" &&
      homeAssistant.entity.state?.attributes?.assumed_state !== true &&
      current != null &&
      Math.round(current * this.maxLevel) === level &&
      (pending == null ||
        Date.now() - pending.timestamp > OPTIMISTIC_TIMEOUT_MS) &&
      !this.levelSetsOnOff(action)
    ) {
      return;
    }
    this.applyStagedColor(action);
    this.applyTransition(action, transitionTime, endsMove);
    // Update currentLevel immediately so controllers get instant feedback
    // in the command response. Without this, Apple Home reads the stale
    // currentLevel before the HA state update arrives and reverts the UI.
    this.showLevel(level);
    this.turnOnWithLevel(action);
    homeAssistant.callAction(action);
    runningMoves.delete(entityId);
    stagedLevels.delete(entityId);
  }

  // Only lights take a transition, a cover shown as a light does not
  private applyTransition(
    action: HomeAssistantAction,
    transitionTime: Duration | null,
    endsMove = false,
  ) {
    // An explicit 0 ends a running move, the debounce would merge its
    // transition into this call otherwise
    if (
      ((transitionTime != null && transitionTime > 0) || endsMove) &&
      action.action.startsWith("light.")
    ) {
      action.data = {
        ...action.data,
        transition: Seconds.fractionalOf(transitionTime ?? 0),
      };
    }
  }

  // Only light.turn_on is sure to turn the entity on in HA, and it does so for
  // any level, also a plain or the lowest one.
  private levelTurnsOn(action: HomeAssistantAction): boolean {
    return action.action === "light.turn_on";
  }

  // The level turns the light on and Matter still shows it off
  private levelSetsOnOff(action: HomeAssistantAction): boolean {
    return (
      this.levelTurnsOn(action) && this.agent.has(OnOffServer) && !this.isOn()
    );
  }

  // A color set while the light was off waits for the turn-on, and a level
  // turns the light on just as well as On does.
  private applyStagedColor(action: HomeAssistantAction) {
    if (!this.levelTurnsOn(action)) {
      return;
    }
    const staged = peekPendingColorStaging(
      this.agent.get(HomeAssistantEntityBehavior).entityId,
    );
    if (staged) {
      // The level brings its own transition, or none
      const { transition: _, ...color } = staged;
      action.data = { ...color, ...action.data };
    }
  }

  // These overrides skip the matter.js OnOff coupling, so OnOff follows here
  // as on() does.
  private turnOnWithLevel(action: HomeAssistantAction) {
    if (!this.levelSetsOnOff(action)) {
      return;
    }
    applyPatchState(this.agent.get(OnOffServer).state, { onOff: true });
    setOptimisticOnOff(
      this.agent.get(HomeAssistantEntityBehavior).entityId,
      true,
      true,
    );
  }
}

export namespace LevelControlServerBase {
  export class State extends FeaturedBase.State {
    config!: LevelControlConfig;
  }
}

export type LevelControlFeatures = FeatureSelection<
  typeof LevelControl.Cluster
>;

export function LevelControlServer(config: LevelControlConfig) {
  return LevelControlServerBase.set({
    options: { executeIfOff: true },
    config,
  });
}
