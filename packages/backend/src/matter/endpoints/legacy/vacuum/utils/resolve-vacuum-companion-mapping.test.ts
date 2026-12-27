import type {
  EntityMappingConfig,
  HomeAssistantEntityState,
} from "@home-assistant-matter-hub/common";
import type { Logger } from "@matter/general";
import { describe, expect, it } from "vitest";
import type { BridgeRegistry } from "../../../../../services/bridges/bridge-registry.js";
import { resolveVacuumCompanionMapping } from "./resolve-vacuum-companion-mapping.js";

describe("resolveVacuumCompanionMapping", () => {
  it("puts the map select found on the device into the mapping (#568)", async () => {
    const registry = {
      findVacuumSelectEntities: () => ({
        selectedMapEntity: "select.dreame_l10s_selected_map",
      }),
      resolveCleanAreaRooms: async () => [],
    } as unknown as BridgeRegistry;
    const state = {
      state: "docked",
      attributes: { rooms: { Ground: [{ id: 1, name: "Kitchen" }] } },
    } as unknown as HomeAssistantEntityState;

    const { mapping } = await resolveVacuumCompanionMapping(
      registry,
      "vacuum.downstairs",
      "dev1",
      state,
      undefined,
      { info: () => {} } as unknown as Logger,
      () => {},
    );

    expect(mapping).toEqual({
      entityId: "vacuum.downstairs",
      selectedMapEntity: "select.dreame_l10s_selected_map",
    });
  });

  it("lets custom service areas win over the HA area mapping", async () => {
    const registry = {
      findVacuumSelectEntities: () => ({}),
      resolveCleanAreaRooms: async () => [
        { areaId: 705112156, haAreaId: "kitchen", name: "Kitchen" },
      ],
    } as unknown as BridgeRegistry;
    const state = {
      state: "docked",
      attributes: { supported_features: 16384, rooms: { 1: "Kitchen" } },
    } as unknown as HomeAssistantEntityState;
    const resolve = (mapping?: EntityMappingConfig) =>
      resolveVacuumCompanionMapping(
        registry,
        "vacuum.downstairs",
        "dev1",
        state,
        mapping,
        { info: () => {} } as unknown as Logger,
        () => {},
      );

    const custom: EntityMappingConfig = {
      entityId: "vacuum.downstairs",
      customServiceAreas: [{ name: "Table", service: "script.table" }],
    };
    expect((await resolve(custom)).mapping).toEqual(custom);

    const none = { ...custom, customServiceAreas: [] };
    expect((await resolve(none)).mapping?.cleanAreaRooms).toHaveLength(1);
  });
});
