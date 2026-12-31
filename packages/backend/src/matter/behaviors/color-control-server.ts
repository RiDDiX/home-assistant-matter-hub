import {
  ColorConverter,
  type HomeAssistantEntityInformation,
} from "@home-assistant-matter-hub/common";
import {
  addValueWithOverflow,
  cropValueRange,
  type Duration,
  Instant,
  Logger,
  MaybePromise,
  Millis,
  Seconds,
  type Timer,
} from "@matter/general";
import { type Agent, type Endpoint, Node } from "@matter/main";
import { OnOffServer } from "@matter/main/behaviors";
import { ColorControlServer as Base } from "@matter/main/behaviors/color-control";
import { ColorControl } from "@matter/main/clusters";
import type { ColorInstance } from "color";
import {
  type HomeAssistantAction,
  HomeAssistantActions,
} from "../../services/home-assistant/home-assistant-actions.js";
import { applyPatchState } from "../../utils/apply-patch-state.js";
import { HomeAssistantEntityBehavior } from "./home-assistant-entity-behavior.js";
import type { ValueGetter, ValueSetter } from "./utils/cluster-config.js";

const logger = Logger.get("ColorControlServer");

// Track optimistic color writes to prevent stale HA state from overwriting them.
// Instead of a blanket cooldown, track expected values and only skip stale updates.
interface OptimisticColorState {
  colorTemperatureMireds?: number;
  currentHue?: number;
  currentSaturation?: number;
  timestamp: number;
}
const optimisticColorState = new Map<string, OptimisticColorState>();
const OPTIMISTIC_TIMEOUT_MS = 3000;
const OPTIMISTIC_TOLERANCE = 5;

// Pre-staged color data for Adaptive Lighting. When a controller adjusts
// color while the light is off (executeIfOff), the action is stored here
// instead of calling HA (which would turn the light on). The OnOff handler
// merges this into the turn-on action so the light comes on at the correct color.
const pendingColorStaging = new Map<string, object>();

// The same light can sit on several bridges. The endpoint that wrote the
// entries last cleans them up, closing another one leaves them alone.
const lastColorWriter = new Map<string, Endpoint>();

export function consumePendingColorStaging(
  entityId: string,
): object | undefined {
  const data = pendingColorStaging.get(entityId);
  pendingColorStaging.delete(entityId);
  return data;
}

// For a level command that turns the light on. The color stays staged until HA
// reports the light on, so an On right behind it still lands in the same call.
export function peekPendingColorStaging(
  entityId: string,
): { transition?: number } | undefined {
  return pendingColorStaging.get(entityId);
}

// HA has no continuous color move, so a move sends the color it reaches one
// step later, over and over.
const MOVE_STEP = Seconds(1);
// A lost Stop must not cycle the hue forever, all other moves end at a limit
const HUE_MOVE_LIMIT_MS = 5 * 60_000;
// A third of the circle per step, a light may take the shorter way round
const MAX_HUE_RATE = 84;

type MovingAttribute =
  | "currentHue"
  | "currentSaturation"
  | "currentX"
  | "currentY"
  | "colorTemperatureMireds";

interface MoveAxis {
  attribute: MovingAttribute;
  start: number;
  // per second
  rate: number;
  // infinite for a hue that goes round
  limit: number;
}

interface ColorMove {
  owner: Endpoint;
  // Tells whether the bridge was stopped since
  nodeOnlineAt?: Date;
  axes: MoveAxis[];
  startedAt: number;
  // HA has shown the light on, an off before that is older than the On
  shownOn: boolean;
  durationMs: number;
  sentColor?: string;
}
// One per light, any other color or an Off on any bridge takes it out. The
// timer of its owner notices that with the next step.
const runningMoves = new Map<string, ColorMove>();

// Called once an Off went out. A step on its way would turn the light on again.
export function endColorMove(agent: Agent) {
  const { entityId } = agent.get(HomeAssistantEntityBehavior);
  runningMoves.delete(entityId);
  agent.env.get(HomeAssistantActions).dropStep?.(entityId);
}

function positionAt(axes: MoveAxis[], ms: number): number[] {
  return axes.map(({ start, rate, limit }) => {
    const value = start + (rate * ms) / 1000;
    if (!Number.isFinite(limit)) {
      // 0 and 254 are the same red
      return Math.round(((value % 254) + 254) % 254);
    }
    return Math.round(
      rate > 0 ? Math.min(value, limit) : Math.max(value, limit),
    );
  });
}

// HA gets hue, saturation and xy coarser than Matter counts them
function shownColor(axes: MoveAxis[], [a, b]: number[]): string {
  switch (axes[0].attribute) {
    case "currentHue":
      return JSON.stringify(ColorConverter.fromMatterHS(a, b));
    case "currentX":
      return JSON.stringify(ColorConverter.fromXY(a / 65536, b / 65536));
    default:
      return `${a}`;
  }
}

