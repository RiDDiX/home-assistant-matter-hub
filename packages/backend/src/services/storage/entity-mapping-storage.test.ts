import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Environment, Logger, VariableService } from "@matter/general";
import { StorageService } from "@matter/main";
import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { entityMappingApi } from "../../api/entity-mapping-api.js";
import { AppStorage } from "./app-storage.js";
import { EntityMappingStorage } from "./entity-mapping-storage.js";

let dir: string;
let env: Environment;
let appStorage: AppStorage;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "hamh-mapping-"));
  env = new Environment("test", Environment.default);
  env.get(VariableService).set("storage.path", dir);
  appStorage = new AppStorage(env.get(StorageService));
  await appStorage.construction;
});

afterEach(async () => {
  await appStorage.dispose().catch(() => {});
  rmSync(dir, { recursive: true, force: true });
});

function missingSince(m: unknown): string | undefined {
  return (m as { missingSince?: string } | undefined)?.missingSince;
}

it("puts the original mappings back on disk if saving the restored bridge fails", async () => {
  const storage = new EntityMappingStorage(appStorage);
  await storage.construction;
  const original = {
    bridgeId: "b",
    entityId: "light.x",
    customName: "Original",
  };
  await storage.setMapping(original);
  await expect(
    storage.restoreMappings(
      "b",
      [
        { ...original, customName: "Restored" },
        { bridgeId: "b", entityId: "light.new", customName: "New" },
      ],
      async () => {
        throw new Error("write failed");
      },
    ),
  ).rejects.toThrow("write failed");

  const reloaded = new EntityMappingStorage(appStorage);
  await reloaded.construction;
  expect(storage.getMapping("b", "light.x")?.customName).toBe("Original");
  expect(reloaded.getMapping("b", "light.x")?.customName).toBe("Original");
  expect(reloaded.getMapping("b", "light.new")).toBeUndefined();
});

it("persists a door contact mapping and accepts only binary sensors for locks", async () => {
  const storage = new EntityMappingStorage(appStorage);
  await storage.construction;
  const lockMapping = { bridgeId: "b", entityId: "lock.front_door" };
  await storage.setMapping({
    ...lockMapping,
    doorPositionEntity: " binary_sensor.front_door ",
  });
  await storage.flush();

  const reloaded = new EntityMappingStorage(appStorage);
  await reloaded.construction;
  expect(
    reloaded.getMapping("b", lockMapping.entityId)?.doorPositionEntity,
  ).toBe("binary_sensor.front_door");
  await reloaded.setMapping({
    ...lockMapping,
    doorPositionEntity: "sensor.temperature",
  });
  expect(reloaded.getMapping("b", lockMapping.entityId)).toBeUndefined();

  await reloaded.setMapping({
    ...lockMapping,
    entityId: "switch.relay",
    doorPositionEntity: "binary_sensor.front_door",
  });
  expect(reloaded.getMapping("b", "switch.relay")).toBeUndefined();
  await reloaded.dispose();
  await storage.dispose();
});

describe("Door Lock on an entity that is no lock", () => {
  const door_lock = "door_lock" as const;
  const mappings = [
    { entityId: "switch.relay", matterDeviceType: door_lock, customName: "R" },
    { entityId: "lock.front", matterDeviceType: door_lock },
    {
      entityId: "lock.back",
      composedEntities: [
        { entityId: "switch.sub", matterDeviceType: door_lock },
        { entityId: "lock.sub", matterDeviceType: door_lock },
        {
          entityId: "switch.other",
          matterDeviceType: "on_off_switch" as const,
        },
      ],
    },
  ];
  const expectStripped = (storage: EntityMappingStorage) => {
    const type = (id: string) => storage.getMapping("b", id)?.matterDeviceType;
    expect(type("switch.relay")).toBeUndefined();
    expect(storage.getMapping("b", "switch.relay")?.customName).toBe("R");
    expect(type("lock.front")).toBe("door_lock");
    expect(
      storage
        .getMapping("b", "lock.back")
        ?.composedEntities?.map((e) => e.matterDeviceType),
    ).toEqual([undefined, "door_lock", "on_off_switch"]);
  };

  it("is stripped when a mapping is applied", async () => {
    const storage = new EntityMappingStorage(appStorage);
    await storage.construction;
    for (const mapping of mappings) {
      await storage.setMapping({ bridgeId: "b", ...mapping });
    }
    expectStripped(storage);

    await storage.setMapping({
      bridgeId: "b",
      entityId: "switch.relay",
      matterDeviceType: door_lock,
    });
    expect(storage.getMapping("b", "switch.relay")).toBeUndefined();
    await storage.dispose();
  });

  it("is stripped at load with one warning per entity", async () => {
    await appStorage
      .createContext("entity-mappings")
      .set("data", { version: 1, mappings: { b: mappings } } as never);
    const warn = vi.spyOn(Logger.prototype, "warn");

    const storage = new EntityMappingStorage(appStorage);
    await storage.construction;

    expectStripped(storage);
    const warnings = warn.mock.calls.map(([message]) => String(message));
    warn.mockRestore();
    expect(warnings).toEqual([
      expect.stringContaining("[switch.relay]"),
      expect.stringContaining("[switch.sub]"),
    ]);
    await storage.dispose();
  });
});

