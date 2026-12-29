import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type EntityMappingConfig,
  HomeAssistantMatcherType,
} from "@home-assistant-matter-hub/common";
import { Environment, type Logger, VariableService } from "@matter/general";
import { VendorId } from "@matter/main";
import { ServerNode } from "@matter/main/node";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HomeAssistantEntityBehavior } from "../../matter/behaviors/home-assistant-entity-behavior.js";
import type { EntityEndpoint } from "../../matter/endpoints/entity-endpoint.js";
import {
  type HomeAssistantAction,
  HomeAssistantActions,
} from "../home-assistant/home-assistant-actions.js";
import { HomeAssistantConfig } from "../home-assistant/home-assistant-config.js";
import type { EntityIdentityStorage } from "../storage/entity-identity-storage.js";
import type { EntityMappingStorage } from "../storage/entity-mapping-storage.js";
import { BridgeDataProvider } from "./bridge-data-provider.js";
import { BridgeEndpointManager } from "./bridge-endpoint-manager.js";
import { BridgeRegistry } from "./bridge-registry.js";
import { EntityStateProvider } from "./entity-state-provider.js";

// A Dreame mounted while unavailable has no rooms attribute and gets the
// single Home area. ServiceArea is picked once at creation, so the rooms that
// arrive later must rebuild the endpoint.

const VACUUM = "vacuum.robot";
const SEGMENTS = "sensor.robot_map_segments";
const ROOMS = {
  "Map 1": [
    { id: 6, name: "Kitchen" },
    { id: 9, name: "Office" },
    { id: 12, name: "Bedroom" },
  ],
};

class FakeIdentityStorage {
  // biome-ignore lint/suspicious/noExplicitAny: minimal record store
  private m = new Map<string, Map<string, any>>();
  getIdentity(b: string, k: string) {
    return this.m.get(b)?.get(k);
  }
  getBridgeIdentities(b: string) {
    return this.m.get(b) ?? new Map();
  }
  // biome-ignore lint/suspicious/noExplicitAny: minimal record store
  setIdentity(b: string, k: string, r: any) {
    let bm = this.m.get(b);
    if (!bm) {
      bm = new Map();
      this.m.set(b, bm);
    }
    bm.set(k, r);
  }
  markIdentityMissing() {}
  clearIdentityMissing() {}
  async deleteIdentity(b: string, k: string) {
    this.m.get(b)?.delete(k);
  }
  async deleteBridgeIdentities(b: string) {
    this.m.delete(b);
  }
}

class FakeMappingStorage {
  constructor(private readonly mapping?: Partial<EntityMappingConfig>) {}
  getMapping(_bridgeId: string, entityId: string) {
    return entityId === VACUUM ? this.mapping : undefined;
  }
  getMappingsForBridge() {
    return [];
  }
  markMappingMissing() {}
  clearMappingMissing() {}
  async deleteMapping() {}
  async deleteBridgeMappings() {}
}

interface FakeHa {
  // biome-ignore lint/suspicious/noExplicitAny: minimal registry stub
  entities: Record<string, any>;
  // biome-ignore lint/suspicious/noExplicitAny: minimal registry stub
  states: Record<string, any>;
  // biome-ignore lint/suspicious/noExplicitAny: minimal registry stub
  devices: Record<string, any>;
  areas: Map<string, string>;
  labels: unknown[];
  snapshotGeneration: number;
}

function makeHa(value: string, withRooms: boolean): FakeHa {
  const ha: FakeHa = {
    entities: {},
    states: {},
    devices: {},
    areas: new Map(),
    labels: [],
    snapshotGeneration: 1,
  };
  ha.entities[VACUUM] = { entity_id: VACUUM };
  ha.states[VACUUM] = vacuumState(value, withRooms);
  return ha;
}

function makeValetudo(): FakeHa {
  const ha = makeHa("unavailable", false);
  ha.devices.robo = { id: "robo", name: "Robot" };
  for (const id of [VACUUM, SEGMENTS]) {
    ha.entities[id] = { entity_id: id, device_id: "robo" };
  }
  ha.states[SEGMENTS] = segmentsState("unavailable");
  return ha;
}

// biome-ignore lint/suspicious/noExplicitAny: minimal state fixture
function segmentsState(value: string, rooms: object = {}): any {
  return { entity_id: SEGMENTS, state: value, attributes: rooms };
}