// A move is for a light that is on, matter.js drops the command otherwise
const onlyWhileOn = {
  optionsMask: { executeIfOff: true },
  optionsOverride: { executeIfOff: false },
};

export type ColorControlMode =
  | ColorControl.ColorMode.CurrentHueAndCurrentSaturation
  | ColorControl.ColorMode.CurrentXAndCurrentY
  | ColorControl.ColorMode.ColorTemperatureMireds;

export interface ColorControlConfig {
  getCurrentMode: ValueGetter<ColorControlMode | undefined>;
  getCurrentKelvin: ValueGetter<number | undefined>;
  getMinColorTempKelvin: ValueGetter<number | undefined>;
  getMaxColorTempKelvin: ValueGetter<number | undefined>;
  getColor: ValueGetter<ColorInstance | undefined>;

  setTemperature: ValueSetter<number>;
  setColor: ValueSetter<ColorInstance>;
}

const FeaturedBase = Base.with("ColorTemperature", "HueSaturation", "Xy");

export class ColorControlServerBase extends FeaturedBase {
  declare state: ColorControlServerBase.State;
  declare internal: ColorControlServerBase.Internal;
  // This command ended a running move
  private endedMove = false;

  override async [Symbol.asyncDispose]() {
    const entityId = this.agent.get(HomeAssistantEntityBehavior).entityId;
    if (lastColorWriter.get(entityId) === this.endpoint) {
      optimisticColorState.delete(entityId);
      pendingColorStaging.delete(entityId);
      lastColorWriter.delete(entityId);
    }
    if (this.runningMove) {
      runningMoves.delete(entityId);
    }
    await super[Symbol.asyncDispose]();
  }

  override async initialize() {
    // CRITICAL: Set default values BEFORE super.initialize() to prevent validation errors.
    // Matter.js validates ColorTemperature attributes during initialization.
    // If the light is OFF, all color values from HA are null, causing validation to fail
    // with "Behaviors have errors".
    if (this.features.colorTemperature) {
      // Default color temp range: 2000K - 6500K (147-500 mireds)
      const defaultMinMireds = 147; // ~6800K
      const defaultMaxMireds = 500; // ~2000K
      const defaultMireds = 250; // ~4000K (neutral white)

      // The physical range is not persisted, the current and start-up
      // values are. A light that ran above 6800K (135 mireds, #477) came
      // back after a restart with a persisted value below the default
      // minimum, and coupleColorTempToLevelMinMireds must sit between the
      // minimum and the current value. Widen the range to cover whatever
      // was persisted, update() narrows it to the HA range right after.
      const persisted = [
        this.state.colorTemperatureMireds,
        this.state.startUpColorTemperatureMireds,
      ].filter((v): v is number => v != null && v > 0);
      const minMireds = Math.min(
        this.state.colorTempPhysicalMinMireds || defaultMinMireds,
        ...persisted,
      );
      const maxMireds = Math.max(
        this.state.colorTempPhysicalMaxMireds || defaultMaxMireds,
        ...persisted,
      );
      const clampedDefault = Math.max(
        Math.min(defaultMireds, maxMireds),
        minMireds,
      );
      this.state.colorTempPhysicalMinMireds = minMireds;
      this.state.colorTempPhysicalMaxMireds = maxMireds;
      if (this.state.colorTemperatureMireds == null) {
        this.state.colorTemperatureMireds = clampedDefault;
      }
      this.state.coupleColorTempToLevelMinMireds = minMireds;
      if (this.state.startUpColorTemperatureMireds == null) {
        this.state.startUpColorTemperatureMireds = clampedDefault;
      }

      logger.debug(
        `initialize: set ColorTemperature defaults - min=${this.state.colorTempPhysicalMinMireds}, max=${this.state.colorTempPhysicalMaxMireds}, current=${this.state.colorTemperatureMireds}`,
      );
    }

    // Drop stale hue/sat that an older matter.js persisted, else conformance
    // rejects them on a color-temp-only light and the endpoint fails (#370).
    if (!this.features.hueSaturation) {
      const hsState = this.state as {
        currentHue?: number;
        currentSaturation?: number;
      };
      if (hsState.currentHue != null) {
        hsState.currentHue = undefined;
      }
      if (hsState.currentSaturation != null) {
        hsState.currentSaturation = undefined;
      }
    }

    if (this.features.hueSaturation) {
      // Default hue/saturation to 0 (red, no saturation = white)
      if (this.state.currentHue == null) {
        this.state.currentHue = 0;
      }
      if (this.state.currentSaturation == null) {
        this.state.currentSaturation = 0;
      }
    }

    await super.initialize();
    const homeAssistant = await this.agent.load(HomeAssistantEntityBehavior);
    this.update(homeAssistant.entity);
    this.reactTo(homeAssistant.onChange, this.update, { lock: true });
    this.reactTo(homeAssistant.events.actionFailed, this.dropOptimistic);
    if (this.agent.has(OnOffServer)) {
      this.reactTo(
        this.agent.get(OnOffServer).events.onOff$Changed,
        this.endMoveWhenOff,
      );
    }
  }

