import {
  type BridgeFeatureFlags,
  type HomeAssistantEntityRegistry,
  HomeAssistantMatcherType,
} from "@home-assistant-matter-hub/common";
import { Logger } from "@matter/general";
import { describe, expect, it } from "vitest";
import { resolveNodeLabel } from "../../utils/node-label.js";
import type { HomeAssistantClient } from "../home-assistant/home-assistant-client.js";
import type { HomeAssistantRegistry } from "../home-assistant/home-assistant-registry.js";
import type { EntityIdentityStorage } from "../storage/entity-identity-storage.js";
import type { EntityMappingStorage } from "../storage/entity-mapping-storage.js";
import type { BridgeDataProvider } from "./bridge-data-provider.js";
import { BridgeEndpointManager } from "./bridge-endpoint-manager.js";
import { BridgeRegistry } from "./bridge-registry.js";
import { EntityIsolationService } from "./entity-isolation-service.js";

// #589: every device in the UI traces back to its HA name, device and area.
// #580: the UI names an entity by its entity name, not its friendly_name.

function state(entityId: string, friendlyName?: string) {
  return {
    entity_id: entityId,
    state: "on",
    attributes: friendlyName ? { friendly_name: friendlyName } : {},
  };
}

// shaped like config/entity_registry/list: a missing name is null
const ha = {
  areas: new Map([
    ["kitchen", "Kitchen"],
    ["garage", "Garage"],
    ["bedroom", "Bedroom"],
  ]),
  devices: {
    d1: { id: "d1", name: "Hue Bulb", name_by_user: "Island Lamp" },
    d2: { id: "d2", name: "Bed Lamp", area_id: "kitchen" },
    d3: { id: "d3", name: "Bedside", area_id: "bedroom" },
    d4: { id: "d4", name: "Aqara Hub", name_by_user: "Desk Hub" },
  },
  entities: {
    "light.island": { entity_id: "light.island", device_id: "d1" },
    "light.bed": { entity_id: "light.bed", device_id: "d2" },
    "sensor.bed_temp": {
      entity_id: "sensor.bed_temp",
      device_id: "d2",
      area_id: "garage",
      original_name: "Bed temperature",
    },
    "light.excluded": { entity_id: "light.excluded", device_id: "d3" },
    // entity name from the integration, friendly_name adds the device
    "sensor.desk_temp": {
      entity_id: "sensor.desk_temp",
      device_id: "d4",
      has_entity_name: true,
      name: null,
      original_name: "Temperature",
      aliases: [null, "Desk Thermometer"],
    },
    // the device's main feature, HA names it after the device
    "light.desk": {
      entity_id: "light.desk",
      device_id: "d4",
      has_entity_name: true,
      name: null,
      original_name: null,
    },
    // a user rename beats the integration name
    "switch.desk_plug": {
      entity_id: "switch.desk_plug",
      device_id: "d4",
      has_entity_name: true,
      name: "Monitor Plug",
      original_name: "Plug",
    },
  },
  labels: [],
  states: {
    "light.island": state("light.island", "Island Lamp Light"),
    "light.bed": state("light.bed", "Bed Lamp Light"),
    "sensor.bed_temp": state("sensor.bed_temp"),
    "light.excluded": state("light.excluded", "Bedside Light"),
    "sensor.desk_temp": state("sensor.desk_temp", "Desk Hub Temperature"),
    "light.desk": state("light.desk", "Old Desk Light"),
    "switch.desk_plug": state("switch.desk_plug", "Desk Hub Monitor Plug"),
    // in the states only, the registry does not know it
    "sensor.porch": state("sensor.porch", "Porch Temperature"),
  },
};

function makeRegistry(featureFlags: BridgeFeatureFlags = {}) {
  const include = [
    "light.island",
    "light.bed",
    "sensor.bed_temp",
    "sensor.desk_temp",
    "light.desk",
    "switch.desk_plug",
  ].map((value) => ({ type: HomeAssistantMatcherType.Pattern, value }));
  return new BridgeRegistry(
    ha as unknown as HomeAssistantRegistry,
    {
      id: "bridge-589",
      name: "Test",
      featureFlags,
      filter: { include, exclude: [] },
    } as unknown as BridgeDataProvider,
  );
}

// the Matter label for the same inputs, it must not move with the UI name
function nodeLabel(
  entityId: string,
  featureFlags: BridgeFeatureFlags = {},
  customName?: string,
) {
  const entities = ha.entities as unknown as Record<
    string,
    HomeAssistantEntityRegistry
  >;
  const states = ha.states as Record<
    string,
    { attributes: { friendly_name?: string } }
  >;
  return resolveNodeLabel(
    customName,
    entities[entityId],
    states[entityId]?.attributes.friendly_name,
    entityId,
    featureFlags,
  );
}

describe("BridgeRegistry.entityNames", () => {
  it("takes the area from the device when the entity has none", () => {
    const registry = makeRegistry();
    expect(registry.entityNames("light.bed")).toEqual({
      name: "Bed Lamp Light",
      deviceName: "Bed Lamp",
      areaName: "Kitchen",
    });
    expect(registry.getAreaName("light.bed")).toBe("Kitchen");
  });

  it("lets the entity area override the device area", () => {
    const registry = makeRegistry();
    expect(registry.entityNames("sensor.bed_temp")).toEqual({
      name: "Bed temperature",
      deviceName: "Bed Lamp",
      areaName: "Garage",
    });
    expect(registry.getAreaName("sensor.bed_temp")).toBe("Garage");
  });

  it("prefers the name the user gave the device", () => {
    const registry = makeRegistry();
    expect(registry.entityNames("light.island").deviceName).toBe("Island Lamp");
  });

  it("still names an entity outside the bridge filter", () => {
    const registry = makeRegistry();
    expect(registry.entityIds).not.toContain("light.excluded");
    expect(registry.entityNames("light.excluded")).toEqual({
      name: "Bedside Light",
      deviceName: "Bedside",
      areaName: "Bedroom",
    });
  });

  it("returns nothing for an entity HA does not know", () => {
    expect(makeRegistry().entityNames("light.gone")).toEqual({});
  });
});

