import type {
  HomeAssistantEntityState,
  LightDeviceAttributes,
} from "@home-assistant-matter-hub/common";
import { OnOffServer } from "@matter/main/behaviors";
import { HomeAssistantEntityBehavior } from "../../../../behaviors/home-assistant-entity-behavior.js";
import {
  type LevelControlConfig,
  LevelControlServer,
} from "../../../../behaviors/level-control-server.js";
import { defaultOnOffAction } from "../../../../behaviors/on-off-server.js";

// Entities without a brightness that a level above the lowest may switch on. It
// must not open a valve or run a script.
const switchDomains = ["switch", "input_boolean", "fan"];

const config: LevelControlConfig = {
  getValuePercent: (state: HomeAssistantEntityState<LightDeviceAttributes>) => {
    const brightness = state.attributes.brightness;
    if (brightness != null) {
      return brightness / 255;
    }
    // When brightness is unavailable (light off or not reported), return null
    // so currentLevel retains its last known value. If we return 0 here,
    // currentLevel resets to minLevel (1) which makes Apple Home default to
    // 100% on turn-on because it sees near-zero brightness (#225).
    return null;
  },
  moveToLevelPercent: (brightnessPercent, agent) => {
    const { entityId } = agent.get(HomeAssistantEntityBehavior);
    const [domain] = entityId.split(".");
    // HA hands light.turn_on for a group to the lights in it
    if (domain !== "light" && domain !== "group") {
      return switchDomains.includes(domain) &&
        !agent.get(OnOffServer).state.onOff &&
        Math.round(brightnessPercent * 254) > 1
        ? defaultOnOffAction(entityId, true)
        : undefined;
    }
    return {
      action: "light.turn_on",
      data: {
        brightness: Math.round(brightnessPercent * 255),
      },
    };
  },
};

export const LightLevelControlServer = LevelControlServer(config).with(
  "OnOff",
  "Lighting",
);
