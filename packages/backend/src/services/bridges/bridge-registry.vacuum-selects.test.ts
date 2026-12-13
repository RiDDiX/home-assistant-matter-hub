import { describe, expect, it } from "vitest";
import type { HomeAssistantRegistry } from "../home-assistant/home-assistant-registry.js";
import type { BridgeDataProvider } from "./bridge-data-provider.js";
import { BridgeRegistry } from "./bridge-registry.js";

// The Dreame map select is found by device, a renamed vacuum keeps the
// select under its old name (#568).

function registryWith(entityIds: string[], withState: string[]) {
  const entities = Object.fromEntries(
    entityIds.map((id) => [id, { entity_id: id, device_id: "dev1" }]),
  );
  const states = Object.fromEntries(
    withState.map((id) => [id, { entity_id: id, state: "Ground" }]),
  );
  return new BridgeRegistry(
    {
      areas: new Map(),
      devices: {},
      entities,
      labels: [],
      states,
    } as unknown as HomeAssistantRegistry,
    {
      featureFlags: {},
      filter: { include: [], exclude: [], includeMode: "any" },
    } as unknown as BridgeDataProvider,
  );
}

describe("BridgeRegistry.findVacuumSelectEntities selected map", () => {
  it("finds the map select of a renamed vacuum on the same device", () => {
    const registry = registryWith(
      ["vacuum.downstairs", "select.dreame_l10s_selected_map"],
      ["vacuum.downstairs", "select.dreame_l10s_selected_map"],
    );
    expect(registry.findVacuumSelectEntities("dev1").selectedMapEntity).toBe(
      "select.dreame_l10s_selected_map",
    );
  });

  it("ignores a map select without state", () => {
    const registry = registryWith(
      ["vacuum.downstairs", "select.dreame_l10s_selected_map"],
      ["vacuum.downstairs"],
    );
    expect(
      registry.findVacuumSelectEntities("dev1").selectedMapEntity,
    ).toBeUndefined();
  });
});