  private dropOptimistic() {
    this.endMove();
    optimisticColorState.delete(
      this.agent.get(HomeAssistantEntityBehavior).entityId,
    );
  }

  private update(entity: HomeAssistantEntityInformation) {
    if (!entity.state || !entity.state.attributes) {
      return;
    }
    // Switched on outside Matter: a color staged while off is stale now (#510)
    if (entity.state.state === "on" && !this.isLightOff()) {
      pendingColorStaging.delete(entity.entity_id);
    }
    const config = this.state.config;
    const currentKelvin = config.getCurrentKelvin(entity.state, this.agent);
    let minKelvin =
      config.getMinColorTempKelvin(entity.state, this.agent) ?? 1500;
    let maxKelvin =
      config.getMaxColorTempKelvin(entity.state, this.agent) ?? 8000;
    minKelvin = Math.min(
      minKelvin,
      maxKelvin,
      currentKelvin ?? Number.POSITIVE_INFINITY,
    );
    maxKelvin = Math.max(
      minKelvin,
      maxKelvin,
      currentKelvin ?? Number.NEGATIVE_INFINITY,
    );

    const color = config.getColor(entity.state, this.agent);
    const [hue, saturation] = color ? ColorConverter.toMatterHS(color) : [0, 0];
    const [xyX, xyY] = color
      ? ColorConverter.toMatterXY(color)
      : [this.state.currentX, this.state.currentY];

    const minMireds = Math.floor(
      ColorConverter.temperatureKelvinToMireds(maxKelvin),
    );
    const maxMireds = Math.ceil(
      ColorConverter.temperatureKelvinToMireds(minKelvin),
    );
    // Clamp startUpMireds to valid range
    let startUpMireds = ColorConverter.temperatureKelvinToMireds(
      currentKelvin ?? maxKelvin,
    );
    startUpMireds = Math.max(Math.min(startUpMireds, maxMireds), minMireds);

    let currentMireds: number | undefined;
    if (currentKelvin != null) {
      currentMireds = ColorConverter.temperatureKelvinToMireds(currentKelvin);
      currentMireds = Math.max(Math.min(currentMireds, maxMireds), minMireds);
    }

    const newColorMode = this.getColorModeFromFeatures(
      config.getCurrentMode(entity.state, this.agent),
    );

    // Most lights report no color while off. That must not replace a staged
    // color, only a new endpoint needs a first colorMode. A temperature light
    // has one valid mode and always gets it.
    const withoutColor =
      this.features.hueSaturation &&
      entity.state.state !== "on" &&
      color == null &&
      currentKelvin == null &&
      this.state.colorMode != null;

    // Protect optimistic color values from stale HA state updates.
    // Accept updates that confirm expected values; skip stale ones.
    // The entry may come from the same light on another bridge, a new endpoint
    // without a colorMode has to take HA's values or it fails to start.
    // A move writes the color itself, HA only follows.
    const move = this.runningMove;
    if (move != null) {
      if (entity.state.state !== "off") {
        move.shownOn = true;
      } else if (move.shownOn) {
        // OnOff ignores an off at the wall for 3 s after an On
        endColorMove(this.agent);
      }
    }
    const moving = this.runningMove != null;
    const optimistic =
      this.state.colorMode != null && !moving
        ? optimisticColorState.get(entity.entity_id)
        : undefined;
    let skipColorTemp = moving;
    let skipHueSat = withoutColor || moving;
    if (optimistic != null) {
      if (Date.now() - optimistic.timestamp > OPTIMISTIC_TIMEOUT_MS) {
        optimisticColorState.delete(entity.entity_id);
      } else {
        if (
          optimistic.colorTemperatureMireds != null &&
          currentMireds != null
        ) {
          if (
            Math.abs(currentMireds - optimistic.colorTemperatureMireds) <=
            OPTIMISTIC_TOLERANCE
          ) {
            optimisticColorState.delete(entity.entity_id);
          } else {
            skipColorTemp = true;
          }
        }
        if (
          !withoutColor &&
          optimistic.currentHue != null &&
          optimistic.currentSaturation != null
        ) {
          if (
            Math.abs(hue - optimistic.currentHue) <= OPTIMISTIC_TOLERANCE &&
            Math.abs(saturation - optimistic.currentSaturation) <=
              OPTIMISTIC_TOLERANCE
          ) {
            optimisticColorState.delete(entity.entity_id);
          } else {
            skipHueSat = true;
          }
        }
      }
    }

    // CRITICAL: For ColorTemperature, we must set boundaries FIRST, then values.
    // Matter.js validates that colorTemperatureMireds and startUpColorTemperatureMireds
    // are within [colorTempPhysicalMinMireds, colorTempPhysicalMaxMireds].
    // If we set values before boundaries, validation fails with "Behaviors have errors".
    if (this.features.colorTemperature) {
      // Step 0: Clamp existing colorTemperatureMireds to the new range BEFORE
      // updating boundaries. Without this, Matter.js validation fails when the
      // boundaries are tightened and the current value is outside the new range.
      // This happens e.g. when the default (250 mireds) is below the device's
      // actual minimum (e.g. 275 mireds for narrow-range CT lights like #92).
      const existingMireds = this.state.colorTemperatureMireds;
      if (existingMireds != null) {
        const clampedExisting = Math.max(
          Math.min(existingMireds, maxMireds),
          minMireds,
        );
        if (clampedExisting !== existingMireds) {
          applyPatchState(this.state, {
            colorTemperatureMireds: clampedExisting,
          });
        }
      }

      // Step 1: Set the physical boundaries
      applyPatchState(this.state, {
        colorTempPhysicalMinMireds: minMireds,
        colorTempPhysicalMaxMireds: maxMireds,
      });

      // Step 2: Now set the values that depend on those boundaries.
      // When the light is OFF (currentMireds is null), clamp colorTemperatureMireds
      // to the valid range to prevent it staying at an out-of-range default.
      const effectiveMireds =
        currentMireds ??
        Math.max(
          Math.min(this.state.colorTemperatureMireds ?? minMireds, maxMireds),
          minMireds,
        );
      applyPatchState(this.state, {
        coupleColorTempToLevelMinMireds: minMireds,
        startUpColorTemperatureMireds: startUpMireds,
        ...(skipColorTemp ? {} : { colorTemperatureMireds: effectiveMireds }),
      });
    }

    // Only publish colorMode alongside the cluster values that actually
    // changed this cycle. When hue/sat is skipped but CT isn't (or vice
    // versa), writing colorMode without its companion values produced a
    // mismatched snapshot that controllers read back inconsistently.
    const writingHueSat = this.features.hueSaturation && !skipHueSat;
    const writingXy = this.features.xy && !skipHueSat && color != null;
    const writingColorTemp =
      !withoutColor &&
      !skipColorTemp &&
      newColorMode === ColorControl.ColorMode.ColorTemperatureMireds;
    const shouldPublishColorMode =
      ((writingHueSat || writingXy) &&
        newColorMode !== ColorControl.ColorMode.ColorTemperatureMireds) ||
      writingColorTemp;
    applyPatchState(this.state, {
      ...(shouldPublishColorMode
        ? {
            colorMode: newColorMode,
            enhancedColorMode:
              newColorMode as unknown as ColorControl.EnhancedColorMode,
          }
        : {}),
      ...(writingHueSat
        ? {
            currentHue: hue,
            currentSaturation: saturation,
          }
        : {}),
      ...(writingXy
        ? {
            currentX: xyX,
            currentY: xyY,
          }
        : {}),
    });
  }

