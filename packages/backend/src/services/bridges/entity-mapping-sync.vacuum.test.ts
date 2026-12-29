import type {
  ComposedSubEntity,
  EntityMappingConfig,
  HomeAssistantEntityState,
} from "@home-assistant-matter-hub/common";
import type { Logger } from "@matter/general";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toRoomsAttribute } from "../../matter/endpoints/legacy/vacuum/utils/parse-vacuum-rooms.js";
import type { BridgeRegistry } from "./bridge-registry.js";
import { EntityMappingSync } from "./entity-mapping-sync.js";

const VACUUM = "vacuum.robot";

function vacuum(value: string, rooms?: unknown): HomeAssistantEntityState {
  return {
    entity_id: VACUUM,
    state: value,
    attributes: { friendly_name: "Robot", ...(rooms ? { rooms } : {}) },
    context: { id: "ctx" },
    last_changed: "2026-01-01T00:00:00",
    last_updated: "2026-01-01T00:00:00",
  };
}

const ROOMS = { 9: "Office", 6: "Kitchen" };

afterEach(() => void vi.useRealTimers());

function makeRegistry(
  stateOf: (id: string) => HomeAssistantEntityState | undefined,
  extra: object = {},
) {
  const registry = {
    initialState: stateOf,
    initialStateIncludingUnfiltered: stateOf,
    batteryFingerprintFor: () => "",
    entity: () => undefined,
    fullEntities: {},
    isAutoBatteryMappingEnabled: () => false,
    grantRefreshRetries: () => {},
    valetudoSegments: () => ({ rooms: [] }),
    knownRoborockRooms: () => [],
    knownCleanAreaRooms: () => undefined,
    ...extra,
  } as unknown as BridgeRegistry;
  const log = { info: vi.fn(), warn: vi.fn() } as unknown as Logger;
  return { registry, log };
}

function makeSync() {
  let current: HomeAssistantEntityState | undefined;
  const { registry, log } = makeRegistry(() => current);
  const sync = new EntityMappingSync(registry, () => undefined, log);
  return {
    sync,
    set(state: HomeAssistantEntityState | undefined) {
      current = state;
    },
  };
}