describe("EntityMappingStorage orphan tombstone", () => {
  it("persists a readiness-only mapping through normalization and reload", async () => {
    const storage = new EntityMappingStorage(appStorage);
    await storage.construction;
    await storage.setMapping({
      bridgeId: "b",
      entityId: "vacuum.robot",
      readinessEntity: "sensor.ready",
    });
    await storage.flush();
    const reloaded = new EntityMappingStorage(appStorage);
    await reloaded.construction;
    expect(reloaded.getMapping("b", "vacuum.robot")?.readinessEntity).toBe(
      "sensor.ready",
    );
    await reloaded.dispose();
    await storage.dispose();
  });
  it("marks once keeping first-seen, and round-trips missingSince through a flushed reload", async () => {
    const storage = new EntityMappingStorage(appStorage);
    await storage.construction;
    await storage.setMapping({
      bridgeId: "b",
      entityId: "light.x",
      customName: "Lamp",
    });

    storage.markMappingMissing("b", "light.x", "2026-07-01T00:00:00.000Z");
    // a later pass must not overwrite the first-seen time
    storage.markMappingMissing("b", "light.x", "2026-07-05T00:00:00.000Z");
    await storage.flush();

    const reloaded = new EntityMappingStorage(appStorage);
    await reloaded.construction;
    expect(missingSince(reloaded.getMapping("b", "light.x"))).toBe(
      "2026-07-01T00:00:00.000Z",
    );

    reloaded.clearMappingMissing("b", "light.x");
    expect(missingSince(reloaded.getMapping("b", "light.x"))).toBeUndefined();
    // the clear schedules a debounced write, flush it before the dir goes away
    await reloaded.dispose();
  });

  it("no-ops mark/clear when there is no such mapping", async () => {
    const storage = new EntityMappingStorage(appStorage);
    await storage.construction;
    // must not throw and must not conjure a record
    storage.markMappingMissing("b", "nope", "2026-07-01T00:00:00.000Z");
    storage.clearMappingMissing("b", "nope");
    expect(storage.getMapping("b", "nope")).toBeUndefined();
  });

  it("persists a mapping holding only vacuumRoomSwitches and round-trips it", async () => {
    const storage = new EntityMappingStorage(appStorage);
    await storage.construction;
    await storage.setMapping({
      bridgeId: "b",
      entityId: "vacuum.robot",
      vacuumRoomSwitches: true,
    });
    expect(storage.getMapping("b", "vacuum.robot")?.vacuumRoomSwitches).toBe(
      true,
    );

    await storage.flush();
    const reloaded = new EntityMappingStorage(appStorage);
    await reloaded.construction;
    expect(reloaded.getMapping("b", "vacuum.robot")?.vacuumRoomSwitches).toBe(
      true,
    );
  });

  it("keeps vacuumRoomSwitches when saved alongside another field", async () => {
    const storage = new EntityMappingStorage(appStorage);
    await storage.construction;
    await storage.setMapping({
      bridgeId: "b",
      entityId: "vacuum.robot",
      customName: "Robo",
      vacuumRoomSwitches: true,
    });
    const loaded = storage.getMapping("b", "vacuum.robot");
    expect(loaded?.customName).toBe("Robo");
    expect(loaded?.vacuumRoomSwitches).toBe(true);
  });

  it("persists a mapping holding only vacuumDirectModeChange (#563)", async () => {
    const storage = new EntityMappingStorage(appStorage);
    await storage.construction;
    await storage.setMapping({
      bridgeId: "b",
      entityId: "vacuum.robot",
      vacuumDirectModeChange: true,
    });
    await storage.flush();
    const reloaded = new EntityMappingStorage(appStorage);
    await reloaded.construction;
    expect(
      reloaded.getMapping("b", "vacuum.robot")?.vacuumDirectModeChange,
    ).toBe(true);

    await reloaded.setMapping({
      bridgeId: "b",
      entityId: "vacuum.robot",
      vacuumDirectModeChange: false,
    });
    expect(reloaded.getMapping("b", "vacuum.robot")).toBeUndefined();
  });

  // #443: the new per-entity fan debounce field must survive the storage
  // normalizer and a flushed reload like every other mapping field.
  it("persists fanSliderDebounceMs and round-trips it through a reload", async () => {
    const storage = new EntityMappingStorage(appStorage);
    await storage.construction;
    await storage.setMapping({
      bridgeId: "b",
      entityId: "fan.f",
      fanSliderDebounceMs: 1200,
    });
    expect(storage.getMapping("b", "fan.f")?.fanSliderDebounceMs).toBe(1200);

    await storage.flush();
    const reloaded = new EntityMappingStorage(appStorage);
    await reloaded.construction;
    expect(reloaded.getMapping("b", "fan.f")?.fanSliderDebounceMs).toBe(1200);
  });

  it("caps fanSliderDebounceMs and drops non-positive values", async () => {
    const storage = new EntityMappingStorage(appStorage);
    await storage.construction;
    await storage.setMapping({
      bridgeId: "b",
      entityId: "fan.f",
      fanSliderDebounceMs: 9999,
    });
    expect(storage.getMapping("b", "fan.f")?.fanSliderDebounceMs).toBe(5000);

    // A lone invalid value leaves nothing worth storing.
    await storage.setMapping({
      bridgeId: "b",
      entityId: "fan.f",
      fanSliderDebounceMs: -5,
    });
    expect(storage.getMapping("b", "fan.f")).toBeUndefined();
  });

  it("loads an old mapping that predates the missingSince field", async () => {
    const ctx = appStorage.createContext("entity-mappings");
    await ctx.set("data", {
      version: 1,
      mappings: { b: [{ entityId: "light.legacy", customName: "Old" }] },
      // biome-ignore lint/suspicious/noExplicitAny: raw stored shape
    } as any);

    const storage = new EntityMappingStorage(appStorage);
    await storage.construction;
    const loaded = storage.getMapping("b", "light.legacy");
    expect(loaded?.customName).toBe("Old");
    expect(missingSince(loaded)).toBeUndefined();
  });
});