  override stepColorTemperatureLogic(
    stepMode: ColorControl.StepMode,
    stepSize: number,
    transitionTime: Duration,
  ) {
    const homeAssistant = this.agent.get(HomeAssistantEntityBehavior);
    const current = homeAssistant.entity.state;
    const currentKelvin = this.state.config.getCurrentKelvin(
      current,
      this.agent,
    );

    // Get range from the entity because the method parameters default to 0
    const minimumKelvin = this.state.config.getMinColorTempKelvin(
      current,
      this.agent,
    );
    const maximumKelvin = this.state.config.getMaxColorTempKelvin(
      current,
      this.agent,
    );
    if (minimumKelvin == null || maximumKelvin == null) {
      return;
    }

    // Step from the optimistic Matter mireds so rapid steps accumulate. Only
    // trust it while a fresh optimistic write is still pending; once that
    // expires (or never existed) the HA read wins, so a command HA never
    // confirmed can't seed later steps. Most lights report no kelvin while off,
    // and a staged temperature is newer than HA's.
    const optimistic = optimisticColorState.get(homeAssistant.entityId);
    const optimisticFresh =
      optimistic?.colorTemperatureMireds != null &&
      Date.now() - optimistic.timestamp <= OPTIMISTIC_TIMEOUT_MS;
    const currentMireds =
      currentKelvin == null || optimisticFresh || this.hasStagedColor()
        ? this.state.colorTemperatureMireds
        : ColorConverter.temperatureKelvinToMireds(currentKelvin);

    const direction = stepMode === ColorControl.StepMode.Up ? 1 : -1;

    // Clamp into the device mireds range before converting, so a large
    // overshoot lands on the boundary instead of dropping to a null kelvin.
    const minMireds = ColorConverter.temperatureKelvinToMireds(maximumKelvin);
    const maxMireds = ColorConverter.temperatureKelvinToMireds(minimumKelvin);
    const steppedMireds = Math.max(
      minMireds,
      Math.min(maxMireds, currentMireds + stepSize * direction),
    );

    // No-op only when the step lands exactly on its own base (e.g. already at a
    // boundary). Compare in the mireds base the step used, not the stale HA
    // read, else a reversing step back to the HA value gets dropped. Without a
    // temperature in HA, the base is only converted and never got there.
    if (steppedMireds === currentMireds && currentKelvin != null) {
      return;
    }

    const steppedKelvin =
      ColorConverter.temperatureMiredsToKelvin(steppedMireds);

    if (steppedKelvin == null) {
      return;
    }

    const targetKelvin = Math.max(
      minimumKelvin,
      Math.min(maximumKelvin, steppedKelvin),
    );

    const targetMireds = ColorConverter.temperatureKelvinToMireds(targetKelvin);
    const action = this.state.config.setTemperature(targetKelvin, this.agent);
    this.applyTransition(action, transitionTime);
    applyPatchState(this.state, {
      colorTemperatureMireds: targetMireds,
      colorMode: ColorControl.ColorMode.ColorTemperatureMireds,
      enhancedColorMode: ColorControl.EnhancedColorMode.ColorTemperatureMireds,
    });
    optimisticColorState.set(homeAssistant.entityId, {
      colorTemperatureMireds: targetMireds,
      timestamp: Date.now(),
    });

    this.sendOrStage(action);
  }