describe("vacuum room fingerprint", () => {
  it("carries the sorted area ids, null while unavailable or roomless", () => {
    const { sync, set } = makeSync();
    set(vacuum("docked", ROOMS));
    expect(JSON.parse(sync.computeFingerprint(undefined, VACUUM))[2]).toBe(
      "[6,9]",
    );
    set(vacuum("unavailable", ROOMS));
    expect(JSON.parse(sync.computeFingerprint(undefined, VACUUM))[2]).toBe(
      null,
    );
    set(vacuum("docked"));
    expect(JSON.parse(sync.computeFingerprint(undefined, VACUUM))[2]).toBe(
      null,
    );
  });

  it("keeps the stored rooms when the live ones are gone", () => {
    const { sync, set } = makeSync();
    set(vacuum("docked", ROOMS));
    const stored = sync.computeFingerprint(undefined, VACUUM);
    set(vacuum("docked"));
    expect(sync.compareFingerprint(undefined, VACUUM, stored)).toBe(stored);
    set(vacuum("unavailable"));
    expect(sync.compareFingerprint(undefined, VACUUM, stored)).toBe(stored);
  });

  it("differs once rooms arrive on a vacuum built without them", () => {
    const { sync, set } = makeSync();
    set(vacuum("unavailable"));
    const stored = sync.computeFingerprint(undefined, VACUUM);
    set(vacuum("docked", ROOMS));
    expect(sync.compareFingerprint(undefined, VACUUM, stored)).not.toBe(stored);
  });

  it("schedules one refresh when the live rooms differ from the built ones", async () => {
    const { sync, set } = makeSync();
    set(vacuum("unavailable"));
    sync.rebuildCandidates([
      [VACUUM, sync.computeFingerprint(undefined, VACUUM)],
    ]);
    const refresh = vi.fn().mockResolvedValue(undefined);
    const changed = new Set([VACUUM]);

    sync.maybeRetry(
      { [VACUUM]: vacuum("docked") },
      changed,
      () => true,
      refresh,
    );
    expect(sync.retryPending).toBe(false);

    sync.maybeRetry(
      { [VACUUM]: vacuum("docked", ROOMS) },
      changed,
      () => true,
      refresh,
    );
    expect(sync.retryPending).toBe(true);
    await vi.waitFor(() => expect(sync.retryPending).toBe(false));
    expect(refresh).toHaveBeenCalledTimes(1);

    // same rooms again: nothing new to build
    sync.maybeRetry(
      { [VACUUM]: vacuum("cleaning", ROOMS) },
      changed,
      () => true,
      refresh,
    );
    expect(sync.retryPending).toBe(false);
  });

  describe("rooms that change later", () => {
    const JOB = "binary_sensor.robot_cleaning";
    const MORE = { ...ROOMS, 12: "Bedroom" };
    const RENAMED = { ...ROOMS, 9: "Study" };

    function setup(mapping?: Partial<EntityMappingConfig>) {
      let states: Record<string, HomeAssistantEntityState> = {
        [VACUUM]: vacuum("docked", ROOMS),
      };
      const { registry, log } = makeRegistry((id) => states[id]);
      const config = mapping as EntityMappingConfig | undefined;
      const sync = new EntityMappingSync(registry, () => config, log);
      const stored = sync.computeFingerprint(config, VACUUM);
      sync.rebuildCandidates([[VACUUM, stored]]);
      return (changed: string, state: string, rooms: object, job = "off") => {
        states = {
          [VACUUM]: vacuum(state, rooms),
          [JOB]: { ...vacuum(job), entity_id: JOB },
        };
        sync.maybeRetry(
          states,
          new Set([changed]),
          () => true,
          async () => {},
        );
        const scheduled = sync.retryPending;
        sync.cancelRetry();
        const live = sync.compareFingerprint(config, VACUUM, stored);
        expect(scheduled).toBe(live !== stored);
        return scheduled;
      };
    }

    it("waits for the vacuum to rest", () => {
      const rebuilds = setup();
      for (const state of ["cleaning", "paused", "returning", "error"]) {
        expect(rebuilds(VACUUM, state, MORE)).toBe(false);
      }
      expect(rebuilds(VACUUM, "docked", MORE)).toBe(true);
    });

    it("waits for the job when the vacuum only recharges", () => {
      const rebuilds = setup({ cleaningJobEntity: JOB });
      expect(rebuilds(VACUUM, "docked", MORE, "on")).toBe(false);
      expect(rebuilds(JOB, "docked", MORE, "off")).toBe(true);
    });

    it("leaves a new name to the running endpoint (#501)", () => {
      expect(setup()(VACUUM, "docked", RENAMED)).toBe(false);
    });

    it("takes a new name for the room switches", () => {
      const rebuilds = setup({ vacuumRoomSwitches: true });
      expect(rebuilds(VACUUM, "cleaning", RENAMED)).toBe(false);
      expect(rebuilds(VACUUM, "docked", RENAMED)).toBe(true);
    });

    it("ignores the rooms behind room buttons", () => {
      const rebuilds = setup({ roomEntities: ["button.kitchen"] });
      expect(rebuilds(VACUUM, "docked", MORE)).toBe(false);
    });
  });

  it("spaces refreshes when vacuums come up one by one", async () => {
    vi.useFakeTimers();
    const { sync, set } = makeSync();
    set(vacuum("unavailable"));
    const stored = sync.computeFingerprint(undefined, VACUUM);
    const refresh = vi.fn(async () => {});
    for (let i = 0; i < 20; i++) {
      sync.rebuildCandidates([[VACUUM, stored]]);
      sync.maybeRetry(
        { [VACUUM]: vacuum("docked", ROOMS) },
        new Set([VACUUM]),
        () => true,
        refresh,
      );
      await vi.advanceTimersByTimeAsync(500);
      if (i === 0) expect(refresh).toHaveBeenCalledTimes(1);
    }
    expect(refresh.mock.calls.length).toBeLessThanOrEqual(3);
  });

  // #604: a state that comes in while the refresh runs may be too late for it
  describe("a call held back by a running refresh", () => {
    async function heldBack(during?: "cancel" | "fail") {
      vi.useFakeTimers();
      const { sync, set } = makeSync();
      set(vacuum("unavailable"));
      // the refresh mounts nothing new, its snapshot is older than the rooms
      const arm = () =>
        sync.rebuildCandidates([
          [VACUUM, sync.computeFingerprint(undefined, VACUUM)],
        ]);
      const push = (state: string) =>
        sync.maybeRetry(
          { [VACUUM]: vacuum(state, ROOMS) },
          new Set([VACUUM]),
          () => true,
          refresh,
        );
      const refresh = vi.fn(async () => {
        arm();
        if (refresh.mock.calls.length > 1) return;
        push("cleaning");
        if (during === "cancel") sync.cancelRetry();
        if (during === "fail") throw new Error("refresh failed");
      });
      arm();
      push("docked");
      await vi.advanceTimersByTimeAsync(20_000);
      return refresh.mock.calls.length;
    }

    it("runs once the refresh is done", async () => {
      expect(await heldBack()).toBe(2);
    });

    it("is dropped by cancelRetry", async () => {
      expect(await heldBack("cancel")).toBe(1);
    });

    it("is dropped when the refresh failed", async () => {
      expect(await heldBack("fail")).toBe(1);
    });
  });
});