// biome-ignore lint/suspicious/noExplicitAny: minimal state fixture
function vacuumState(value: string, withRooms: boolean): any {
  return {
    entity_id: VACUUM,
    state: value,
    attributes: {
      friendly_name: "Robot",
      supported_features: 0,
      ...(withRooms ? { rooms: ROOMS } : {}),
    },
    context: { id: "ctx" },
    last_changed: "2026-01-01T00:00:00",
    last_updated: "2026-01-01T00:00:00",
  };
}

function fakeLogger(): Logger {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  } as unknown as Logger;
}

let dir: string;
let seq = 0;
const servers: ServerNode[] = [];
const managers: BridgeEndpointManager[] = [];

function makeProvider(featureFlags = {}): BridgeDataProvider {
  return new BridgeDataProvider({
    id: "bridge-vacuum-rooms",
    name: "b",
    port: 0,
    filter: {
      include: [{ type: HomeAssistantMatcherType.Pattern, value: "vacuum.*" }],
      exclude: [],
      includeMode: "any",
    },
    featureFlags,
    basicInformation: {
      vendorId: 0xfff1,
      vendorName: "t",
      productName: "t",
      productLabel: "t",
      hardwareVersion: 1,
      softwareVersion: 1,
      // biome-ignore lint/suspicious/noExplicitAny: test fixture
    } as any,
    // biome-ignore lint/suspicious/noExplicitAny: test fixture
  } as any);
}

async function buildManager(
  ha: FakeHa,
  mapping?: Partial<EntityMappingConfig>,
  featureFlags = {},
  // answers roborock.get_maps
  sendMessagePromise = vi.fn(async () => ({})),
) {
  const provider = makeProvider(featureFlags);
  const env = new Environment("test", Environment.default);
  env.get(VariableService).set("storage.path", dir);
  env.set(BridgeDataProvider, provider);
  env.set(HomeAssistantActions, {
    call(_action: HomeAssistantAction) {},
    fireEvent() {},
    // biome-ignore lint/suspicious/noExplicitAny: test stub
  } as any);
  env.set(HomeAssistantConfig, {
    unitSystem: { temperature: "°C" },
    // biome-ignore lint/suspicious/noExplicitAny: test stub
  } as any);
  env.set(EntityStateProvider, {
    getState: () => undefined,
    getNumericState: () => null,
    getBatteryPercent: () => null,
    // biome-ignore lint/suspicious/noExplicitAny: test stub
  } as any);
  const server = await ServerNode.create({
    // biome-ignore lint/suspicious/noExplicitAny: env valid at runtime
    environment: env as any,
    id: `bemvac-node-${seq++}`,
    network: { port: 0 },
    commissioning: { passcode: 20202021, discriminator: 3840 },
    basicInformation: { vendorId: VendorId(0xfff1), productId: 0x8000 },
  });
  servers.push(server);
  const connection = { sendMessagePromise };
  const client = { connection, haRunning: true, runningSince: 0 };
  // biome-ignore lint/suspicious/noExplicitAny: minimal registry stub
  const registry = new BridgeRegistry(ha as any, provider, client as any);
  const manager = new BridgeEndpointManager(
    // biome-ignore lint/suspicious/noExplicitAny: client only used for observing
    client as any,
    registry,
    new FakeMappingStorage(mapping) as unknown as EntityMappingStorage,
    new FakeIdentityStorage() as unknown as EntityIdentityStorage,
    provider.id,
    fakeLogger(),
  );
  managers.push(manager);
  await server.add(manager.root);
  return { manager, registry };
}

function vacuumEndpoint(manager: BridgeEndpointManager): EntityEndpoint {
  const ep = [...manager.root.parts].find(
    (p) => (p as EntityEndpoint).entityId === VACUUM,
  );
  if (!ep) throw new Error("vacuum endpoint not mounted");
  return ep as EntityEndpoint;
}

function areaIds(ep: EntityEndpoint): number[] {
  // biome-ignore lint/suspicious/noExplicitAny: read cluster state
  return (ep.state as any).serviceArea.supportedAreas.map(
    (a: { areaId: number }) => a.areaId,
  );
}

async function until(cond: () => boolean, ms = 5000) {
  const start = Date.now();
  for (;;) {
    try {
      if (cond()) return;
    } catch {}
    if (Date.now() - start >= ms) return;
    await new Promise((r) => setTimeout(r, 25));
  }
}

// The new endpoint is in the tree before it is ready, a teardown in between
// fails the running refresh.
async function rebuildDone(
  manager: BridgeEndpointManager,
  cond: () => boolean,
) {
  await until(cond);
  // biome-ignore lint/suspicious/noExplicitAny: reach the retry flag
  await until(() => !(manager as any).mappingSync.retryPending);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hamh-bemvac-"));
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const m of managers.splice(0)) {
    await m.dispose().catch(() => {});
  }
  for (const s of servers.splice(0)) {
    await s.close().catch(() => {});
  }
  rmSync(dir, { recursive: true, force: true });
});