  override moveToColorTemperatureLogic(
    targetMireds: number,
    transitionTime: Duration,
  ) {
    const homeAssistant = this.agent.get(HomeAssistantEntityBehavior);
    const current = homeAssistant.entity.state;
    const currentKelvin = this.state.config.getCurrentKelvin(
      current,
      this.agent,
    );
    const targetKelvin = ColorConverter.temperatureMiredsToKelvin(targetMireds);
    if (targetKelvin == null) {
      // Matter allows colorTemperatureMireds = 0 in some contexts, but HA's
      // light.turn_on expects a finite kelvin/mireds value. Drop the command
      // rather than pass Infinity through.
      return;
    }

    if (currentKelvin === targetKelvin && !this.hasPendingColor()) {
      return;
    }

    const action = this.state.config.setTemperature(targetKelvin, this.agent);
    this.applyTransition(action, transitionTime);
    applyPatchState(this.state, {
      colorTemperatureMireds: targetMireds,
      colorMode: ColorControl.ColorMode.ColorTemperatureMireds,
      enhancedColorMode: ColorControl.EnhancedColorMode.ColorTemperatureMireds,
    });
    optimisticColorState.set(homeAssistant.entityId, {
      colorTemperatureMireds: targetMireds,
      timestamp: Date.now(),
    });

    this.sendOrStage(action);
  }

  override moveToHueLogic(
    targetHue: number,
    _direction: ColorControl.Direction,
    transitionTime: Duration,
  ) {
    this.moveToHueAndSaturationLogic(
      targetHue,
      this.state.currentSaturation,
      transitionTime,
    );
  }

  override moveToSaturationLogic(
    targetSaturation: number,
    transitionTime: Duration,
  ) {
    this.moveToHueAndSaturationLogic(
      this.state.currentHue,
      targetSaturation,
      transitionTime,
    );
  }

  override moveToHueAndSaturationLogic(
    targetHue: number,
    targetSaturation: number,
    transitionTime: Duration,
  ) {
    const homeAssistant = this.agent.get(HomeAssistantEntityBehavior);
    const haColor = this.state.config.getColor(
      homeAssistant.entity.state,
      this.agent,
    );
    const [currentHue, currentSaturation] = haColor
      ? ColorConverter.toMatterHS(haColor)
      : [];
    if (
      currentHue === targetHue &&
      currentSaturation === targetSaturation &&
      !this.hasPendingColor()
    ) {
      return;
    }
    const color = ColorConverter.fromMatterHS(targetHue, targetSaturation);
    const action = this.state.config.setColor(color, this.agent);
    this.applyTransition(action, transitionTime);
    applyPatchState(this.state, {
      currentHue: targetHue,
      currentSaturation: targetSaturation,
      colorMode: ColorControl.ColorMode.CurrentHueAndCurrentSaturation,
      enhancedColorMode:
        ColorControl.EnhancedColorMode.CurrentHueAndCurrentSaturation,
    });
    optimisticColorState.set(homeAssistant.entityId, {
      currentHue: targetHue,
      currentSaturation: targetSaturation,
      timestamp: Date.now(),
    });

    this.sendOrStage(action);
  }

