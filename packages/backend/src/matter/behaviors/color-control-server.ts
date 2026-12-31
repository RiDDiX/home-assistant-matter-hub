import {
  ColorConverter,
  type HomeAssistantEntityInformation,
} from "@home-assistant-matter-hub/common";
import {
  addValueWithOverflow,
  cropValueRange,
  type Duration,
  Logger,
  Seconds,
} from "@matter/general";
import type { Endpoint } from "@matter/main";
import { OnOffServer } from "@matter/main/behaviors";
import { ColorControlServer as Base } from "@matter/main/behaviors/color-control";
import { ColorControl } from "@matter/main/clusters";
import type { ColorInstance } from "color";
import type { HomeAssistantAction } from "../../services/home-assistant/home-assistant-actions.js";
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

  override async [Symbol.asyncDispose]() {
    const entityId = this.agent.get(HomeAssistantEntityBehavior).entityId;
    if (lastColorWriter.get(entityId) === this.endpoint) {
      optimisticColorState.delete(entityId);
      pendingColorStaging.delete(entityId);
      lastColorWriter.delete(entityId);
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
  }

  private dropOptimistic() {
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
    const optimistic =
      this.state.colorMode != null
        ? optimisticColorState.get(entity.entity_id)
        : undefined;
    let skipColorTemp = false;
    let skipHueSat = withoutColor;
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

  // HA has no continuous color move. matter.js would switch the color mode and
  // jump to a value HA never gets, so the whole command does nothing.
  override moveHue() {
    this.ignoreMove("moveHue");
  }

  override moveSaturation() {
    this.ignoreMove("moveSaturation");
  }

  override moveColor() {
    this.ignoreMove("moveColor");
  }

  override moveColorTemperature() {
    this.ignoreMove("moveColorTemperature");
  }

  private ignoreMove(command: string) {
    const { entityId } = this.agent.get(HomeAssistantEntityBehavior);
    logger.debug(`[${entityId}] Ignoring ${command}, HA has no counterpart`);
  }

  // Then even the color HA shows now has to replace the staged one or the one
  // still on its way
  private hasPendingColor(): boolean {
    const optimistic = optimisticColorState.get(
      this.agent.get(HomeAssistantEntityBehavior).entityId,
    );
    return (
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
    if (this.isLightOff()) {
      pendingColorStaging.set(entityId, action.data ?? {});
      return;
    }
    homeAssistant.callAction(action);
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
    if (transitionTime > 0) {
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

export namespace ColorControlServerBase {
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
