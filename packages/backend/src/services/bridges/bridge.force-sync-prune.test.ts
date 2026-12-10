import { BridgeStatus } from "@home-assistant-matter-hub/common";
import { describe, expect, it } from "vitest";
import { Bridge } from "./bridge.js";

// forceSync keys on every entity endpoint, so a composed child's entry must
// survive the prune or it is pushed again after every refresh.

function entityEndpoint(entityId: string, parts: unknown[] = []) {
  return {
    entityId,
    parts,
    behaviors: { has: () => true },
    stateOf: () => ({ entity: { entity_id: entityId } }),
  };
}

describe("Bridge.refreshDevices lastSyncedStates prune", () => {
  it("keeps composed children and drops removed entities", async () => {
    const parent = entityEndpoint("sensor.temp", [
      entityEndpoint("sensor.humidity"),
    ]);
    const lastSyncedStates = new Map([
      ["sensor.temp", "a"],
      ["sensor.humidity", "b"],
      ["sensor.gone", "c"],
    ]);
    const bridge = Object.create(Bridge.prototype);
    Object.assign(bridge, {
      status: { code: BridgeStatus.Running },
      lastSyncedStates,
      endpointManager: {
        root: { parts: [parent] },
        refreshDevices: async () => true,
      },
    });

    await (bridge as Bridge).refreshDevices();

    expect([...lastSyncedStates.keys()]).toEqual([
      "sensor.temp",
      "sensor.humidity",
    ]);
  });
});
