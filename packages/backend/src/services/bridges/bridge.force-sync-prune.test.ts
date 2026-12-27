import { BridgeStatus } from "@home-assistant-matter-hub/common";
import { describe, expect, it, vi } from "vitest";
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

it("repushes unchanged states on manual sync with the timer disabled", async () => {
  const state = { state: "on", attributes: {}, last_updated: "old" };
  const endpoint = {
    ...entityEndpoint("light.lamp"),
    construction: { ready: Promise.resolve() },
    stateOf: () => ({ entity: { entity_id: "light.lamp", state } }),
    setStateOf: vi.fn(),
  };
  const bridge = Object.assign(Object.create(Bridge.prototype), {
    status: { code: BridgeStatus.Running },
    dataProvider: { featureFlags: {} },
    lastSyncedStates: new Map(),
    endpointManager: { root: { parts: [endpoint] } },
    log: { info: vi.fn(), debug: vi.fn() },
  }) as Bridge;
  expect(await bridge.forceSync()).toBe(1);
  expect(await bridge.forceSync(true)).toBe(0);
  expect(await bridge.forceSync()).toBe(1);
  expect(endpoint.setStateOf).toHaveBeenCalledTimes(2);
  expect(
    endpoint.setStateOf.mock.calls[0][1].entity.state.last_updated,
  ).not.toBe("old");
});