describe("customFanSpeedTags validation", () => {
  const bad = { quiet: "x", standard: -1, strong: 99999, turbo: 7 };

  it("keeps only RvcCleanMode tags on write", async () => {
    const storage = new EntityMappingStorage(appStorage);
    await storage.construction;
    await storage.setMapping({
      bridgeId: "b",
      entityId: "vacuum.v",
      customFanSpeedTags: bad as never,
    });
    expect(storage.getMapping("b", "vacuum.v")?.customFanSpeedTags).toEqual({
      turbo: 7,
    });
  });

  it("drops invalid tags from a hand-edited file on load", async () => {
    const ctx = appStorage.createContext("entity-mappings");
    await ctx.set("data", {
      version: 1,
      mappings: { b: [{ entityId: "vacuum.v", customFanSpeedTags: bad }] },
      // biome-ignore lint/suspicious/noExplicitAny: raw stored shape
    } as any);

    const storage = new EntityMappingStorage(appStorage);
    await storage.construction;
    expect(storage.getMapping("b", "vacuum.v")?.customFanSpeedTags).toEqual({
      turbo: 7,
    });
  });
});

describe("mapping validation on load and write", () => {
  const malformed = {
    entityId: "vacuum.v",
    customServiceAreas: [
      { name: 5, service: "script.a" },
      { name: "Yard" },
      { name: "Yard", service: "script.yard", data: { zone: 1 } },
    ],
    // Vacuum, Mop and DeepClean
    customFanSpeedTags: { quiet: 2, vac: 16385, mop: 16386, deep: 16384 },
    fanWindPresets: { natural: ["a", 3] },
  };
  const clean = {
    customServiceAreas: [
      { name: "Yard", service: "script.yard", data: { zone: 1 } },
    ],
    customFanSpeedTags: { quiet: 2, deep: 16384 },
    fanWindPresets: { natural: ["a"] },
  };

  async function load(...mappings: object[]) {
    const ctx = appStorage.createContext("entity-mappings");
    await ctx.set("data", {
      version: 1,
      mappings: { b: mappings },
      // biome-ignore lint/suspicious/noExplicitAny: raw stored shape
    } as any);
    const storage = new EntityMappingStorage(appStorage);
    await storage.construction;
    return storage;
  }

  it("cleans a hand-edited file on load", async () => {
    const storage = await load(malformed);
    expect(storage.getMapping("b", "vacuum.v")).toMatchObject(clean);
  });

  it("cleans the same input on write", async () => {
    const storage = new EntityMappingStorage(appStorage);
    await storage.construction;
    await storage.setMapping({ bridgeId: "b", ...malformed } as never);
    expect(storage.getMapping("b", "vacuum.v")).toMatchObject(clean);
  });

  it("drops wrong shapes on load", async () => {
    const storage = await load(
      { entityId: "fan.f", customName: "F", fanWindPresets: { natural: 5 } },
      {
        entityId: "vacuum.v",
        customName: "V",
        customFanSpeedTags: [2],
        customServiceAreas: "x",
      },
    );
    expect(storage.getMapping("b", "fan.f")?.fanWindPresets).toBeUndefined();
    const vacuum = storage.getMapping("b", "vacuum.v");
    expect(vacuum?.customFanSpeedTags).toBeUndefined();
    expect(vacuum?.customServiceAreas).toBeUndefined();
  });

  it("skips broken records and keeps the rest", async () => {
    const sub = { entityId: "switch.sub" };
    const storage = await load(
      null as never,
      { matterDeviceType: "door_lock" },
      {
        entityId: "light.l",
        composedEntities: [
          null,
          { entityId: 5, matterDeviceType: "door_lock" },
          sub,
        ],
      },
      { entityId: "light.m", composedEntities: {} },
    );
    expect(storage.getMappingsForBridge("b")).toEqual([
      { entityId: "light.l", composedEntities: [sub] },
      { entityId: "light.m", composedEntities: undefined },
    ]);
  });

  it("adds no keys to a mapping without them", async () => {
    const storage = await load({ entityId: "light.l", customName: "L" });
    expect(storage.getMapping("b", "light.l")).toStrictEqual({
      entityId: "light.l",
      customName: "L",
    });
  });

  it("keeps valid input through write and reload", async () => {
    const valid = {
      customServiceAreas: [
        {
          name: "Yard",
          service: "script.yard",
          target: "vacuum.v",
          data: { zone: 1 },
        },
      ],
      customFanSpeedTags: { quiet: 2, max: 7 },
      fanWindPresets: { natural: ["natural"], sleep: [] },
    };
    const storage = new EntityMappingStorage(appStorage);
    await storage.construction;
    await storage.setMapping({ bridgeId: "b", entityId: "vacuum.v", ...valid });
    expect(storage.getMapping("b", "vacuum.v")).toMatchObject(valid);

    const reloaded = new EntityMappingStorage(appStorage);
    await reloaded.construction;
    expect(reloaded.getMapping("b", "vacuum.v")).toMatchObject(valid);
  });
});