// #604: rooms from a Valetudo sensor. What the endpoint was built from decides,
// or a vacuum that never takes the segments is rebuilt on every refresh.
describe("Valetudo segments", () => {
  const SENSOR = "sensor.robot_map_segments";
  const build = (
    attributes: object,
    mapping?: Partial<EntityMappingConfig>,
  ) => ({
    vacuumEffective: {
      state: { ...vacuum("docked"), attributes },
      mapping: mapping as EntityMappingConfig,
    },
  });

  function setup(state = vacuum("docked"), mapping?: EntityMappingConfig) {
    let segments = 0;
    const { registry, log } = makeRegistry(() => state, {
      entity: () => ({ device_id: "robo" }),
      valetudoSegments: () => ({
        sensorId: SENSOR,
        rooms: Array.from({ length: segments }, (_, id) => ({ id, name: "R" })),
      }),
    });
    const sync = new EntityMappingSync(registry, () => mapping, log);
    return {
      // true when the sensor makes the endpoint rebuild, on both paths
      rebuilds(endpoint: object) {
        const stored = sync.fingerprintAsBuilt(mapping, VACUUM, endpoint);
        segments = 2;
        const live = sync.compareFingerprint(mapping, VACUUM, stored);
        sync.rebuildCandidates([[VACUUM, stored]]);
        sync.maybeRetry(
          { [VACUUM]: state, [SENSOR]: {} as HomeAssistantEntityState },
          new Set([SENSOR]),
          () => true,
          async () => {},
        );
        const scheduled = sync.retryPending;
        sync.cancelRetry();
        expect(scheduled).toBe(live !== stored);
        return scheduled;
      },
      arriveDuringBuild() {
        segments = 2;
      },
    };
  }

  it("rebuilds a vacuum that was built without them", () => {
    expect(setup().rebuilds(build({}))).toBe(true);
  });

  it("rebuilds when they arrived while the vacuum was being built", () => {
    const h = setup();
    h.arriveDuringBuild();
    expect(h.rebuilds(build({}))).toBe(true);
  });

  it("waits for an unavailable vacuum", () => {
    expect(setup(vacuum("unavailable")).rebuilds(build({}))).toBe(false);
  });

  it("rebuilds a vacuum that was built with other segments", () => {
    expect(setup().rebuilds(build({ rooms: ROOMS }))).toBe(true);
  });

  it.each([
    ["the segments", build({ rooms: { 0: "R", 1: "R" } })],
    ["HA areas", build({}, { cleanAreaRooms: [{ areaId: 1 }] as never })],
  ])("leaves a vacuum built with %s alone", (_name, endpoint) => {
    expect(setup().rebuilds(endpoint)).toBe(false);
  });

  it("leaves a vacuum that reports room data itself alone", () => {
    const attributes = { segments: [] };
    const state = { ...vacuum("docked"), attributes };
    expect(setup(state as never).rebuilds(build(attributes))).toBe(false);
  });

  it("leaves a vacuum with custom areas alone", () => {
    const mapping = {
      entityId: VACUUM,
      customServiceAreas: [{ name: "Zone", service: "script.zone" }],
    } as EntityMappingConfig;
    const endpoint = build({}, mapping);
    expect(setup(vacuum("docked"), mapping).rebuilds(endpoint)).toBe(false);
  });
});