  override moveToColorLogic(
    targetX: number,
    targetY: number,
    transitionTime: Duration,
  ) {
    const homeAssistant = this.agent.get(HomeAssistantEntityBehavior);
    // Compare with HA, it may never have got the color in currentX and currentY
    const haColor = this.state.config.getColor(
      homeAssistant.entity.state,
      this.agent,
    );
    const [currentX, currentY] = haColor
      ? ColorConverter.toMatterXY(haColor)
      : [];
    if (
      currentX === targetX &&
      currentY === targetY &&
      !this.hasPendingColor()
    ) {
      // matter.js has just derived both from hue and saturation
      applyPatchState(this.state, { currentX, currentY });
      return;
    }
    const color = ColorConverter.fromXY(targetX / 65536, targetY / 65536);
    const action = this.state.config.setColor(color, this.agent);
    this.applyTransition(action, transitionTime);
    applyPatchState(this.state, {
      currentX: targetX,
      currentY: targetY,
      colorMode: ColorControl.ColorMode.CurrentXAndCurrentY,
      enhancedColorMode: ColorControl.EnhancedColorMode.CurrentXAndCurrentY,
    });
    // HA gets hs_color and update() skips xy together with hue/sat, so the
    // hue/sat guard keeps a stale HA state from reverting currentX/Y
    const [currentHue, currentSaturation] = ColorConverter.toMatterHS(color);
    optimisticColorState.set(homeAssistant.entityId, {
      currentHue,
      currentSaturation,
      timestamp: Date.now(),
    });

    this.sendOrStage(action);
  }

  override stepHueLogic(
    stepMode: ColorControl.StepMode,
    stepSize: number,
    transitionTime: Duration,
  ) {
    const step = stepMode === ColorControl.StepMode.Up ? stepSize : -stepSize;
    this.moveToHueAndSaturationLogic(
      addValueWithOverflow(this.state.currentHue, step, 0, 254),
      this.state.currentSaturation,
      transitionTime,
    );
  }

  override stepSaturationLogic(
    stepMode: ColorControl.StepMode,
    stepSize: number,
    transitionTime: Duration,
  ) {
    const step = stepMode === ColorControl.StepMode.Up ? stepSize : -stepSize;
    this.moveToSaturationLogic(
      cropValueRange(this.state.currentSaturation + step, 0, 254),
      transitionTime,
    );
  }

  override stepColorLogic(
    stepX: number,
    stepY: number,
    transitionTime: Duration,
  ) {
    this.moveToColorLogic(
      cropValueRange(this.state.currentX + stepX, 0, 65279),
      cropValueRange(this.state.currentY + stepY, 0, 65279),
      transitionTime,
    );
  }

  override moveHue(request: ColorControl.MoveHueRequest) {
    return super.moveHue({ ...request, ...onlyWhileOn });
  }

  override moveSaturation(request: ColorControl.MoveSaturationRequest) {
    return super.moveSaturation({ ...request, ...onlyWhileOn });
  }

  override moveColor(request: ColorControl.MoveColorRequest) {
    return super.moveColor({ ...request, ...onlyWhileOn });
  }

  override moveColorTemperature(
    request: ColorControl.MoveColorTemperatureRequest,
  ) {
    return super.moveColorTemperature({ ...request, ...onlyWhileOn });
  }

  override moveHueLogic(moveMode: ColorControl.MoveMode, rate: number) {
    this.startMove(
      this.axis(
        "currentHue",
        signedRate(moveMode, Math.min(rate, MAX_HUE_RATE)),
      ),
      this.axis("currentSaturation", 0),
    );
  }

  override moveSaturationLogic(moveMode: ColorControl.MoveMode, rate: number) {
    this.startMove(
      this.axis("currentHue", 0),
      this.axis("currentSaturation", signedRate(moveMode, rate), 0, 254),
    );
  }

  override moveColorLogic(rateX: number, rateY: number) {
    this.startMove(
      this.axis("currentX", rateX, 0, 65279),
      this.axis("currentY", rateY, 0, 65279),
    );
  }

  override moveColorTemperatureLogic(
    moveMode: ColorControl.MoveMode,
    rate: number,
    minMireds: number,
    maxMireds: number,
  ) {
    this.startMove(
      this.axis(
        "colorTemperatureMireds",
        signedRate(moveMode, rate),
        minMireds,
        maxMireds,
      ),
    );
  }

  override stopHueAndSaturationMovement() {
    return this.stopMove("currentHue");
  }

  override stopColorTemperatureMovement() {
    return this.stopMove("colorTemperatureMireds");
  }

  override stopMoveStepLogic() {
    return this.stopMove();
  }

