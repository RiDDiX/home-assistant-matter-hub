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
import { BridgeDataProvider } from "../../../../services/bridges/bridge-data-provider.js";
import { BridgeEndpointManager } from "../../../../services/bridges/bridge-endpoint-manager.js";
import { BridgeRegistry } from "../../../../services/bridges/bridge-registry.js";
import { EntityIsolationService } from "../../../../services/bridges/entity-isolation-service.js";
import { EntityStateProvider } from "../../../../services/bridges/entity-state-provider.js";
import {
  type HomeAssistantAction,
  HomeAssistantActions,
} from "../../../../services/home-assistant/home-assistant-actions.js";
import type { EntityIdentityStorage } from "../../../../services/storage/entity-identity-storage.js";
import type { EntityMappingStorage } from "../../../../services/storage/entity-mapping-storage.js";
import { endpointToJson } from "../../../../utils/json/endpoint-to-json.js";
import { HomeAssistantEntityBehavior } from "../../../behaviors/home-assistant-entity-behavior.js";
import type { EntityEndpoint } from "../../entity-endpoint.js";
import { VacuumAreaSwitchEndpoint } from "./vacuum-area-switch.js";

// #355 / HARD RULE #419: opt-in per-area room switches. A vacuum with the
// vacuumRoomSwitches flag mounts the vacuum plus one momentary OnOffPlugInUnit
// sibling per service area under stable derived ids. Turning a switch on
// dispatches the right HA action for that area and auto-resets; without the flag
// only the vacuum mounts (its id/number untouched); flipping the flag off later
// removes only the switches.

const VACUUM = "vacuum.robot";
const ROOMS = { "16": "Kitchen", "17": "Bedroom" };
const VALETUDO = "vacuum.valetudo_bot";

// --- minimal in-memory storages (shape mirrors stable-identity.test.ts) ---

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
  private m = new Map<string, Map<string, EntityMappingConfig>>();
  put(b: string, cfg: EntityMappingConfig) {
    let bm = this.m.get(b);
    if (!bm) {
      bm = new Map();
      this.m.set(b, bm);
    }
    bm.set(cfg.entityId, cfg);
  }
  remove(b: string, e: string) {
    this.m.get(b)?.delete(e);
  }
  getMapping(b: string, e: string) {
    return this.m.get(b)?.get(e);
  }
  getMappingsForBridge(b: string) {
    return [...(this.m.get(b)?.values() ?? [])];
  }
  markMappingMissing() {}
  clearMappingMissing() {}
  async deleteMapping(b: string, e: string) {
    this.m.get(b)?.delete(e);
  }
  async deleteBridgeMappings(b: string) {
    this.m.delete(b);
  }
}

function asIdentity(s: FakeIdentityStorage) {
  return s as unknown as EntityIdentityStorage;
}
function asMapping(s: FakeMappingStorage) {
  return s as unknown as EntityMappingStorage;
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
  snapshotGeneration?: number;
  markRefreshIncomplete: () => void;
}

function makeHa(): FakeHa {
  const ha: FakeHa = {
    entities: {},
    states: {},
    devices: {},
    areas: new Map(),
    labels: [],
    markRefreshIncomplete: () => {},
  };
  // No device_id: keeps LegacyEndpoint on the plain vacuum path (no auto
  // battery/select/clean_area detection), rooms come straight from attributes.
  ha.entities[VACUUM] = { entity_id: VACUUM };
  ha.states[VACUUM] = {
    entity_id: VACUUM,
    state: "docked",
    attributes: {
      friendly_name: "Robot",
      supported_features: 4,
      rooms: ROOMS,
    },
    context: { id: "ctx" },
    last_changed: "2026-01-01T00:00:00",
    last_updated: "2026-01-01T00:00:00",
  };
  return ha;
}

function makeValetudoHa(): FakeHa {
  const ha: FakeHa = {
    entities: {},
    states: {},
    devices: {},
    areas: new Map(),
    labels: [],
    markRefreshIncomplete: () => {},
  };
  // Valetudo shape: the vacuum entity has no rooms of its own, the segments
  // live on a sensor of the same device and get injected at creation time.
  ha.entities[VALETUDO] = { entity_id: VALETUDO, device_id: "valetudo-dev" };
  ha.entities["sensor.valetudo_bot_map_segments"] = {
    entity_id: "sensor.valetudo_bot_map_segments",
    device_id: "valetudo-dev",
  };
  ha.devices["valetudo-dev"] = { id: "valetudo-dev", name: "Valetudo Bot" };
  ha.states[VALETUDO] = {
    entity_id: VALETUDO,
    state: "docked",
    attributes: {
      friendly_name: "Valetudo Bot",
      supported_features: 4,
    },
    context: { id: "ctx" },
    last_changed: "2026-01-01T00:00:00",
    last_updated: "2026-01-01T00:00:00",
  };
  ha.states["sensor.valetudo_bot_map_segments"] = {
    entity_id: "sensor.valetudo_bot_map_segments",
    state: "2",
    attributes: { "1": "Kitchen", "2": "Bedroom" },
    context: { id: "ctx" },
    last_changed: "2026-01-01T00:00:00",
    last_updated: "2026-01-01T00:00:00",
  };
  return ha;
}