describe("vacuum rooms rebuild", () => {
  it("rebuilds a vacuum mounted unavailable once its rooms arrive", async () => {
    const ha = makeHa("unavailable", false);
    const { manager } = await buildManager(ha);
    await manager.refreshDevices();
    const first = vacuumEndpoint(manager);
    expect(areaIds(first)).toEqual([1]);

    // biome-ignore lint/suspicious/noExplicitAny: drive the private hook
    (manager as any).observingRequested = true;
    vi.spyOn(manager, "startObserving").mockResolvedValue(undefined);
    const refresh = vi.spyOn(manager, "refreshDevices");

    ha.states[VACUUM] = vacuumState("docked", true);
    await manager.updateStates(ha.states, new Set([VACUUM]));
    await rebuildDone(manager, () => vacuumEndpoint(manager) !== first);

    const rebuilt = vacuumEndpoint(manager);
    expect(rebuilt).not.toBe(first);
    // same endpoint id so matter.js keeps the persisted number (#404)
    expect(rebuilt.id).toBe(first.id);
    expect(areaIds(rebuilt)).toEqual([6, 9, 12]);
    expect(refresh).toHaveBeenCalledTimes(1);

    // a later plain state change rebuilds nothing
    ha.states[VACUUM] = vacuumState("cleaning", true);
    await manager.updateStates(ha.states, new Set([VACUUM]));
    await new Promise((r) => setTimeout(r, 50));
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(vacuumEndpoint(manager)).toBe(rebuilt);
  });

  it("a vacuum with rooms that goes unavailable and returns is not rebuilt", async () => {
    const ha = makeHa("docked", true);
    const { manager, registry } = await buildManager(ha);
    await manager.refreshDevices();
    const first = vacuumEndpoint(manager);
    expect(areaIds(first)).toEqual([6, 9, 12]);

    // biome-ignore lint/suspicious/noExplicitAny: drive the private hook
    (manager as any).observingRequested = true;
    vi.spyOn(manager, "startObserving").mockResolvedValue(undefined);
    const refresh = vi.spyOn(manager, "refreshDevices");

    ha.states[VACUUM] = vacuumState("unavailable", false);
    await manager.updateStates(ha.states, new Set([VACUUM]));
    registry.refresh();
    await manager.refreshDevices();
    expect(vacuumEndpoint(manager)).toBe(first);

    ha.states[VACUUM] = vacuumState("docked", true);
    await manager.updateStates(ha.states, new Set([VACUUM]));
    registry.refresh();
    await manager.refreshDevices();
    await new Promise((r) => setTimeout(r, 50));
    expect(vacuumEndpoint(manager)).toBe(first);
    // only the two direct calls above, no scheduled retry
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  // #604: Valetudo keeps the rooms in a sensor of their own
  it.each([
    ["the vacuum", [VACUUM, SEGMENTS]],
    ["the sensor", [SEGMENTS, VACUUM]],
  ])("rebuilds a Valetudo vacuum once, %s comes back first", async (_n, order) => {
    const ha = makeValetudo();
    const { manager, registry } = await buildManager(ha);
    await manager.refreshDevices();
    const first = vacuumEndpoint(manager);
    const number = first.number;
    expect(areaIds(first)).toEqual([1]);
    // biome-ignore lint/suspicious/noExplicitAny: drive the private hook
    (manager as any).observingRequested = true;
    vi.spyOn(manager, "startObserving").mockResolvedValue(undefined);
    const refresh = vi.spyOn(manager, "refreshDevices");
    const live: FakeHa["states"] = {
      [VACUUM]: vacuumState("docked", false),
      [SEGMENTS]: segmentsState("2", { "3": "Kitchen", "7": "Bath" }),
    };
    for (const id of order) {
      expect(refresh).not.toHaveBeenCalled();
      ha.states = { ...ha.states, [id]: live[id] };
      await manager.updateStates(ha.states, new Set([id]));
      await new Promise((r) => setTimeout(r, 50));
    }
    await rebuildDone(manager, () => vacuumEndpoint(manager) !== first);
    const rebuilt = vacuumEndpoint(manager);
    expect(areaIds(rebuilt)).toEqual([3, 7]);
    expect(rebuilt.id).toBe(first.id);
    expect(rebuilt.number).toBe(number);

    // the next Home Assistant restart leaves it alone
    ha.states = makeValetudo().states;
    await manager.updateStates(ha.states, new Set(order));
    registry.refresh();
    await manager.refreshDevices();
    ha.states = { ...live };
    await manager.updateStates(ha.states, new Set(order));
    registry.refresh();
    await manager.refreshDevices();
    await new Promise((r) => setTimeout(r, 50));
    expect(vacuumEndpoint(manager)).toBe(rebuilt);
    // the one retry and the two direct calls above
    expect(refresh).toHaveBeenCalledTimes(3);
  });

  // The rooms were only resolved for a flat vacuum, a grouped one never had any.
  it.each([
    false,
    true,
  ])("gives a grouped Valetudo vacuum its rooms and switches (merged %s)", async (composedPrimaryOnParent) => {
    const EXTRA = "sensor.robot_extra";
    const ha = makeValetudo();
    ha.entities[EXTRA] = { entity_id: EXTRA, device_id: "robo" };
    ha.states[EXTRA] = {
      entity_id: EXTRA,
      state: "20",
      attributes: { device_class: "temperature", unit_of_measurement: "°C" },
    };
    const { manager, registry } = await buildManager(
      ha,
      {
        entityId: VACUUM,
        vacuumRoomSwitches: true,
        composedEntities: [{ entityId: EXTRA }],
      },
      { autoComposedDevices: true, composedPrimaryOnParent },
    );
    // the endpoint the vacuum clusters sit on
    const robot = () => {
      const parent = vacuumEndpoint(manager);
      return composedPrimaryOnParent
        ? parent
        : ([...parent.parts][0] as unknown as EntityEndpoint);
    };
    const switchParts = () =>
      [...manager.root.parts].filter((p) => /_roomsw_/.test(p.id));
    const switches = () => switchParts().map((p) => p.id);
    await manager.refreshDevices();
    const first = vacuumEndpoint(manager);
    expect([...first.parts].length).toBe(composedPrimaryOnParent ? 1 : 2);
    expect(areaIds(robot())).toEqual([1]);
    // biome-ignore lint/suspicious/noExplicitAny: drive the private hook
    (manager as any).observingRequested = true;
    vi.spyOn(manager, "startObserving").mockResolvedValue(undefined);

    ha.states = {
      ...ha.states,
      [VACUUM]: vacuumState("docked", false),
      [SEGMENTS]: segmentsState("2", { "3": "Kitchen", "7": "Bath" }),
    };
    await manager.updateStates(ha.states, new Set([VACUUM, SEGMENTS]));
    await rebuildDone(manager, () => switches().length === 2);
    const rebuilt = vacuumEndpoint(manager);
    expect(rebuilt).not.toBe(first);
    expect(rebuilt.number).toBe(first.number);
    expect(areaIds(robot())).toEqual([3, 7]);
    expect(switches()).toEqual([
      expect.stringMatching(/_roomsw_3$/),
      expect.stringMatching(/_roomsw_7$/),
    ]);
    expect(robot()).toHaveProperty("vacuumEffective.state.attributes.rooms");

    // the next state keeps the rooms and the switches, an outage too
    const mounted = switchParts();
    for (const state of ["cleaning", "unavailable", "docked"]) {
      ha.states = { ...ha.states, [VACUUM]: vacuumState(state, false) };
      await manager.updateStates(ha.states, new Set([VACUUM]));
      registry.refresh();
      await manager.refreshDevices();
      expect(vacuumEndpoint(manager)).toBe(rebuilt);
      expect(switchParts()).toEqual(mounted);
      expect(areaIds(robot())).toEqual([3, 7]);
      // room modes are looked up in the live attributes
      await vi.waitFor(() =>
        expect(
          robot().stateOf(HomeAssistantEntityBehavior).entity.state,
        ).toMatchObject({ state, attributes: { rooms: { 3: "Kitchen" } } }),
      );
    }
  });

  // roborock.get_maps is empty until the integration is up
  it.each([
    false,
    true,
  ])("asks a Roborock vacuum for its rooms again (grouped %s)", async (grouped) => {
    const FAULT = "sensor.robot_error";
    const JOB = "binary_sensor.robot_cleaning";
    const ha = makeHa("unavailable", false);
    ha.devices.robo = { id: "robo", name: "Robot" };
    const add = (id: string, translation_key?: string) => {
      ha.entities[id] = {
        entity_id: id,
        device_id: "robo",
        platform: "roborock",
        translation_key,
      };
      ha.states[id] ??= { entity_id: id, state: "unavailable", attributes: {} };
    };
    add(VACUUM);
    add(FAULT, "vacuum_error");
    add(JOB, "in_cleaning");
    const answer = (rooms: object) => ({
      response: { [VACUUM]: { maps: [{ rooms }] } },
    });
    const maps = vi.fn(async () => answer({}));
    const { manager, registry } = await buildManager(
      ha,
      grouped
        ? { entityId: VACUUM, composedEntities: [{ entityId: JOB }] }
        : undefined,
      { autoComposedDevices: true },
      maps,
    );
    const robot = () => {
      const parent = vacuumEndpoint(manager);
      return grouped
        ? ([...parent.parts][0] as unknown as EntityEndpoint)
        : parent;
    };
    await manager.refreshDevices();
    const first = vacuumEndpoint(manager);
    expect(areaIds(robot())).toEqual([1]);
    // biome-ignore lint/suspicious/noExplicitAny: drive the private hook
    (manager as any).observingRequested = true;
    vi.spyOn(manager, "startObserving").mockResolvedValue(undefined);

    // the call of the rebuild itself fails
    maps.mockRejectedValue(new Error("timeout"));
    maps.mockResolvedValueOnce(answer({ 16: "Kitchen", 17: "Office" }));
    const push = async (state: string) => {
      ha.states = { ...ha.states, [VACUUM]: vacuumState(state, false) };
      await manager.updateStates(ha.states, new Set([VACUUM]));
      registry.refresh();
    };
    await push("docked");
    await rebuildDone(manager, () => areaIds(robot()).length === 2);
    const rebuilt = vacuumEndpoint(manager);
    expect(areaIds(robot())).toEqual([16, 17]);
    expect(rebuilt.number).toBe(first.number);
    expect(rebuilt).toHaveProperty(
      "vacuumEffective.mapping.faultEntity",
      FAULT,
    );
    expect(rebuilt).toHaveProperty(
      "vacuumEffective.mapping.cleaningJobEntity",
      JOB,
    );

    const calls = maps.mock.calls.length;
    for (const state of ["cleaning", "docked"]) {
      await push(state);
      await manager.refreshDevices();
    }
    expect(maps).toHaveBeenCalledTimes(calls);
    expect(vacuumEndpoint(manager)).toBe(rebuilt);
  });

  // A rebuild ends the running job, and in an outage it costs the rooms.
  it("rebuilds for a grouped entity only while the vacuum rests", async () => {
    const LIGHT = "light.robot";
    const ha = makeValetudo();
    ha.states[VACUUM] = vacuumState("docked", false);
    ha.states[SEGMENTS] = segmentsState("2", { "3": "Kitchen", "7": "Bath" });
    ha.entities[LIGHT] = { entity_id: LIGHT, device_id: "robo" };
    const light = (modes: string[]) => ({
      entity_id: LIGHT,
      state: "on",
      attributes: { supported_color_modes: modes },
    });
    ha.states[LIGHT] = light(["onoff"]);
    const { manager, registry } = await buildManager(
      ha,
      { entityId: VACUUM, composedEntities: [{ entityId: LIGHT }] },
      { autoComposedDevices: true, composedPrimaryOnParent: true },
    );
    await manager.refreshDevices();
    const first = vacuumEndpoint(manager);
    // biome-ignore lint/suspicious/noExplicitAny: drive the private hook
    (manager as any).observingRequested = true;
    vi.spyOn(manager, "startObserving").mockResolvedValue(undefined);
    const push = async (states: FakeHa["states"]) => {
      ha.states = { ...ha.states, ...states };
      await manager.updateStates(ha.states, new Set(Object.keys(states)));
      await new Promise((r) => setTimeout(r, 50));
    };

    await push({ [VACUUM]: vacuumState("cleaning", false) });
    await push({ [LIGHT]: light(["brightness"]) });
    await push({
      [VACUUM]: vacuumState("unavailable", false),
      [SEGMENTS]: segmentsState("unavailable"),
    });
    registry.refresh();
    await manager.refreshDevices();
    expect(vacuumEndpoint(manager)).toBe(first);

    await push({
      [VACUUM]: vacuumState("docked", false),
      [SEGMENTS]: segmentsState("2", { "3": "Kitchen", "7": "Bath" }),
    });
    await rebuildDone(manager, () => vacuumEndpoint(manager) !== first);
    const rebuilt = vacuumEndpoint(manager);
    expect(rebuilt.number).toBe(first.number);
    expect(areaIds(rebuilt)).toEqual([3, 7]);
    expect([...rebuilt.parts][0].type.behaviors).toHaveProperty("levelControl");
  });
});
