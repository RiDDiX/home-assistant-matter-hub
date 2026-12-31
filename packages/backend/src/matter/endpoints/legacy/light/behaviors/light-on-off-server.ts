import { OnOffServer } from "@matter/main/behaviors";
import { HomeAssistantActions } from "../../../../../services/home-assistant/home-assistant-actions.js";
import {
  consumePendingColorStaging,
  peekPendingColorStaging,
} from "../../../../behaviors/color-control-server.js";
import { HomeAssistantEntityBehavior } from "../../../../behaviors/home-assistant-entity-behavior.js";
import {
  clearStagedLevel,
  peekStagedLevel,
} from "../../../../behaviors/level-control-server.js";
import {
  defaultOnOffAction,
  LightingOnOffServer,
  turnedOnByLevel,
} from "../../../../behaviors/on-off-server.js";

export const LightOnOffServer = LightingOnOffServer({
  turnOn: (_value, agent) => {
    const homeAssistant = agent.get(HomeAssistantEntityBehavior);
    const entityId = homeAssistant.entityId;
    let staged: { transition?: number } | undefined;
    if (peekPendingColorStaging(entityId) || peekStagedLevel(entityId)) {
      // An On that fails must not use up the color or the level
      homeAssistant.assertAvailable();
      staged = {
        ...consumePendingColorStaging(entityId),
        ...peekStagedLevel(entityId),
      };
      clearStagedLevel(entityId);
    }
    if (entityId.startsWith("light.")) {
      // Google sends the color, then On. The light is on already, a bare
      // turn_on would only cut the color transition short (#542).
      const state = homeAssistant.entity.state;
      if (
        !staged &&
        agent.get(OnOffServer).state.onOff &&
        state.state === "on" &&
        state.attributes.assumed_state !== true &&
        // Some lights only switch on through the bare On (#453)
        !turnedOnByLevel(entityId) &&
        // Optional call: test stubs do not define it.
        agent.env.get(HomeAssistantActions).lightChangedRecently?.(entityId)
      ) {
        return undefined;
      }
      return {
        action: "light.turn_on",
        data: staged,
      };
    }
    // The turn-on below takes no color or level, but reaches every member. It
    // would also cut a transition short (#542), so none goes out here.
    if (staged && entityId.startsWith("group.")) {
      const { transition: _, ...data } = staged;
      homeAssistant.callAction({ action: "light.turn_on", data });
    }
    // Non-light entities overridden to on_off_switch reach the same domain
    // routing as the plug path (#65).
    return defaultOnOffAction(entityId, true);
  },
  turnOff: (_value, agent) =>
    defaultOnOffAction(agent.get(HomeAssistantEntityBehavior).entityId, false),
  isOn: (e) => e.state === "on",
});