// Injected-rooms vacuum WITHOUT the valetudo entity prefix: the dispatch
// depends on the rooms attribute, which only the creation-time effective
// snapshot carries. Raw HA state never has rooms.
const SEG = "vacuum.robo_seg";

function makeSegHa(): FakeHa {
  const ha: FakeHa = {
    entities: {},
    states: {},
    devices: {},
    areas: new Map(),
    labels: [],
    markRefreshIncomplete: () => {},
  };
  ha.entities[SEG] = { entity_id: SEG, device_id: "seg-dev" };
  ha.entities["sensor.robo_seg_map_segments"] = {
    entity_id: "sensor.robo_seg_map_segments",
    device_id: "seg-dev",
  };
  ha.devices["seg-dev"] = { id: "seg-dev", name: "Robo Seg" };
  ha.states[SEG] = {
    entity_id: SEG,
    state: "docked",
    attributes: {
      friendly_name: "Robo Seg",
      supported_features: 4,
    },
    context: { id: "ctx" },
    last_changed: "2026-01-01T00:00:00",
    last_updated: "2026-01-01T00:00:00",
  };
  ha.states["sensor.robo_seg_map_segments"] = {
    entity_id: "sensor.robo_seg_map_segments",
    state: "2",
    attributes: { "16": "Kitchen", "17": "Bedroom" },
    context: { id: "ctx" },
    last_changed: "2026-01-01T00:00:00",
    last_updated: "2026-01-01T00:00:00",
  };
  return ha;
}

let lastLogger: {
  info: ReturnType<typeof vi.fn>;
  warn: ReturnType<typeof vi.fn>;
  error: ReturnType<typeof vi.fn>;
  debug: ReturnType<typeof vi.fn>;
};

function fakeLogger(): Logger {
  lastLogger = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  };
  return lastLogger as unknown as Logger;
}

let dir: string;
let seq = 0;
let calls: HomeAssistantAction[];
// entities behind the mapping, none unless a test sets them
let mappedStates: Record<string, unknown>;
const servers: ServerNode[] = [];
const managers: BridgeEndpointManager[] = [];

function makeEnv(provider: BridgeDataProvider): Environment {
  const env = new Environment("test", Environment.default);
  env.get(VariableService).set("storage.path", dir);
  env.set(BridgeDataProvider, provider);
  env.set(HomeAssistantActions, {
    call(action: HomeAssistantAction) {
      calls.push(action);
    },
    fireEvent() {},
    // biome-ignore lint/suspicious/noExplicitAny: test stub
  } as any);
  env.set(EntityStateProvider, {
    getState: (id: string) => mappedStates[id],
    getNumericState: () => null,
    getBatteryPercent: () => null,
    // biome-ignore lint/suspicious/noExplicitAny: test stub
  } as any);
  return env;
}

