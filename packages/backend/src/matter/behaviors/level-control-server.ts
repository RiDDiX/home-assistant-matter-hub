import type { HomeAssistantEntityInformation } from "@home-assistant-matter-hub/common";
import { classifyController } from "@home-assistant-matter-hub/common";
import {
  type Duration,
  type Environment,
  Logger,
  Seconds,
} from "@matter/general";
import type { FabricIndex } from "@matter/main";
// OnOffServer comes from matter.js, not from ./on-off-server.js, because that
// module already imports this one and the cycle would break at load time.
import { OnOffServer } from "@matter/main/behaviors";
import { LevelControl } from "@matter/main/clusters/level-control";
import { FabricManager } from "@matter/main/protocol";
import { BridgeDataProvider } from "../../services/bridges/bridge-data-provider.js";
import type { HomeAssistantAction } from "../../services/home-assistant/home-assistant-actions.js";
import { applyPatchState } from "../../utils/apply-patch-state.js";
import type { FeatureSelection } from "../../utils/feature-selection.js";
import { peekPendingColorStaging } from "./color-control-server.js";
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
  moveToLevelPercent: ValueSetter<number>;
}

const FeaturedBase = Base.with("OnOff", "Lighting");

export class LevelControlServerBase extends FeaturedBase {
  declare state: LevelControlServerBase.State;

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
    optimisticLevelState.delete(
      this.agent.get(HomeAssistantEntityBehavior).entityId,
    );
  }

  private update(entity: HomeAssistantEntityInformation) {
    if (!entity.state || !entity.state.attributes) {
      return;
    }
    const { state } = entity;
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
    // turns them on from the remembered level. A switch mapped to a dimmable
    // type also sends light.turn_on, which does nothing for it.
    const fromOff =
      currentPercent == null &&
      withOnOff &&
      stepMode === LevelControl.StepMode.Up &&
      entityId.startsWith("light.") &&
      homeAssistant.entity.state?.state === "off";
    if (currentPercent == null && !fromOff) {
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
      (currentPercent == null || optimisticFresh) &&
      this.state.currentLevel != null
        ? this.state.currentLevel
        : Math.round((currentPercent ?? 0) * this.maxLevel);

    const direction = stepMode === LevelControl.StepMode.Up ? 1 : -1;
    const targetLevel = Math.max(
      this.minLevel,
      Math.min(this.maxLevel, currentLevel + stepSize * direction),
    );

    const targetPercent = targetLevel / this.maxLevel;
    const action = config.moveToLevelPercent(targetPercent, this.agent);
    if (
      currentLevel === targetLevel &&
      !this.levelSetsOnOff(withOnOff, targetLevel, action)
    ) {
      return;
    }
    this.applyStagedColor(withOnOff, targetLevel, action);
    this.applyTransition(action, transitionTime);

    // Update currentLevel immediately so controllers get instant feedback
    this.state.currentLevel = targetLevel;
    sweepOptimisticLevel(now);
    optimisticLevelState.set(entityId, {
      expectedLevel: targetLevel,
      timestamp: now,
    });

    this.turnOnWithLevel(withOnOff, targetLevel, action);
    homeAssistant.callAction(action);
  }

  override moveToLevelLogic(
    level: number,
    transitionTime: Duration | null,
    withOnOff = false,
  ) {
    const homeAssistant = this.agent.get(HomeAssistantEntityBehavior);
    const config = this.state.config;
    const entityId = homeAssistant.entity.entity_id;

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
      const remembered = Math.min(
        Math.max(this.minLevel, level),
        this.maxLevel,
      );
      this.state.currentLevel = remembered;
      // Shield the remembered level from a stale HA update, same window the
      // dispatch path uses.
      const now = Date.now();
      sweepOptimisticLevel(now);
      optimisticLevelState.set(entityId, {
        expectedLevel: remembered,
        timestamp: now,
      });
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
    const current = config.getValuePercent(
      homeAssistant.entity.state,
      this.agent,
    );
    // Skip a level HA already shows, but not while an earlier write is still
    // in flight: HA's stale value would swallow the newer target.
    // Some lights keep brightness while off, so off never counts, and an
    // assumed_state entity may not show the real level at all. HA can also
    // still say on after a Matter Off, the level has to turn the light back on.
    const pending = optimisticLevelState.get(entityId);
    if (
      homeAssistant.entity.state?.state !== "off" &&
      homeAssistant.entity.state?.attributes?.assumed_state !== true &&
      current != null &&
      Math.round(current * this.maxLevel) === level &&
      (pending == null ||
        Date.now() - pending.timestamp > OPTIMISTIC_TIMEOUT_MS) &&
      !this.levelSetsOnOff(withOnOff, level, action)
    ) {
      return;
    }
    this.applyStagedColor(withOnOff, level, action);
    this.applyTransition(action, transitionTime);
    // Update currentLevel immediately so controllers get instant feedback
    // in the command response. Without this, Apple Home reads the stale
    // currentLevel before the HA state update arrives and reverts the UI.
    this.state.currentLevel = level;
    const now = Date.now();
    sweepOptimisticLevel(now);
    optimisticLevelState.set(entityId, {
      expectedLevel: level,
      timestamp: now,
    });
    this.turnOnWithLevel(withOnOff, level, action);
    homeAssistant.callAction(action);
  }

  // Only light.turn_on takes a transition, a cover shown as a light does not
  private applyTransition(
    action: HomeAssistantAction,
    transitionTime: Duration | null,
  ) {
    if (
      transitionTime != null &&
      transitionTime > 0 &&
      action.action === "light.turn_on"
    ) {
      action.data = {
        ...action.data,
        transition: Seconds.fractionalOf(transitionTime),
      };
    }
  }

  // Only light.turn_on is sure to turn the entity on in HA
  private levelTurnsOn(
    withOnOff: boolean,
    level: number,
    action: HomeAssistantAction,
  ): boolean {
    return (
      withOnOff && action.action === "light.turn_on" && level > this.minLevel
    );
  }

  // The level turns the light on and Matter still shows it off
  private levelSetsOnOff(
    withOnOff: boolean,
    level: number,
    action: HomeAssistantAction,
  ): boolean {
    return (
      this.levelTurnsOn(withOnOff, level, action) &&
      this.agent.has(OnOffServer) &&
      !this.agent.get(OnOffServer).state.onOff
    );
  }

  // A color set while the light was off waits for the turn-on, and a level that
  // sets OnOff turns the light on just as well as On does. Any other level
  // leaves OnOff false, a newer color would be staged and lost behind this one.
  private applyStagedColor(
    withOnOff: boolean,
    level: number,
    action: HomeAssistantAction,
  ) {
    if (!this.levelTurnsOn(withOnOff, level, action)) {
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
  private turnOnWithLevel(
    withOnOff: boolean,
    level: number,
    action: HomeAssistantAction,
  ) {
    if (!this.levelSetsOnOff(withOnOff, level, action)) {
      return;
    }
    applyPatchState(this.agent.get(OnOffServer).state, { onOff: true });
    setOptimisticOnOff(
      this.agent.get(HomeAssistantEntityBehavior).entityId,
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