  // Every color command and scene but a Stop goes through one of these two
  // first, so it starts from where a running move got to.
  override setColorMode(mode: ColorControl.ColorMode): MaybePromise {
    return MaybePromise.then(this.settleMove(), () => super.setColorMode(mode));
  }

  override setEnhancedColorMode(
    mode: ColorControl.EnhancedColorMode,
  ): MaybePromise {
    return MaybePromise.then(this.settleMove(), () =>
      super.setEnhancedColorMode(mode),
    );
  }

  private axis(
    attribute: MovingAttribute,
    rate: number,
    min = Number.NEGATIVE_INFINITY,
    max = Number.POSITIVE_INFINITY,
  ): MoveAxis {
    const start = this.state[attribute];
    // A start beyond the limit stays where it is
    const limit =
      rate === 0
        ? start
        : rate > 0
          ? Math.max(start, max)
          : Math.min(start, min);
    return { attribute, start, rate, limit };
  }

  private startMove(...axes: MoveAxis[]) {
    const durationMs = Math.max(
      ...axes.map(({ start, rate, limit }) =>
        rate === 0 ? 0 : ((limit - start) / rate) * 1000,
      ),
    );
    const start = positionAt(axes, 0);
    const homeAssistant = this.agent.get(HomeAssistantEntityBehavior);
    const { entityId } = homeAssistant;
    if (durationMs === 0) {
      // Without a temperature in HA the start is only converted
      if (
        this.endedMove ||
        runningMoves.has(entityId) ||
        (axes[0].attribute === "colorTemperatureMireds" &&
          this.state.config.getCurrentKelvin(
            homeAssistant.entity.state,
            this.agent,
          ) == null)
      ) {
        this.sendPosition(axes, start, Instant);
      }
      return;
    }
    // A move that cannot be sent must not start
    homeAssistant.assertAvailable();
    // The light may still be on its way to another color
    const sentColor = this.hasPendingColor()
      ? undefined
      : shownColor(axes, start);
    runningMoves.set(entityId, {
      owner: this.endpoint,
      nodeOnlineAt: this.nodeOnlineAt,
      axes,
      startedAt: Date.now(),
      shownOn: homeAssistant.entity.state?.state !== "off",
      durationMs: Number.isFinite(durationMs) ? durationMs : HUE_MOVE_LIMIT_MS,
      sentColor,
    });
    this.stepMove();
    this.internal.moveTimer ??= this.periodicReactorTimer(
      "color-move",
      MOVE_STEP,
      this.stepMove,
      { offline: true, lock: true },
    );
    this.internal.moveTimer.start();
  }

  private stepMove() {
    const move = this.runningMove;
    const homeAssistant = this.agent.get(HomeAssistantEntityBehavior);
    if (
      move == null ||
      move.nodeOnlineAt !== this.nodeOnlineAt ||
      homeAssistant.isBlocked ||
      homeAssistant.hasFailedSince(move.startedAt)
    ) {
      this.endMove();
      // What HA reported during the move was skipped
      this.update(homeAssistant.entity);
      return;
    }
    const { axes, startedAt, durationMs } = move;
    const elapsed = Date.now() - startedAt;
    const end = Math.min(elapsed + MOVE_STEP, durationMs);
    const position = positionAt(axes, end);
    const color = shownColor(axes, position);
    if (color !== move.sentColor) {
      move.sentColor = color;
      this.sendPosition(axes, position, Millis(Math.max(0, end - elapsed)));
    } else if (elapsed >= durationMs) {
      this.endMove();
    }
  }

  private sendPosition(
    axes: MoveAxis[],
    [a, b]: number[],
    transitionTime: Duration,
  ) {
    switch (axes[0].attribute) {
      case "currentHue":
        return this.moveToHueAndSaturationLogic(a, b, transitionTime);
      case "currentX":
        return this.moveToColorLogic(a, b, transitionTime);
      default:
        return this.moveToColorTemperatureLogic(a, transitionTime);
    }
  }

  private get runningMove(): ColorMove | undefined {
    const move = runningMoves.get(
      this.agent.get(HomeAssistantEntityBehavior).entityId,
    );
    return move?.owner === this.endpoint ? move : undefined;
  }

  private get nodeOnlineAt(): Date | undefined {
    // Still set while a stopped node shuts down
    const { shouldBeOnline, onlineAt } = Node.forEndpoint(
      this.endpoint,
    ).lifecycle;
    return shouldBeOnline ? onlineAt : undefined;
  }

  private endMove() {
    this.internal.moveTimer?.stop();
    if (this.runningMove) {
      runningMoves.delete(this.agent.get(HomeAssistantEntityBehavior).entityId);
    }
  }

  private endMoveWhenOff() {
    if (this.runningMove) {
      endColorMove(this.agent);
    }
  }