function makeProvider(
  flags: Record<string, unknown>,
  bridgeId = "bridge-355",
): BridgeDataProvider {
  return new BridgeDataProvider({
    id: bridgeId,
    name: "b",
    port: 0,
    filter: {
      include: [{ type: HomeAssistantMatcherType.Pattern, value: "vacuum.*" }],
      exclude: [],
      includeMode: "any",
    },
    featureFlags: flags,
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
  mapping: FakeMappingStorage,
  bridgeId = "bridge-355",
): Promise<BridgeEndpointManager> {
  const provider = makeProvider({}, bridgeId);
  const env = makeEnv(provider);
  const server = await ServerNode.create({
    // biome-ignore lint/suspicious/noExplicitAny: env valid at runtime
    environment: env as any,
    id: `rs355-node-${seq++}`,
    network: { port: 0 },
    commissioning: { passcode: 20202021, discriminator: 3840 },
    basicInformation: { vendorId: VendorId(0xfff1), productId: 0x8000 },
  });
  servers.push(server);
  // biome-ignore lint/suspicious/noExplicitAny: minimal registry stub
  const registry = new BridgeRegistry(ha as any, provider);
  const manager = new BridgeEndpointManager(
    // biome-ignore lint/suspicious/noExplicitAny: client only used for observing
    { connection: {}, haRunning: true, runningSince: 0 } as any,
    registry,
    asMapping(mapping),
    asIdentity(new FakeIdentityStorage()),
    provider.id,
    fakeLogger(),
  );
  managers.push(manager);
  await server.add(manager.root);
  return manager;
}

function entityEndpoints(manager: BridgeEndpointManager): EntityEndpoint[] {
  return manager.root.parts.map((p) => p as EntityEndpoint);
}

function switchEndpoints(
  manager: BridgeEndpointManager,
): VacuumAreaSwitchEndpoint[] {
  return entityEndpoints(manager).filter(
    (p): p is VacuumAreaSwitchEndpoint => p instanceof VacuumAreaSwitchEndpoint,
  );
}

function vacuumEndpoint(
  manager: BridgeEndpointManager,
  entityId = VACUUM,
): EntityEndpoint {
  const ep = entityEndpoints(manager).find(
    (p) => !(p instanceof VacuumAreaSwitchEndpoint) && p.entityId === entityId,
  );
  if (!ep) throw new Error("vacuum endpoint not mounted");
  return ep;
}

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hamh-rs355-"));
  calls = [];
  mappedStates = {};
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

describe("vacuum room switches (#355)", () => {
  it("flag on: mounts the vacuum plus one switch per area with stable ids and names", async () => {
    const mapping = new FakeMappingStorage();
    mapping.put("bridge-355", {
      entityId: VACUUM,
      vacuumRoomSwitches: true,
    });
    const manager = await buildManager(makeHa(), mapping);
    await manager.refreshDevices();

    const vacuum = vacuumEndpoint(manager);
    expect(vacuum.id).toBe("vacuum_robot");

    const switches = switchEndpoints(manager);
    expect(switches.map((s) => s.id).sort()).toEqual([
      "vacuum_robot_roomsw_16",
      "vacuum_robot_roomsw_17",
    ]);
    const names = new Map<string, string>();
    const lighting: boolean[] = [];
    for (const sw of switches) {
      await sw.construction.ready;
      await sw.act((agent) => {
        names.set(
          sw.id,
          // biome-ignore lint/suspicious/noExplicitAny: read basic info state
          (agent as any).bridgedDeviceBasicInformation.state.nodeLabel,
        );
        // biome-ignore lint/suspicious/noExplicitAny: read runtime state
        lighting.push((agent as any).onOff.state.featureMap.lighting);
      });
    }
    expect(names.get("vacuum_robot_roomsw_16")).toBe("Kitchen");
    expect(names.get("vacuum_robot_roomsw_17")).toBe("Bedroom");
    // OnOffPlugInUnit requires the OnOff Lighting feature.
    expect(lighting).toEqual([true, true]);
  });

  it("turning a switch on dispatches the area's clean action and auto-resets", async () => {
    const mapping = new FakeMappingStorage();
    mapping.put("bridge-355", {
      entityId: VACUUM,
      vacuumRoomSwitches: true,
    });
    const manager = await buildManager(makeHa(), mapping);
    await manager.refreshDevices();

    const kitchen = switchEndpoints(manager).find(
      (s) => s.id === "vacuum_robot_roomsw_16",
    )!;
    await kitchen.construction.ready;

    let onOffImmediately: boolean | undefined;
    await kitchen.act((agent) => {
      // biome-ignore lint/suspicious/noExplicitAny: drive the cluster
      const a = agent as any;
      a.onOff.on();
      onOffImmediately = a.onOff.state.onOff;
    });
    // Momentary flip: on immediately, then auto-reset off (script pattern).
    expect(onOffImmediately).toBe(true);

    // Roborock rooms dict -> app_segment_clean for the single selected segment,
    // targeted at the vacuum entity.
    expect(calls).toEqual([
      {
        action: "vacuum.send_command",
        data: { command: "app_segment_clean", params: [16] },
      },
    ]);

    await delay(1200);
    let onOffLater: boolean | undefined;
    await kitchen.act((agent) => {
      // biome-ignore lint/suspicious/noExplicitAny: read state
      onOffLater = (agent as any).onOff.state.onOff;
    });
    expect(onOffLater).toBe(false);
  });

  it("a room the vacuum cannot clean fails the command and stays off (#568)", async () => {
    const ha = makeHa();
    // two maps and no select.robot_selected_map: the segment id would run
    // on whichever map is active
    ha.states[VACUUM].attributes.rooms = {
      Ground: [{ id: 1, name: "Kitchen" }],
      Upper: [{ id: 1, name: "Bedroom" }],
    };
    const mapping = new FakeMappingStorage();
    mapping.put("bridge-355", { entityId: VACUUM, vacuumRoomSwitches: true });
    const manager = await buildManager(ha, mapping);
    await manager.refreshDevices();

    const kitchen = switchEndpoints(manager).find((s) => s.areaId === 1);
    expect(kitchen).toBeDefined();
    await kitchen!.construction.ready;

    // act throws synchronously here, the async wrapper makes it a rejection
    await expect(
      (async () =>
        kitchen!.act((agent) => {
          // biome-ignore lint/suspicious/noExplicitAny: drive the cluster
          (agent as any).onOff.on();
        }))(),
    ).rejects.toThrow("Kitchen cannot be cleaned right now");
    expect(calls).toEqual([]);

    let onOff: boolean | undefined;
    await kitchen!.act((agent) => {
      // biome-ignore lint/suspicious/noExplicitAny: read state
      onOff = (agent as any).onOff.state.onOff;
    });
    expect(onOff).toBe(false);
  });

  describe("readiness (#595)", () => {
    const READY = "sensor.robot_ready";

    async function kitchenSwitch(readiness: string, mapped: boolean) {
      mappedStates[READY] = {
        entity_id: READY,
        state: readiness,
        attributes: {},
        last_changed: "2026-01-01T00:00:00",
      };
      const ha = makeHa();
      const mapping = new FakeMappingStorage();
      mapping.put("bridge-355", {
        entityId: VACUUM,
        vacuumRoomSwitches: true,
        ...(mapped ? { readinessEntity: READY } : {}),
      });
      const manager = await buildManager(ha, mapping);
      await manager.refreshDevices();
      const kitchen = switchEndpoints(manager).find((s) => s.areaId === 16)!;
      await kitchen.construction.ready;
      return {
        turnOn: async () =>
          kitchen.act((agent) => {
            // biome-ignore lint/suspicious/noExplicitAny: drive the cluster
            (agent as any).onOff.on();
          }),
        // biome-ignore lint/suspicious/noExplicitAny: read cluster state
        isOn: () => (kitchen.state as any).onOff.onOff,
        vacuumState: (state: string) =>
          kitchen.updateStates({
            [VACUUM]: { ...ha.states[VACUUM], state },
          }),
      };
    }

    it("fails with the reason while the robot cannot start", async () => {
      const kitchen = await kitchenSwitch("bin_full", true);
      await expect(kitchen.turnOn()).rejects.toThrow("bin full");
      expect(calls).toEqual([]);
      expect(kitchen.isOn()).toBe(false);
    });

    it("goes by what the vacuum does now", async () => {
      const kitchen = await kitchenSwitch("ready", true);
      await kitchen.vacuumState("returning");
      await expect(kitchen.turnOn()).rejects.toThrow("Vacuum is returning");
      expect(calls).toEqual([]);

      await kitchen.vacuumState("docked");
      await kitchen.turnOn();
      expect(calls).toHaveLength(1);
    });

    it("starts as before without a readiness sensor", async () => {
      const kitchen = await kitchenSwitch("bin_full", false);
      await kitchen.vacuumState("returning");
      await kitchen.turnOn();
      expect(calls).toHaveLength(1);
    });
  });

  it("without the flag: only the vacuum mounts, no switches", async () => {
    const mapping = new FakeMappingStorage();
    // no mapping entry at all
    const manager = await buildManager(makeHa(), mapping);
    await manager.refreshDevices();

    expect(switchEndpoints(manager)).toHaveLength(0);
    expect(entityEndpoints(manager)).toHaveLength(1);
    expect(vacuumEndpoint(manager).id).toBe("vacuum_robot");
  });

  it("flipping the flag off removes the switches, vacuum id and number unchanged", async () => {
    const mapping = new FakeMappingStorage();
    mapping.put("bridge-355", {
      entityId: VACUUM,
      vacuumRoomSwitches: true,
    });
    const manager = await buildManager(makeHa(), mapping);
    await manager.refreshDevices();

    expect(switchEndpoints(manager)).toHaveLength(2);
    const before = vacuumEndpoint(manager);
    await before.construction.ready;
    const beforeId = before.id;
    const beforeNumber = before.number;

    // Turn the opt-in off; the mapping fingerprint change recreates the vacuum
    // endpoint under the same id (number preserved via close), and the switch
    // reconcile drops the now-orphaned switches.
    mapping.put("bridge-355", {
      entityId: VACUUM,
      vacuumRoomSwitches: false,
    });
    await manager.refreshDevices();

    expect(switchEndpoints(manager)).toHaveLength(0);
    const after = vacuumEndpoint(manager);
    await after.construction.ready;
    expect(after.id).toBe(beforeId);
    expect(after.number).toBe(beforeNumber);
  });

  it("a real entity claiming the synthetic id wins, the switch is skipped with a warn", async () => {
    const ha = makeHa();
    const mapping = new FakeMappingStorage();
    mapping.put("bridge-355", { entityId: VACUUM, vacuumRoomSwitches: true });
    const manager = await buildManager(ha, mapping);
    await manager.refreshDevices();
    expect(switchEndpoints(manager)).toHaveLength(2);

    // A real entity whose derived endpoint id equals the switch's synthetic id.
    const CLAIMANT = "vacuum.robot_roomsw_16";
    ha.entities[CLAIMANT] = { entity_id: CLAIMANT };
    ha.states[CLAIMANT] = {
      entity_id: CLAIMANT,
      state: "docked",
      attributes: { friendly_name: "Claimant", supported_features: 4 },
      context: { id: "ctx" },
      last_changed: "2026-01-01T00:00:00",
      last_updated: "2026-01-01T00:00:00",
    };
    await manager.refreshDevices();

    // Both mount: the entity wins the id, the colliding switch is dropped.
    expect(manager.failedEntities).toEqual([]);
    expect(vacuumEndpoint(manager, CLAIMANT).id).toBe("vacuum_robot_roomsw_16");
    expect(switchEndpoints(manager).map((s) => s.id)).toEqual([
      "vacuum_robot_roomsw_17",
    ]);
    const warned = lastLogger.warn.mock.calls.some(
      (c: unknown[]) =>
        String(c[0]).includes("vacuum_robot_roomsw_16") &&
        String(c[0]).includes(CLAIMANT),
    );
    expect(warned).toBe(true);
  });

  it("isolating the vacuum removes its switches, the recreate brings them back", async () => {
    // isolateFromError parses a 32-hex bridge id from the endpoint path.
    const BID = "ab".repeat(16);
    const mapping = new FakeMappingStorage();
    mapping.put(BID, { entityId: VACUUM, vacuumRoomSwitches: true });
    const manager = await buildManager(makeHa(), mapping, BID);
    await manager.refreshDevices();
    expect(switchEndpoints(manager)).toHaveLength(2);

    const ok = await EntityIsolationService.isolateFromError(
      new Error(`Error initializing part ${BID}.aggregator.vacuum_robot`),
    );
    expect(ok).toBe(true);
    // the record names the HA entity, not the part id the error carried (#589)
    expect(manager.failedEntities).toMatchObject([
      { entityId: VACUUM, name: "Robot" },
    ]);

    // Same pass: the vacuum is gone and so are its switches.
    expect(
      entityEndpoints(manager).filter((e) => e.entityId === VACUUM),
    ).toHaveLength(0);
    expect(switchEndpoints(manager)).toHaveLength(0);

    // The refresh recreates the vacuum under its kept number, which clears
    // the isolation record, so the reconcile mounts the switches again.
    await manager.refreshDevices();
    expect(switchEndpoints(manager)).toHaveLength(2);
    expect(manager.failedEntities).toHaveLength(0);
  });

  it("room switches keep their label in the devices JSON (#580)", async () => {
    const mapping = new FakeMappingStorage();
    mapping.put("bridge-355", { entityId: VACUUM, vacuumRoomSwitches: true });
    const manager = await buildManager(makeHa(), mapping);
    await manager.refreshDevices();

    const json = endpointToJson(manager.root, undefined, (entityId) => ({
      name: `${entityId} name`,
      areaName: "Hall",
    }));
    const vacuum = json.parts.find((p) => p.id.local === "vacuum_robot");
    expect(vacuum).toMatchObject({
      entityName: "vacuum.robot name",
      areaName: "Hall",
    });
    const switches = json.parts.filter((p) => p.id.local.includes("_roomsw_"));
    expect(switches).toHaveLength(2);
    for (const sw of switches) {
      expect(sw.entityName).toBeUndefined();
      expect(sw.areaName).toBeUndefined();
    }
    expect(
      switches
        .map(
          (sw) =>
            (
              sw.state as {
                bridgedDeviceBasicInformation: { nodeLabel: string };
              }
            ).bridgedDeviceBasicInformation.nodeLabel,
        )
        .sort(),
    ).toEqual(["Bedroom", "Kitchen"]);
  });

  it("switches advertise their own serial, never the vacuum's", async () => {
    const mapping = new FakeMappingStorage();
    mapping.put("bridge-355", {
      entityId: VACUUM,
      vacuumRoomSwitches: true,
      customSerialNumber: "ABC",
    });
    const manager = await buildManager(makeHa(), mapping);
    await manager.refreshDevices();

    const serials: string[] = [];
    for (const ep of [vacuumEndpoint(manager), ...switchEndpoints(manager)]) {
      await ep.construction.ready;
      await ep.act((agent) => {
        serials.push(
          // biome-ignore lint/suspicious/noExplicitAny: read basic info state
          (agent as any).bridgedDeviceBasicInformation.state.serialNumber,
        );
      });
    }
    expect(serials).toHaveLength(3);
    expect(serials[0]).toBe("ABC");
    expect(new Set(serials).size).toBe(3);
  });

  it("valetudo: switches mirror the effective areas the cluster was built from", async () => {
    const mapping = new FakeMappingStorage();
    mapping.put("bridge-355", {
      entityId: VALETUDO,
      vacuumRoomSwitches: true,
    });
    const manager = await buildManager(makeValetudoHa(), mapping);
    await manager.refreshDevices();

    // The vacuum's ServiceArea cluster sees the injected map segments.
    const vacuum = vacuumEndpoint(manager, VALETUDO);
    await vacuum.construction.ready;
    let clusterAreaIds: number[] = [];
    await vacuum.act((agent) => {
      // biome-ignore lint/suspicious/noExplicitAny: read cluster state
      clusterAreaIds = (agent as any).serviceArea.state.supportedAreas.map(
        // biome-ignore lint/suspicious/noExplicitAny: read cluster state
        (a: any) => a.areaId,
      );
    });
    expect([...clusterAreaIds].sort()).toEqual([1, 2]);

    // The switches must enumerate the exact same id space, not the raw state.
    const switches = switchEndpoints(manager);
    expect(switches.map((s) => s.areaId).sort()).toEqual([1, 2]);

    // Toggling dispatches the same Valetudo mqtt action the cluster path uses.
    const kitchen = switches.find((s) => s.areaId === 1)!;
    await kitchen.construction.ready;
    await kitchen.act((agent) => {
      // biome-ignore lint/suspicious/noExplicitAny: drive the cluster
      (agent as any).onOff.on();
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].action).toBe("mqtt.publish");
    const data = calls[0].data as { topic: string; payload: string };
    expect(data.topic).toBe("valetudo/bot/MapSegmentationCapability/clean/set");
    expect(JSON.parse(data.payload).segment_ids).toEqual(["1"]);

    // Drain the momentary auto-reset timer before teardown.
    await delay(1200);
  });

  it("switch dispatch survives a raw HA update that lacks the injected rooms", async () => {
    const ha = makeSegHa();
    const mapping = new FakeMappingStorage();
    mapping.put("bridge-355", { entityId: SEG, vacuumRoomSwitches: true });
    const manager = await buildManager(ha, mapping);
    await manager.refreshDevices();

    const kitchen = switchEndpoints(manager).find((s) => s.areaId === 16);
    expect(kitchen).toBeDefined();
    await kitchen!.construction.ready;

    // Raw HA update: the entity itself never carries the injected rooms.
    await kitchen!.updateStates({
      [SEG]: {
        ...ha.states[SEG],
        state: "cleaning",
        last_updated: "2026-01-01T00:01:00",
      },
    });

    await kitchen!.act((agent) => {
      // biome-ignore lint/suspicious/noExplicitAny: drive the cluster
      (agent as any).onOff.on();
    });
    expect(calls).toEqual([
      {
        action: "vacuum.send_command",
        data: { command: "app_segment_clean", params: [16] },
      },
    ]);

    // Drain the momentary auto-reset timer before teardown.
    await delay(1200);
  });

  it("a switch goes unreachable once when HA removes the vacuum and recovers", async () => {
    const ha = makeHa();
    const mapping = new FakeMappingStorage();
    mapping.put("bridge-355", { entityId: VACUUM, vacuumRoomSwitches: true });
    const manager = await buildManager(ha, mapping);
    await manager.refreshDevices();
    const kitchen = switchEndpoints(manager).find((s) => s.areaId === 16)!;
    await kitchen.construction.ready;
    const push = async (states: typeof ha.states) => {
      await kitchen.updateStates(states);
      await delay(50);
      // biome-ignore lint/suspicious/noExplicitAny: read cluster state
      return (kitchen.state as any).bridgedDeviceBasicInformation.reachable;
    };
    const stamp = () =>
      kitchen.stateOf(HomeAssistantEntityBehavior).entity.state.last_updated;

    // HA has not reported the vacuum yet
    expect(await push({})).toBe(true);
    expect(await push(ha.states)).toBe(true);
    expect(await push({})).toBe(false);
    const removedAt = stamp();
    expect(await push({})).toBe(false);
    expect(stamp()).toBe(removedAt);
    expect(await push(ha.states)).toBe(true);
  });

  it("vacuum selectAreas/start dispatch survives a raw HA update too", async () => {
    const ha = makeSegHa();
    const mapping = new FakeMappingStorage();
    mapping.put("bridge-355", { entityId: SEG, vacuumRoomSwitches: true });
    const manager = await buildManager(ha, mapping);
    await manager.refreshDevices();

    const vacuum = vacuumEndpoint(manager, SEG);
    await vacuum.construction.ready;

    await vacuum.updateStates({
      [SEG]: {
        ...ha.states[SEG],
        last_updated: "2026-01-01T00:01:00",
      },
    });
    // Flush the endpoint's 50ms update debounce.
    await delay(120);

    await vacuum.act((agent) => {
      // biome-ignore lint/suspicious/noExplicitAny: drive the clusters
      const a = agent as any;
      a.serviceArea.state.selectedAreas = [16];
      a.rvcRunMode.changeToMode({ newMode: 1 });
    });
    expect(calls).toEqual([
      {
        action: "vacuum.send_command",
        data: { command: "app_segment_clean", params: [16] },
      },
    ]);
  });

  it("custom areas on two maps mount with maps, floors and unique mode labels (#506)", async () => {
    const mapping = new FakeMappingStorage();
    mapping.put("bridge-355", {
      entityId: VACUUM,
      customServiceAreas: [
        {
          name: "Bath",
          service: "script.bath_down",
          mapName: "Ground",
          floorNumber: 0,
        },
        {
          name: "Bath",
          service: "script.bath_up",
          mapName: "Upstairs",
          floorNumber: 1,
        },
      ],
    });
    const manager = await buildManager(makeHa(), mapping);
    await manager.refreshDevices();
    expect(manager.failedEntities).toEqual([]);

    const vacuum = vacuumEndpoint(manager);
    await vacuum.construction.ready;
    // biome-ignore lint/suspicious/noExplicitAny: read cluster state
    let state: any;
    await vacuum.act((agent) => {
      // biome-ignore lint/suspicious/noExplicitAny: read cluster state
      const a = agent as any;
      state = {
        maps: a.serviceArea.state.supportedMaps,
        mapsFeature: a.serviceArea.features.maps,
        areas: a.serviceArea.state.supportedAreas.map(
          // biome-ignore lint/suspicious/noExplicitAny: read cluster state
          (x: any) => [x.areaId, x.mapId, x.areaInfo.locationInfo.floorNumber],
        ),
        labels: a.rvcRunMode.state.supportedModes.map(
          // biome-ignore lint/suspicious/noExplicitAny: read cluster state
          (m: any) => m.label,
        ),
      };
    });
    expect(state.mapsFeature).toBe(true);
    expect(state.maps).toEqual([
      { mapId: 1, name: "Ground" },
      { mapId: 2, name: "Upstairs" },
    ]);
    expect(state.areas).toEqual([
      [1, 1, 0],
      [2, 2, 1],
    ]);
    expect(state.labels).toEqual([
      "Idle",
      "Cleaning",
      "Bath",
      "Bath (Upstairs)",
    ]);

    // the second Bath runs its own service, by area and by room mode
    calls = [];
    await vacuum.act((agent) => {
      // biome-ignore lint/suspicious/noExplicitAny: drive the clusters
      const a = agent as any;
      a.serviceArea.state.selectedAreas = [2];
      a.rvcRunMode.changeToMode({ newMode: 1 });
    });
    expect(calls).toEqual([{ action: "script.bath_up" }]);

    calls = [];
    await vacuum.act((agent) => {
      // biome-ignore lint/suspicious/noExplicitAny: drive the clusters
      const a = agent as any;
      a.serviceArea.state.selectedAreas = [];
      a.rvcRunMode.changeToMode({ newMode: 102 });
    });
    expect(calls).toEqual([{ action: "script.bath_up" }]);
  });

  it("mapping edit: kept switches pick up the fresh mapping, number preserved", async () => {
    const mapping = new FakeMappingStorage();
    mapping.put("bridge-355", {
      entityId: VACUUM,
      vacuumRoomSwitches: true,
      customServiceAreas: [{ name: "Zone A", service: "script.mow_a" }],
    });
    const manager = await buildManager(makeHa(), mapping);
    await manager.refreshDevices();

    const before = switchEndpoints(manager);
    expect(before.map((s) => s.id)).toEqual(["vacuum_robot_roomsw_1"]);
    await before[0].construction.ready;
    const beforeNumber = before[0].number;

    // Edit the area's service. The vacuum endpoint is recreated for the
    // mapping change, the switch must follow instead of keeping the old one.
    mapping.put("bridge-355", {
      entityId: VACUUM,
      vacuumRoomSwitches: true,
      customServiceAreas: [{ name: "Zone A", service: "script.mow_b" }],
    });
    await manager.refreshDevices();

    const after = switchEndpoints(manager);
    expect(after.map((s) => s.id)).toEqual(["vacuum_robot_roomsw_1"]);
    await after[0].construction.ready;
    expect(after[0].number).toBe(beforeNumber);

    calls = [];
    await after[0].act((agent) => {
      // biome-ignore lint/suspicious/noExplicitAny: drive the cluster
      (agent as any).onOff.on();
    });
    expect(calls).toEqual([{ action: "script.mow_b" }]);

    // Drain the momentary auto-reset timer before teardown.
    await delay(1200);
  });

  // The vacuum is rebuilt (mapping edit) while its state lists fewer rooms,
  // as an unavailable vacuum or one without its room attributes does (#543).
  let rebuilds = 0;
  async function rebuildWithRooms(
    ha: FakeHa,
    mapping: FakeMappingStorage,
    manager: BridgeEndpointManager,
    rooms: Record<string, string>,
    extra: Partial<EntityMappingConfig> = {},
  ) {
    const old = ha.states[VACUUM];
    ha.states[VACUUM] = { ...old, attributes: { ...old.attributes, rooms } };
    mapping.put("bridge-355", {
      entityId: VACUUM,
      vacuumRoomSwitches: true,
      customVendorName: `rebuild ${rebuilds++}`,
      ...extra,
    });
    await manager.refreshDevices();
  }

  const bedroom = (manager: BridgeEndpointManager) =>
    switchEndpoints(manager).find((s) => s.id === "vacuum_robot_roomsw_17");

  it("a room missing for one rebuild keeps its switch and number (#543)", async () => {
    const ha = makeHa();
    const mapping = new FakeMappingStorage();
    mapping.put("bridge-355", { entityId: VACUUM, vacuumRoomSwitches: true });
    const manager = await buildManager(ha, mapping);
    await manager.refreshDevices();
    const before = bedroom(manager)!;
    await before.construction.ready;
    const number = before.number;

    await rebuildWithRooms(ha, mapping, manager, { "16": "Kitchen" });
    expect(bedroom(manager)).toBe(before);

    await rebuildWithRooms(ha, mapping, manager, ROOMS);
    const after = bedroom(manager)!;
    await after.construction.ready;
    expect(after.number).toBe(number);
    // biome-ignore lint/suspicious/noExplicitAny: the pending stamp is gone
    expect((manager as any).areaSwitchRemovals.size).toBe(0);
  });

  it("a room missing past the grace and a newer snapshot loses its switch (#543)", async () => {
    const ha = makeHa();
    ha.snapshotGeneration = 1;
    const mapping = new FakeMappingStorage();
    mapping.put("bridge-355", { entityId: VACUUM, vacuumRoomSwitches: true });
    const manager = await buildManager(ha, mapping);
    await manager.refreshDevices();

    await rebuildWithRooms(ha, mapping, manager, { "16": "Kitchen" });
    expect(bedroom(manager)).toBeDefined();

    // grace passed, but no newer snapshot: still kept
    const base = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => base + 301_000);
    await manager.refreshDevices();
    expect(bedroom(manager)).toBeDefined();

    ha.snapshotGeneration++;
    await manager.refreshDevices();
    expect(switchEndpoints(manager).map((s) => s.id)).toEqual([
      "vacuum_robot_roomsw_16",
    ]);
  });

  it("turning the flag off drops a switch whose room is missing at once (#543)", async () => {
    const ha = makeHa();
    const mapping = new FakeMappingStorage();
    mapping.put("bridge-355", { entityId: VACUUM, vacuumRoomSwitches: true });
    const manager = await buildManager(ha, mapping);
    await manager.refreshDevices();
    await rebuildWithRooms(ha, mapping, manager, { "16": "Kitchen" });
    expect(bedroom(manager)).toBeDefined();

    await rebuildWithRooms(
      ha,
      mapping,
      manager,
      { "16": "Kitchen" },
      {
        vacuumRoomSwitches: false,
      },
    );
    expect(switchEndpoints(manager)).toHaveLength(0);
  });
});

// #516: Google Home shows run modes as bare numbers, so room switches are the
// way to give it named rooms. HA area mapping (CLEAN_AREA) must feed them too.
describe("vacuum room switches with CLEAN_AREA rooms (#516)", () => {
  it("names the switches after the HA areas and cleans that area", async () => {
    const ROCKY = "vacuum.rocky";
    const rooms = ["Woonkamer", "Keuken", "Hal"].map((name, i) => ({
      areaId: i + 1,
      haAreaId: `area_${i}`,
      name,
    }));
    const resolve = vi
      .spyOn(BridgeRegistry.prototype, "resolveCleanAreaRooms")
      .mockResolvedValue(rooms);
    const ha: FakeHa = {
      entities: {},
      states: {},
      devices: {},
      areas: new Map(),
      labels: [],
      markRefreshIncomplete: () => {},
    };
    // device_id puts the vacuum on the auto-detection path that resolves
    // the CLEAN_AREA mapping.
    ha.entities[ROCKY] = { entity_id: ROCKY, device_id: "rocky-dev" };
    ha.devices["rocky-dev"] = { id: "rocky-dev", name: "Rocky" };
    ha.states[ROCKY] = {
      entity_id: ROCKY,
      state: "docked",
      attributes: {
        friendly_name: "Rocky",
        supported_features: 30524, // includes CLEAN_AREA
        fan_speed_list: ["quiet", "balanced", "turbo", "max", "gentle"],
        fan_speed: "balanced",
      },
      context: { id: "ctx" },
      last_changed: "2026-01-01T00:00:00",
      last_updated: "2026-01-01T00:00:00",
    };
    const mapping = new FakeMappingStorage();
    mapping.put("bridge-355", { entityId: ROCKY, vacuumRoomSwitches: true });
    try {
      const manager = await buildManager(ha, mapping);
      await manager.refreshDevices();
      expect(resolve).toHaveBeenCalled();

      const switches = switchEndpoints(manager);
      const names: string[] = [];
      for (const sw of switches) {
        await sw.construction.ready;
        await sw.act((agent) => {
          names.push(
            // biome-ignore lint/suspicious/noExplicitAny: read basic info state
            (agent as any).bridgedDeviceBasicInformation.state.nodeLabel,
          );
        });
      }
      expect(names.sort()).toEqual(["Hal", "Keuken", "Woonkamer"]);

      const keuken = switches.find((s) => s.areaId === 2);
      expect(keuken).toBeDefined();
      await keuken?.act((agent) => {
        // biome-ignore lint/suspicious/noExplicitAny: drive the cluster
        (agent as any).onOff.on();
      });
      expect(calls).toEqual([
        {
          action: "vacuum.clean_area",
          data: { cleaning_area_id: ["area_1"] },
        },
      ]);
      // Drain the momentary auto-reset timer before teardown.
      await delay(1200);
    } finally {
      resolve.mockRestore();
    }
  });
});
