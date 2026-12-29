import {
  type ClimateDeviceAttributes,
  ClimateHvacAction,
  ClimateHvacMode,
  type HomeAssistantEntityState,
} from "@home-assistant-matter-hub/common";
import { Thermostat } from "@matter/main/clusters";
import { beforeEach, describe, expect, it } from "vitest";
import {
  applyClimateFreezeForKeepModeOnIdle,
  climateFreezeState,
} from "./climate-thermostat-server.js";

const entityId = "climate.test";
let event = 0;

// Every state() is a new HA event, those always differ in the attributes.
function state(
  hvacState: ClimateHvacMode,
  action: ClimateHvacAction,
): HomeAssistantEntityState {
  event++;
  return {
    entity_id: entityId,
    state: hvacState,
    context: { id: "ctx" },
    last_changed: "x",
    last_updated: `t${event}`,
    attributes: {
      current_temperature: event,
      hvac_action: action,
      hvac_modes: [ClimateHvacMode.cool, ClimateHvacMode.off],
    } as ClimateDeviceAttributes,
  };
}

describe("applyClimateFreezeForKeepModeOnIdle (#340)", () => {
  beforeEach(() => {
    climateFreezeState.delete(entityId);
  });

  it("keeps Cool across cool > transient off+off > off+idle", () => {
    expect(
      applyClimateFreezeForKeepModeOnIdle(
        Thermostat.SystemMode.Cool,
        state(ClimateHvacMode.cool, ClimateHvacAction.cooling),
        entityId,
        true,
      ),
    ).toBe(Thermostat.SystemMode.Cool);
    expect(
      applyClimateFreezeForKeepModeOnIdle(
        Thermostat.SystemMode.Off,
        state(ClimateHvacMode.off, ClimateHvacAction.off),
        entityId,
        true,
      ),
    ).toBe(Thermostat.SystemMode.Cool);
    expect(
      applyClimateFreezeForKeepModeOnIdle(
        Thermostat.SystemMode.Off,
        state(ClimateHvacMode.off, ClimateHvacAction.idle),
        entityId,
        true,
      ),
    ).toBe(Thermostat.SystemMode.Cool);
  });

  it("returns Off for off+off > off+idle when no mode was ever armed", () => {
    expect(
      applyClimateFreezeForKeepModeOnIdle(
        Thermostat.SystemMode.Off,
        state(ClimateHvacMode.off, ClimateHvacAction.off),
        entityId,
        true,
      ),
    ).toBe(Thermostat.SystemMode.Off);
    expect(
      applyClimateFreezeForKeepModeOnIdle(
        Thermostat.SystemMode.Off,
        state(ClimateHvacMode.off, ClimateHvacAction.idle),
        entityId,
        true,
      ),
    ).toBe(Thermostat.SystemMode.Off);
  });

  it("clears the freeze on the second consecutive off", () => {
    applyClimateFreezeForKeepModeOnIdle(
      Thermostat.SystemMode.Cool,
      state(ClimateHvacMode.cool, ClimateHvacAction.cooling),
      entityId,
      true,
    );
    applyClimateFreezeForKeepModeOnIdle(
      Thermostat.SystemMode.Off,
      state(ClimateHvacMode.off, ClimateHvacAction.off),
      entityId,
      true,
    );
    expect(
      applyClimateFreezeForKeepModeOnIdle(
        Thermostat.SystemMode.Off,
        state(ClimateHvacMode.off, ClimateHvacAction.off),
        entityId,
        true,
      ),
    ).toBe(Thermostat.SystemMode.Off);
  });

  it("does not return frozen mode when option is disabled", () => {
    applyClimateFreezeForKeepModeOnIdle(
      Thermostat.SystemMode.Cool,
      state(ClimateHvacMode.cool, ClimateHvacAction.cooling),
      entityId,
      false,
    );
    expect(
      applyClimateFreezeForKeepModeOnIdle(
        Thermostat.SystemMode.Off,
        state(ClimateHvacMode.off, ClimateHvacAction.idle),
        entityId,
        false,
      ),
    ).toBe(Thermostat.SystemMode.Off);
  });

  it("resets the confirm gate when an idle arrives between two offs", () => {
    applyClimateFreezeForKeepModeOnIdle(
      Thermostat.SystemMode.Cool,
      state(ClimateHvacMode.cool, ClimateHvacAction.cooling),
      entityId,
      true,
    );
    applyClimateFreezeForKeepModeOnIdle(
      Thermostat.SystemMode.Off,
      state(ClimateHvacMode.off, ClimateHvacAction.off),
      entityId,
      true,
    );
    applyClimateFreezeForKeepModeOnIdle(
      Thermostat.SystemMode.Off,
      state(ClimateHvacMode.off, ClimateHvacAction.idle),
      entityId,
      true,
    );
    expect(
      applyClimateFreezeForKeepModeOnIdle(
        Thermostat.SystemMode.Off,
        state(ClimateHvacMode.off, ClimateHvacAction.off),
        entityId,
        true,
      ),
    ).toBe(Thermostat.SystemMode.Cool);
    expect(
      applyClimateFreezeForKeepModeOnIdle(
        Thermostat.SystemMode.Off,
        state(ClimateHvacMode.off, ClimateHvacAction.off),
        entityId,
        true,
      ),
    ).toBe(Thermostat.SystemMode.Off);
  });

  it("counts one off event once however often update() sees it", () => {
    applyClimateFreezeForKeepModeOnIdle(
      Thermostat.SystemMode.Cool,
      state(ClimateHvacMode.cool, ClimateHvacAction.cooling),
      entityId,
      true,
    );
    const off = state(ClimateHvacMode.off, ClimateHvacAction.off);
    for (let i = 0; i < 3; i++) {
      expect(
        applyClimateFreezeForKeepModeOnIdle(
          Thermostat.SystemMode.Off,
          // a mapped battery that changes bumps last_updated
          { ...off, last_updated: `bump${i}` },
          entityId,
          true,
        ),
      ).toBe(Thermostat.SystemMode.Cool);
    }
    const secondOff = state(ClimateHvacMode.off, ClimateHvacAction.off);
    for (let i = 0; i < 2; i++) {
      expect(
        applyClimateFreezeForKeepModeOnIdle(
          Thermostat.SystemMode.Off,
          secondOff,
          entityId,
          true,
        ),
      ).toBe(Thermostat.SystemMode.Off);
    }
  });

  // The same attributes as before, but something else came in between.
  it.each([
    [Thermostat.SystemMode.Off, ClimateHvacMode.off, ClimateHvacAction.idle],
    [
      Thermostat.SystemMode.Cool,
      ClimateHvacMode.cool,
      ClimateHvacAction.cooling,
    ],
  ])("counts an off that repeats an older one (mode %s between)", (mode, hvac, action) => {
    const freeze = (
      computed: Thermostat.SystemMode,
      entity: HomeAssistantEntityState,
    ) => applyClimateFreezeForKeepModeOnIdle(computed, entity, entityId, true);
    const off = state(ClimateHvacMode.off, ClimateHvacAction.off);
    freeze(
      Thermostat.SystemMode.Cool,
      state(ClimateHvacMode.cool, ClimateHvacAction.cooling),
    );
    freeze(Thermostat.SystemMode.Off, off);
    freeze(mode, state(hvac, action));
    expect(freeze(Thermostat.SystemMode.Off, off)).toBe(
      Thermostat.SystemMode.Cool,
    );
    expect(
      freeze(
        Thermostat.SystemMode.Off,
        state(ClimateHvacMode.off, ClimateHvacAction.off),
      ),
    ).toBe(Thermostat.SystemMode.Off);
  });
});