  // Ends a running move with the attributes at the position it got to
  private settleMove(
    attribute?: MovingAttribute,
  ): MaybePromise<{ axes: MoveAxis[]; position: number[] } | undefined> {
    if (this.runningMove == null) {
      return undefined;
    }
    // A step holds the lock until it is stored, a write would fail then
    return MaybePromise.then(this.context.transaction.lock(this), () => {
      const move = this.runningMove;
      if (move == null || (attribute && move.axes[0].attribute !== attribute)) {
        return undefined;
      }
      this.endMove();
      this.endedMove = true;
      const elapsed = Math.min(Date.now() - move.startedAt, move.durationMs);
      const position = positionAt(move.axes, elapsed);
      applyPatchState(
        this.state,
        Object.fromEntries(
          move.axes.map(({ attribute }, i) => [attribute, position[i]]),
        ),
      );
      return { axes: move.axes, position };
    });
  }

  private stopMove(attribute?: MovingAttribute): MaybePromise {
    return MaybePromise.then(this.settleMove(attribute), (move) => {
      if (move) {
        this.sendPosition(move.axes, move.position, Instant);
      }
    });
  }

  // Then even the color HA shows now has to replace the staged one or the one
  // still on its way
  private hasPendingColor(): boolean {
    const { entityId } = this.agent.get(HomeAssistantEntityBehavior);
    const optimistic = optimisticColorState.get(entityId);
    return (
      this.endedMove ||
      runningMoves.has(entityId) ||
      this.hasStagedColor() ||
      (optimistic != null &&
        Date.now() - optimistic.timestamp <= OPTIMISTIC_TIMEOUT_MS)
    );
  }

  private hasStagedColor(): boolean {
    return pendingColorStaging.has(
      this.agent.get(HomeAssistantEntityBehavior).entityId,
    );
  }

  private sendOrStage(action: HomeAssistantAction) {
    const homeAssistant = this.agent.get(HomeAssistantEntityBehavior);
    const { entityId } = homeAssistant;
    lastColorWriter.set(entityId, this.endpoint);
    // A command settles its own move first, so this is one of the steps
    const step = this.runningMove != null;
    if (!step) {
      runningMoves.delete(entityId);
    }
    if (this.isLightOff()) {
      pendingColorStaging.set(entityId, action.data ?? {});
      return;
    }
    homeAssistant.callAction({ ...action, step });
    // Still staged means HA has not reported the turn-on yet. An On or a level
    // sends the staged color once more then, so it has to be the newest one.
    if (this.hasStagedColor()) {
      pendingColorStaging.set(entityId, action.data ?? {});
    }
  }

  // Matter's OnOff, not HA's state: it flips with the On or Off command while
  // HA lags a few hundred ms. Alexa sends the color right after On (#510).
  private isLightOff(): boolean {
    if (this.agent.has(OnOffServer)) {
      return !this.agent.get(OnOffServer).state.onOff;
    }
    const homeAssistant = this.agent.get(HomeAssistantEntityBehavior);
    return homeAssistant.entity.state.state === "off";
  }

  private applyTransition(action: { data?: object }, transitionTime: Duration) {
    // An explicit 0 ends the last step of a move, the debounce would merge its
    // transition into this call otherwise
    if (transitionTime > 0 || this.endedMove) {
      action.data = {
        ...action.data,
        transition: Seconds.fractionalOf(transitionTime),
      };
    }
  }

  private getColorModeFromFeatures(mode: ColorControlMode | undefined) {
    // This cluster is only used with HueSaturation, ColorTemperature or Both.
    // It is never used without any of them.
    if (this.features.colorTemperature && this.features.hueSaturation) {
      return mode ?? ColorControl.ColorMode.CurrentHueAndCurrentSaturation;
    }
    if (this.features.colorTemperature) {
      return ColorControl.ColorMode.ColorTemperatureMireds;
    }
    if (this.features.hueSaturation) {
      return ColorControl.ColorMode.CurrentHueAndCurrentSaturation;
    }
    throw new Error(
      "ColorControlServer does not support either HueSaturation or ColorTemperature",
    );
  }
}

function signedRate(moveMode: ColorControl.MoveMode, rate: number): number {
  return moveMode === ColorControl.MoveMode.Up ? rate : -rate;
}

export namespace ColorControlServerBase {
  export class Internal extends FeaturedBase.Internal {
    moveTimer?: Timer;
  }
  export class State extends FeaturedBase.State {
    config!: ColorControlConfig;
  }
}

export function ColorControlServer(config: ColorControlConfig) {
  return ColorControlServerBase.set({
    options: { executeIfOff: true },
    // Mandatory for color lights. matter.js only serves it when a default is set.
    remainingTime: 0,
    config,
  });
}