describe("BridgeRegistry.entityNames name order (#580)", () => {
  it("shows the entity name by default, the label keeps friendly_name", () => {
    const registry = makeRegistry();
    expect(registry.entityNames("sensor.desk_temp")).toEqual({
      name: "Temperature",
      deviceName: "Desk Hub",
    });
    expect(nodeLabel("sensor.desk_temp")).toBe("Desk Hub Temperature");
  });

  it("takes the user's entity rename first", () => {
    expect(makeRegistry().entityNames("switch.desk_plug").name).toBe(
      "Monitor Plug",
    );
    expect(nodeLabel("switch.desk_plug")).toBe("Desk Hub Monitor Plug");
  });

  it("names a device's main entity after the device", () => {
    expect(makeRegistry().entityNames("light.desk").name).toBe("Desk Hub");
    expect(nodeLabel("light.desk")).toBe("Old Desk Light");
  });

  it("falls back to friendly_name for an entity missing from the registry", () => {
    expect(makeRegistry().entityNames("sensor.porch").name).toBe(
      "Porch Temperature",
    );
    expect(nodeLabel("sensor.porch")).toBe("Porch Temperature");
  });

  it("takes an alias only with its flag", () => {
    const flags = { preferEntityAlias: true };
    expect(makeRegistry(flags).entityNames("sensor.desk_temp").name).toBe(
      "Desk Thermometer",
    );
    expect(nodeLabel("sensor.desk_temp", flags)).toBe("Desk Thermometer");
    expect(makeRegistry().entityNames("sensor.desk_temp").name).toBe(
      "Temperature",
    );
  });

  it("leaves the registry name flag to the Matter label", () => {
    const flags = { preferEntityRegistryName: true };
    expect(makeRegistry(flags).entityNames("light.desk").name).toBe("Desk Hub");
    expect(nodeLabel("light.desk", flags)).toBe("Old Desk Light");
    expect(nodeLabel("sensor.desk_temp", flags)).toBe("Temperature");
  });

  it("lets a custom name win, uncut", () => {
    const custom = "Pendant Over The Kitchen Counter Left";
    const flags = { preferEntityAlias: true };
    expect(
      makeRegistry(flags).entityNames("sensor.desk_temp", custom).name,
    ).toBe(custom);
    expect(nodeLabel("sensor.desk_temp", flags, custom)).toBe(
      `${custom.slice(0, 29)}...`,
    );
  });

  it("names failed entities in the same order, custom name included", () => {
    const manager = new BridgeEndpointManager(
      {} as unknown as HomeAssistantClient,
      makeRegistry(),
      {
        getMapping: (_: string, entityId: string) =>
          entityId === "light.excluded"
            ? { entityId, customName: "Night Lamp" }
            : undefined,
      } as unknown as EntityMappingStorage,
      {} as unknown as EntityIdentityStorage,
      "bridge-589",
      Logger.get("test"),
    );
    try {
      // biome-ignore lint/suspicious/noExplicitAny: seed two create failures
      const seed = manager as any;
      seed.addFailedEntity("light.excluded", "boom");
      seed.addFailedEntity("sensor.desk_temp", "bang");
      expect(manager.failedEntities).toMatchObject([
        {
          entityId: "light.excluded",
          name: "Night Lamp",
          deviceName: "Bedside",
          areaName: "Bedroom",
        },
        {
          entityId: "sensor.desk_temp",
          name: "Temperature",
          deviceName: "Desk Hub",
        },
      ]);
    } finally {
      EntityIsolationService.unregisterIsolationCallback("bridge-589");
    }
  });

  it("lists an entity once when it failed and got isolated, the isolation wins", () => {
    const manager = new BridgeEndpointManager(
      {} as unknown as HomeAssistantClient,
      makeRegistry(),
      { getMapping: () => undefined } as unknown as EntityMappingStorage,
      {} as unknown as EntityIdentityStorage,
      "bridge-589",
      Logger.get("test"),
    );
    // biome-ignore lint/suspicious/noExplicitAny: seed the private records
    const records = (EntityIsolationService as any).isolatedEntities;
    try {
      // biome-ignore lint/suspicious/noExplicitAny: seed create failures
      const seed = manager as any;
      seed.addFailedEntity("light.desk", "create failed");
      seed.addFailedEntity("vacuum.robot", "create failed");
      records.set("bridge-589:light_desk", {
        entityId: "light.desk",
        reason: "isolated",
        failedAt: "",
      });
      // a room switch record keeps its part id, apart from its vacuum
      records.set("bridge-589:vacuum_robot_roomsw_16", {
        entityId: "vacuum_robot_roomsw_16",
        reason: "isolated",
        failedAt: "",
      });
      expect(manager.failedEntities.map((f) => [f.entityId, f.reason])).toEqual(
        [
          ["light.desk", "isolated"],
          ["vacuum.robot", "create failed"],
          ["vacuum_robot_roomsw_16", "isolated"],
        ],
      );
    } finally {
      EntityIsolationService.clearIsolatedEntities("bridge-589");
      EntityIsolationService.unregisterIsolationCallback("bridge-589");
    }
  });
});