// roborock.get_maps is asked while the endpoint is built, too early after a
// cold start.
describe("Roborock rooms", () => {
  const MAPS = [
    { id: 16, name: "Kitchen" },
    { id: 17, name: "Office" },
  ];

  beforeEach(() => void vi.useFakeTimers());

  function setup(
    platform = "roborock",
    mapping?: EntityMappingConfig,
    extra = {},
  ) {
    let state = vacuum("unavailable");
    let maps: typeof MAPS = [];
    let known: typeof MAPS = [];
    let stored = "";
    let running = true;
    const answer = () => {
      if (maps.length > 0) known = maps;
      return maps;
    };
    const get = vi.fn(async () => answer());
    const { registry, log } = makeRegistry(() => state, {
      entity: () => ({ device_id: "robo", platform }),
      knownRoborockRooms: () => known,
      resolveRoborockRooms: get,
      ...extra,
    });
    const sync = new EntityMappingSync(registry, () => mapping, log);
    const build = () => {
      stored = sync.fingerprintAsBuilt(mapping, VACUUM, {
        vacuumEffective: {
          state: vacuum(state.state, toRoomsAttribute(known)),
          mapping,
        },
      });
      sync.rebuildCandidates([[VACUUM, stored]]);
    };
    const refresh = vi.fn(async () => {
      if (sync.compareFingerprint(mapping, VACUUM, stored) !== stored) build();
    });
    build();
    const push = (value: string) => {
      state = vacuum(value);
      sync.maybeRetry(
        { [VACUUM]: state },
        new Set([VACUUM]),
        () => running,
        refresh,
      );
    };
    return {
      answer,
      get,
      refresh,
      rooms: () => JSON.parse(stored)[2],
      setMaps: (rooms: typeof MAPS) => {
        maps = rooms;
      },
      setRunning: (value: boolean) => {
        running = value;
      },
      push,
      settle: async (...values: string[]) => {
        for (const value of values) {
          push(value);
          await vi.advanceTimersByTimeAsync(6_000);
        }
      },
    };
  }

  it("asks once the vacuum is there and rebuilds with the rooms", async () => {
    const h = setup();
    h.setMaps(MAPS);
    await h.settle("docked");
    expect(h.rooms()).toBe('[[16,"Kitchen"],[17,"Office"]]');
    await h.settle("cleaning", "docked", "idle");
    expect(h.get).toHaveBeenCalledTimes(1);
    expect(h.refresh).toHaveBeenCalledTimes(1);
  });

  it("asks again after an outage and takes other rooms", async () => {
    const h = setup();
    h.setMaps(MAPS);
    await h.settle("docked", "unavailable", "docked");
    expect(h.get).toHaveBeenCalledTimes(2);
    expect(h.refresh).toHaveBeenCalledTimes(1);

    h.setMaps(MAPS.slice(1));
    await h.settle("unavailable", "cleaning");
    expect(h.refresh).toHaveBeenCalledTimes(1);
    await h.settle("docked", "idle");
    expect(h.refresh).toHaveBeenCalledTimes(2);
    expect(h.rooms()).toBe('[[17,"Office"]]');
  });

  it("notices an outage while nothing can be refreshed", async () => {
    const h = setup();
    h.setMaps(MAPS);
    await h.settle("docked");
    // Home Assistant restarts, the vacuum is back before it runs
    h.setRunning(false);
    await h.settle("unavailable", "docked");
    expect(h.get).toHaveBeenCalledTimes(2);

    // another one between two refreshes
    h.setRunning(true);
    h.setMaps(MAPS.slice(1));
    await h.settle("unavailable");
    h.push("docked");
    await vi.advanceTimersByTimeAsync(100);
    expect(h.refresh).toHaveBeenCalledTimes(2);
    h.setMaps(MAPS);
    h.push("unavailable");
    h.push("docked");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(h.rooms()).toBe('[[16,"Kitchen"],[17,"Office"]]');
  });

  it("asks again later when there was no answer", async () => {
    const h = setup();
    await h.settle("docked", "cleaning", "docked");
    expect(h.get).toHaveBeenCalledTimes(1);
    h.setMaps(MAPS);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await h.settle("idle");
    expect(h.get).toHaveBeenCalledTimes(2);
    expect(h.refresh).toHaveBeenCalledTimes(1);
  });

  // an answer can take as long as the vacuum needs to change its state
  async function openCall(h: ReturnType<typeof setup>) {
    let answer = () => {};
    h.get.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        answer = resolve;
      });
      return h.answer();
    });
    await h.settle("docked");
    return () => answer();
  }

  it("judges a late answer by the current state", async () => {
    const h = setup();
    h.setMaps(MAPS);
    await h.settle("docked", "unavailable");
    h.setMaps(MAPS.slice(1));
    const answer = await openCall(h);
    await h.settle("cleaning");
    answer();
    await h.settle();
    await vi.advanceTimersByTimeAsync(6_000);
    expect(h.refresh).toHaveBeenCalledTimes(1);
    await h.settle("docked");
    expect(h.refresh).toHaveBeenCalledTimes(2);
    expect(h.rooms()).toBe('[[17,"Office"]]');
  });

  it("asks anew after an outage that came before the answer", async () => {
    const h = setup();
    h.setMaps(MAPS);
    const answer = await openCall(h);
    await h.settle("unavailable");
    answer();
    await vi.advanceTimersByTimeAsync(6_000);
    expect(h.get).toHaveBeenCalledTimes(1);
    h.setMaps(MAPS.slice(1));
    await h.settle("docked");
    expect(h.get).toHaveBeenCalledTimes(2);
    expect(h.rooms()).toBe('[[17,"Office"]]');
  });

  it("asks for the HA areas when Home Assistant did not answer", async () => {
    let areas: { areaId: number }[] | null = null;
    const ask = vi.fn(async () => {
      areas = [{ areaId: 1 }];
      return areas;
    });
    const { registry, log } = makeRegistry(() => vacuum("docked", ROOMS), {
      knownCleanAreaRooms: () => areas,
      resolveCleanAreaRooms: ask,
    });
    const sync = new EntityMappingSync(registry, () => undefined, log);
    const stored = sync.computeFingerprint(undefined, VACUUM);
    sync.rebuildCandidates([[VACUUM, stored]]);
    const refresh = vi.fn(async () => {
      const live = sync.compareFingerprint(undefined, VACUUM, stored);
      sync.rebuildCandidates([[VACUUM, live]]);
      expect(live).not.toBe(stored);
    });
    for (const state of ["docked", "cleaning", "docked"]) {
      sync.maybeRetry(
        { [VACUUM]: vacuum(state, ROOMS) },
        new Set([VACUUM]),
        () => true,
        refresh,
      );
      await vi.advanceTimersByTimeAsync(6_000);
    }
    expect(ask).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("asks the robot when Home Assistant has no areas after all", async () => {
    let areas: [] | null = null;
    const h = setup("roborock", undefined, {
      knownCleanAreaRooms: () => areas,
      resolveCleanAreaRooms: async () => {
        areas = [];
        return areas;
      },
    });
    h.setMaps(MAPS);
    await h.settle("docked");
    expect(h.get).toHaveBeenCalledTimes(1);
    expect(h.rooms()).toBe('[[16,"Kitchen"],[17,"Office"]]');
  });

  it("keeps the rooms when the integration has none to tell", async () => {
    const h = setup();
    h.setMaps(MAPS);
    await h.settle("docked");
    h.setMaps([]);
    await h.settle("unavailable", "docked", "idle");
    expect(h.refresh).toHaveBeenCalledTimes(1);
  });

  it("asks no other integration and not for custom areas", async () => {
    const other = setup("xiaomi_miio");
    await other.settle("docked");
    expect(other.get).not.toHaveBeenCalled();

    const custom = setup("roborock", {
      entityId: VACUUM,
      customServiceAreas: [{ name: "Zone", service: "script.zone" }],
    } as EntityMappingConfig);
    await custom.settle("docked");
    expect(custom.get).not.toHaveBeenCalled();
  });
});

