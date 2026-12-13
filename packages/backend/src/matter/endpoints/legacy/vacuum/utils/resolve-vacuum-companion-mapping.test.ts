import type { HomeAssistantEntityState } from "@home-assistant-matter-hub/common";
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
});