describe("vacuum fault mapping persistence", () => {
  it("keeps a fault-only mapping through a flushed reload and permits clearing it", async () => {
    const storage = new EntityMappingStorage(appStorage);
    await storage.construction;
    await storage.setMapping({
      bridgeId: "b",
      entityId: "vacuum.robot",
      faultEntity: " sensor.custom_error ",
    });
    await storage.flush();
    const reloaded = new EntityMappingStorage(appStorage);
    await reloaded.construction;
    expect(reloaded.getMapping("b", "vacuum.robot")?.faultEntity).toBe(
      "sensor.custom_error",
    );
    await reloaded.setMapping({
      bridgeId: "b",
      entityId: "vacuum.robot",
      faultEntity: " ",
    });
    expect(reloaded.getMapping("b", "vacuum.robot")).toBeUndefined();
  });
});

it("accepts an explicit vacuum fault source through the actual mapping API", async () => {
  const storage = new EntityMappingStorage(appStorage);
  await storage.construction;
  const app = express();
  app.use(express.json());
  app.use(entityMappingApi(storage, { bridges: [] } as never));
  const listener = app.listen(0, "127.0.0.1");
  await once(listener, "listening");
  try {
    const address = listener.address();
    if (!address || typeof address === "string")
      throw new Error("No HTTP address");
    const url = `http://127.0.0.1:${address.port}/b/vacuum.robot`;
    const response = await fetch(url, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ faultEntity: "sensor.manual_error" }),
    });
    expect(response.status).toBe(200);
    expect((await response.json()).faultEntity).toBe("sensor.manual_error");
    const saved = await fetch(url);
    expect((await saved.json()).faultEntity).toBe("sensor.manual_error");
  } finally {
    await new Promise<void>((resolve, reject) =>
      listener.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

it("leaves a file from a newer build alone until a mapping changes", async () => {
  const ctx = appStorage.createContext("entity-mappings");
  const newer = {
    version: 2,
    mappings: { b: [{ entityId: "light.a", customName: "A" }] },
  };
  // biome-ignore lint/suspicious/noExplicitAny: raw stored shape
  await ctx.set("data", newer as any);

  const storage = new EntityMappingStorage(appStorage);
  await storage.construction;
  expect(storage.getMapping("b", "light.a")?.customName).toBe("A");
  await storage.dispose();

  expect(await ctx.get("data")).toEqual(newer);
});

it("writes a profile once and replaces the whole mapping set on restore", async () => {
  const set = vi.fn().mockResolvedValue(undefined);
  const storage = new EntityMappingStorage({
    createContext: () => ({ get: async () => undefined, set }),
  } as unknown as AppStorage);
  await storage.construction;
  const entries = ["a", "b"].map((id) => ({
    entityId: `light.${id}`,
    bridgeId: "b",
    customName: id,
  }));
  const errors = await storage.setMappings("b", [
    ...entries,
    { ...entries[0], customName: 1 } as never,
  ]);
  expect(errors).toHaveLength(1);
  expect(set).toHaveBeenCalledTimes(1);
  expect(storage.getMappingsForBridge("b")).toHaveLength(2);
  const stop = vi.fn();
  await expect(
    storage.restoreMappings(
      "b",
      [{ ...entries[0], customName: 1 } as never],
      async () => {},
      stop,
    ),
  ).rejects.toThrow();
  expect(stop).not.toHaveBeenCalled();
  await storage.restoreMappings("b", entries.slice(0, 1), async () => {});
  expect(storage.getMappingsForBridge("b")).toHaveLength(1);
  await storage.restoreMappings("b", [], async () => {});
  expect(storage.getMappingsForBridge("b")).toEqual([]);
});

it("keeps failed mapping writes out of subsequent saves", async () => {
  const set = vi.fn().mockResolvedValue(undefined);
  const storage = new EntityMappingStorage({
    createContext: () => ({ get: async () => undefined, set }),
  } as unknown as AppStorage);
  await storage.construction;
  const original = { entityId: "light.a", bridgeId: "b", customName: "a" };
  await storage.setMapping(original);
  set.mockRejectedValue(new Error("disk full"));
  await expect(storage.deleteMapping("b", "light.a")).rejects.toThrow(
    "disk full",
  );
  await expect(storage.deleteBridgeMappings("b")).rejects.toThrow("disk full");
  await expect(
    storage.setMapping({ ...original, customName: "new" }),
  ).rejects.toThrow("disk full");
  set.mockResolvedValue(undefined);
  await storage.setMapping({ ...original, bridgeId: "other" });
  expect(set.mock.calls.at(-1)?.[1].mappings.b[0].customName).toBe("a");
});