// The states of grouped entities out of the bridge filter are read live.
it("notices a grouped entity that came up while its device was built", () => {
  const SUB = "cover.sub";
  const mapping = {
    entityId: "switch.main",
    composedEntities: [{ entityId: SUB }],
  } as EntityMappingConfig;
  const live = { ...vacuum("open"), entity_id: SUB };
  const { registry, log } = makeRegistry(
    (id) => (id === SUB ? live : { ...vacuum("on"), entity_id: id }),
    {
      isAutoComposedDevicesEnabled: () => true,
    },
  );
  const sync = new EntityMappingSync(registry, () => mapping, log);
  const built = (states: [string, HomeAssistantEntityState][]) =>
    sync.fingerprintAsBuilt(mapping, "switch.main", {
      composedStates: new Map(states),
    });
  const rebuilds = (stored: string) =>
    sync.compareFingerprint(mapping, "switch.main", stored) !== stored;
  expect(rebuilds(built([]))).toBe(true);
  expect(rebuilds(built([[SUB, live]]))).toBe(false);
});

// A rebuild ends the running job of a vacuum in the group, and in an outage it
// costs the rooms.
describe("a group with a vacuum", () => {
  const SWITCH = "switch.main";
  const LIGHT = "light.sub";
  const JOB = "binary_sensor.job";
  const BATTERY = "sensor.battery";

  const other = (id: string, state: string, attributes = {}) => ({
    ...vacuum(state),
    entity_id: id,
    attributes,
  });
  const light = (mode: string) =>
    other(LIGHT, "on", { supported_color_modes: [mode] });

  function setup(
    primary: string,
    subs: ComposedSubEntity[],
    initial: HomeAssistantEntityState[],
  ) {
    const states: Record<string, HomeAssistantEntityState> = {};
    let battery = "";
    const set = (list: HomeAssistantEntityState[]) => {
      for (const state of list) states[state.entity_id] = state;
    };
    set(initial);
    const { registry, log } = makeRegistry((id) => states[id], {
      isAutoComposedDevicesEnabled: () => true,
      batteryFingerprintFor: () => battery,
      forgetBatteryCacheForDevice: () => {},
      entity: () => ({ device_id: "robo" }),
      fullEntities: { [BATTERY]: { entity_id: BATTERY, device_id: "robo" } },
    });
    const mapping = {
      entityId: primary,
      composedEntities: subs,
      cleaningJobEntity: JOB,
    } as EntityMappingConfig;
    const sync = new EntityMappingSync(registry, () => mapping, log);
    let stored = sync.computeFingerprint(mapping, primary);
    sync.rebuildCandidates([[primary, stored]]);
    return {
      remove(id: string) {
        delete states[id];
      },
      setBattery(id: string) {
        battery = id;
      },
      battery: () => JSON.parse(stored)[1],
      // true when the states make the device rebuild, on both paths
      rebuilds(...changed: HomeAssistantEntityState[]) {
        set(changed);
        sync.maybeRetry(
          { ...states },
          new Set(changed.map((state) => state.entity_id)),
          () => true,
          async () => {},
        );
        const scheduled = sync.retryPending;
        sync.cancelRetry();
        const live = sync.compareFingerprint(mapping, primary, stored);
        expect(scheduled).toBe(live !== stored);
        stored = live;
        sync.rebuildCandidates([[primary, stored]]);
        return scheduled;
      },
    };
  }

  it.each([
    ["the primary", VACUUM, [{ entityId: LIGHT }]],
    ["grouped", SWITCH, [{ entityId: LIGHT }, { entityId: VACUUM }]],
  ])("waits until the job is over, the vacuum is %s", (_n, primary, subs) => {
    const { rebuilds } = setup(primary, subs, [
      other(SWITCH, "on"),
      vacuum("docked", ROOMS),
      light("onoff"),
      other(JOB, "off"),
    ]);
    expect(rebuilds(vacuum("cleaning", ROOMS), other(JOB, "on"))).toBe(false);
    expect(rebuilds(light("brightness"))).toBe(false);
    // recharging, then Home Assistant restarts
    expect(rebuilds(vacuum("docked", ROOMS))).toBe(false);
    expect(rebuilds(vacuum("unavailable"), other(JOB, "unavailable"))).toBe(
      false,
    );
    expect(rebuilds(vacuum("docked", ROOMS))).toBe(false);
    expect(rebuilds(other(JOB, "on"))).toBe(false);
    expect(rebuilds(other(JOB, "off"))).toBe(true);
  });

  it("knows a job that ran when the bridge started", () => {
    const { rebuilds } = setup(
      VACUUM,
      [{ entityId: LIGHT }],
      [vacuum("docked", ROOMS), light("onoff"), other(JOB, "on")],
    );
    expect(rebuilds(other(JOB, "unavailable"), light("brightness"))).toBe(
      false,
    );
    expect(rebuilds(other(JOB, "off"))).toBe(true);
  });

  it("does not wait for a job sensor that never had a state", () => {
    const { rebuilds } = setup(
      VACUUM,
      [{ entityId: LIGHT }],
      [vacuum("docked", ROOMS), light("onoff"), other(JOB, "unavailable")],
    );
    expect(rebuilds(light("brightness"))).toBe(true);
  });

  it("does not wait for a vacuum Home Assistant does not have", () => {
    const { rebuilds } = setup(
      SWITCH,
      [{ entityId: "vacuum.gone" }, { entityId: LIGHT }],
      [other(SWITCH, "on"), light("onoff")],
    );
    expect(rebuilds(light("brightness"))).toBe(true);
  });

  it("does not wait for a vacuum removed from Home Assistant", () => {
    const { rebuilds, remove } = setup(
      SWITCH,
      [{ entityId: VACUUM }, { entityId: LIGHT }],
      [other(SWITCH, "on"), vacuum("cleaning", ROOMS), light("onoff")],
    );
    expect(rebuilds(light("brightness"))).toBe(false);
    remove(VACUUM);
    expect(rebuilds(light("brightness"))).toBe(true);
  });

  it.each([
    ["switch", SWITCH],
    ["vacuum", VACUUM],
  ])("keeps the device while its %s has no state", (_name, primary) => {
    const main = other(primary, primary === VACUUM ? "docked" : "on");
    const { rebuilds, remove } = setup(
      primary,
      [{ entityId: LIGHT }],
      [main, light("onoff")],
    );
    remove(primary);
    expect(rebuilds(light("brightness"))).toBe(false);
    expect(rebuilds(main, light("brightness"))).toBe(true);
  });

  it("does not wait for a vacuum that has yet to join the device", () => {
    const { rebuilds } = setup(
      SWITCH,
      [{ entityId: VACUUM }, { entityId: LIGHT }],
      [other(SWITCH, "on"), light("onoff")],
    );
    expect(rebuilds(vacuum("cleaning", ROOMS))).toBe(true);
    expect(rebuilds(light("brightness"))).toBe(false);
  });

  it("does not keep a new battery waiting", () => {
    const { rebuilds, battery, setBattery } = setup(
      VACUUM,
      [{ entityId: LIGHT }],
      [vacuum("cleaning", ROOMS), light("onoff"), other(JOB, "on")],
    );
    expect(rebuilds(light("brightness"))).toBe(false);
    setBattery(BATTERY);
    expect(rebuilds(other(BATTERY, "80"))).toBe(true);
    expect(battery()).toBe(BATTERY);
    for (const level of ["79", "78"]) {
      expect(rebuilds(other(BATTERY, level))).toBe(false);
    }
  });

  it("ignores the device class of a sensor with a chosen type", () => {
    const id = "sensor.sub";
    const { rebuilds } = setup(
      SWITCH,
      [{ entityId: id, matterDeviceType: "temperature_sensor" }],
      [other(SWITCH, "on"), other(id, "unavailable")],
    );
    expect(rebuilds(other(id, "20", { device_class: "humidity" }))).toBe(false);
  });
});
