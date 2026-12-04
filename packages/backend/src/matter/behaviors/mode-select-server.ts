import type { HomeAssistantEntityInformation } from "@home-assistant-matter-hub/common";
import { Logger } from "@matter/general";
import { ModeSelectServer as Base } from "@matter/main/behaviors";
import { StatusCode, StatusResponseError } from "@matter/main/types";
import type { HomeAssistantAction } from "../../services/home-assistant/home-assistant-actions.js";
import { applyPatchState } from "../../utils/apply-patch-state.js";
import { isSentinelState } from "../../utils/sentinel-state.js";
import { uniqueLabels } from "../../utils/trim-to-length.js";
import { HomeAssistantEntityBehavior } from "./home-assistant-entity-behavior.js";
import { clampCurrentMode } from "./utils/clamp-current-mode.js";

const logger = Logger.get("ModeSelectServer");

// SupportedModes holds at most 255 entries, later options are not exposed
const MAX_MODES = 255;

export function buildSupportedModes(options: string[]) {
  return uniqueLabels(options.slice(0, MAX_MODES), 64).map((label, mode) => ({
    label,
    mode,
    semanticTags: [],
  }));
}

export function findCurrentMode(options: string[], current?: string | null) {
  const index = current
    ? options.findIndex((o) => o.toLowerCase() === current.toLowerCase())
    : -1;
  return index >= 0 && index < MAX_MODES ? index : 0;
}

export interface SelectModeConfig {
  getOptions: (entity: HomeAssistantEntityInformation) => string[];
  getCurrentOption: (
    entity: HomeAssistantEntityInformation,
  ) => string | undefined;
  selectOption: (option: string) => HomeAssistantAction;
}

// biome-ignore lint/correctness/noUnusedVariables: Used by the factory function below
class ModeSelectServerBase extends Base {
  declare state: ModeSelectServerBase.State;

  override async initialize() {
    clampCurrentMode(this.state, this.state.supportedModes[0]?.mode ?? 0);
    await super.initialize();
    const homeAssistant = await this.agent.load(HomeAssistantEntityBehavior);
    this.update(homeAssistant.entity);
    this.reactTo(homeAssistant.onChange, this.update, { lock: true });
  }

  private update(entity: HomeAssistantEntityInformation) {
    if (!entity.state || !entity.state.attributes) {
      return;
    }
    const config = this.state.config;
    const options = config.getOptions(entity);
    const current = config.getCurrentOption(entity);

    if (options.every(isSentinelState)) {
      return;
    }

    const next = {
      supportedModes: buildSupportedModes(options),
      // No matching option or an unavailable state keeps the last mode
      currentMode:
        current == null || isSentinelState(current)
          ? this.state.currentMode
          : findCurrentMode(options, current),
    };
    clampCurrentMode(next, 0);
    applyPatchState(this.state, next);
  }

  override changeToMode(request: { newMode: number }) {
    const homeAssistant = this.agent.get(HomeAssistantEntityBehavior);
    const config = this.state.config;
    const options = config.getOptions(homeAssistant.entity);
    const { newMode } = request;

    // Fail like the matter.js base, a silent return reported success
    if (newMode < 0 || newMode >= Math.min(options.length, MAX_MODES)) {
      throw new StatusResponseError(
        `[${homeAssistant.entityId}] Invalid mode ${newMode}, options: [${options.join(", ")}]`,
        StatusCode.InvalidCommand,
      );
    }

    const option = options[newMode];
    if (isSentinelState(option)) {
      throw new StatusResponseError(
        `[${homeAssistant.entityId}] Mode ${newMode} "${option}" is no real option`,
        StatusCode.InvalidCommand,
      );
    }
    logger.info(
      `[${homeAssistant.entityId}] changeToMode(${newMode}) -> "${option}"`,
    );

    homeAssistant.callAction(config.selectOption(option));
    applyPatchState(this.state, { currentMode: newMode });
  }
}

namespace ModeSelectServerBase {
  export class State extends Base.State {
    config!: SelectModeConfig;
  }
}

export function ModeSelectServer(config: SelectModeConfig) {
  return ModeSelectServerBase.set({ config });
}
