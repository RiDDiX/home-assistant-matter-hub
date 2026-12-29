import { VacuumDeviceFeature } from "@home-assistant-matter-hub/common";
import { describe, expect, it, vi } from "vitest";
import type { HomeAssistantClient } from "../home-assistant/home-assistant-client.js";
import type { HomeAssistantRegistry } from "../home-assistant/home-assistant-registry.js";
import type { BridgeDataProvider } from "./bridge-data-provider.js";
import { BridgeRegistry } from "./bridge-registry.js";

// #548: HA allows vacuum/get_segments for admins only and logs an error on
// its side for every refused call.

function sut(isAdmin: boolean | undefined) {
  const sent: string[] = [];
  const answer = { fails: false };
  const client = {
    isAdmin,
    connection: {
      sendMessagePromise: async (message: { type: string }) => {
        sent.push(message.type);
        if (answer.fails) throw new Error("timeout");
        if (message.type === "config/entity_registry/get") {
          return { options: { vacuum: { area_mapping: { kitchen: ["1"] } } } };
        }
        return [{ id: "1", name: "Kitchen" }];
      },
    },
  } as unknown as HomeAssistantClient;
  const registry = {
    areas: new Map([["kitchen", "Kitchen"]]),
    devices: {},
    entities: {},
    labels: [],
    states: {},
  } as unknown as HomeAssistantRegistry;
  const dataProvider = {
    featureFlags: {},
    filter: { include: [], exclude: [], includeMode: "any" },
  } as unknown as BridgeDataProvider;
  return {
    registry: new BridgeRegistry(registry, dataProvider, client),
    sent,
    answer,
  };
}

describe("BridgeRegistry CLEAN_AREA segments (#548)", () => {
  it("skips get_segments for a non-admin user", async () => {
    const { registry, sent } = sut(false);
    const rooms = await registry.resolveCleanAreaRooms(
      "vacuum.robo",
      VacuumDeviceFeature.CLEAN_AREA,
    );
    expect(sent).not.toContain("vacuum/get_segments");
    expect(rooms.map((r) => r.name)).toEqual(["Kitchen"]);
  });

  it("asks for segments when admin or unknown", async () => {
    for (const isAdmin of [true, undefined]) {
      const { registry, sent } = sut(isAdmin);
      await registry.resolveCleanAreaRooms(
        "vacuum.robo",
        VacuumDeviceFeature.CLEAN_AREA,
      );
      expect(sent).toContain("vacuum/get_segments");
    }
  });
});

describe("BridgeRegistry CLEAN_AREA lookup that fails", () => {
  const ask = (registry: BridgeRegistry) =>
    registry.resolveCleanAreaRooms(
      "vacuum.robo",
      VacuumDeviceFeature.CLEAN_AREA,
    );

  it("keeps the areas it had", async () => {
    const { registry, answer } = sut(true);
    const rooms = await ask(registry);
    expect(rooms).toHaveLength(1);
    answer.fails = true;
    expect(await ask(registry)).toEqual(rooms);
    expect(registry.knownCleanAreaRooms("vacuum.robo")).toEqual(rooms);
  });

  it("forgets them once the vacuum has no area cleaning", async () => {
    const { registry } = sut(true);
    expect(await ask(registry)).toHaveLength(1);
    expect(await registry.resolveCleanAreaRooms("vacuum.robo", 0)).toEqual([]);
    expect(registry.knownCleanAreaRooms("vacuum.robo")).toBeUndefined();
  });

  it("tells that nothing is known and warns once until it works", async () => {
    // biome-ignore lint/suspicious/noExplicitAny: private logger
    const warn = vi.spyOn((BridgeRegistry as any).cleanAreaLogger, "warn");
    const { registry, answer } = sut(true);
    expect(registry.knownCleanAreaRooms("vacuum.robo")).toBeUndefined();
    answer.fails = true;
    expect(await ask(registry)).toEqual([]);
    expect(await ask(registry)).toEqual([]);
    expect(registry.knownCleanAreaRooms("vacuum.robo")).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    answer.fails = false;
    expect(await ask(registry)).toHaveLength(1);
    answer.fails = true;
    await ask(registry);
    expect(warn).toHaveBeenCalledTimes(2);
  });
});
