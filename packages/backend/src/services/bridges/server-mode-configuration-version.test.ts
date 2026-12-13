import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type BridgeData,
  type HomeAssistantEntityState,
  HomeAssistantMatcherType,
} from "@home-assistant-matter-hub/common";
import { Environment, Logger, VariableService } from "@matter/general";
import { ServerNodeStore } from "@matter/main";
import {
  BasicInformationServer,
  DescriptorServer,
  RelativeHumidityMeasurementServer,
} from "@matter/main/behaviors";
import {
  HumiditySensorDevice,
  TemperatureSensorDevice,
} from "@matter/main/devices";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ServerModeServerNode } from "../../matter/endpoints/server-mode-server-node.js";
import { HomeAssistantActions } from "../home-assistant/home-assistant-actions.js";
import type { HomeAssistantClient } from "../home-assistant/home-assistant-client.js";
import { HomeAssistantConfig } from "../home-assistant/home-assistant-config.js";
import type { HomeAssistantRegistry } from "../home-assistant/home-assistant-registry.js";
import { EntityIdentityStorage } from "../storage/entity-identity-storage.js";
import type { EntityMappingStorage } from "../storage/entity-mapping-storage.js";
import { BridgeDataProvider } from "./bridge-data-provider.js";
import { BridgeRegistry } from "./bridge-registry.js";
import { EntityStateProvider } from "./entity-state-provider.js";
import { ServerModeEndpointManager } from "./server-mode-endpoint-manager.js";

// Server mode devices are direct children of the root node, so the root
// PartsList moves with them and ConfigurationVersion has to follow (#505).

const bridgeData = {
  id: "sm-cv",
  name: "sm",
  port: 0,
  filter: { include: [], exclude: [], includeMode: "any" },
  featureFlags: {},
  basicInformation: {
    vendorId: 0xfff1,
    vendorName: "t",
    productId: 0x8000,
    productName: "t",
    productLabel: "t",
    hardwareVersion: 1,
    softwareVersion: 1,
  },
} as unknown as BridgeData;

function haRegistry(ids: string[]): HomeAssistantRegistry {
  const ha = {
    entities: {},
    states: {},
    devices: {},
    labels: [],
    areas: new Map(),
    snapshotGeneration: 1,
    markRefreshIncomplete() {},
    grantRefreshRetries() {},
    refreshRetriesSpent: false,
  } as unknown as HomeAssistantRegistry;
  for (const id of ids) addSwitch(ha, id);
  return ha;
}

function addSwitch(ha: HomeAssistantRegistry, id: string) {
  ha.entities[id] = { entity_id: id, unique_id: id } as never;
  ha.states[id] = {
    entity_id: id,
    state: "on",
    attributes: { friendly_name: id },
    context: { id: "c" },
    last_changed: "2026-01-01T00:00:00",
    last_updated: "2026-01-01T00:00:00",
  } as HomeAssistantEntityState;
}

let dir: string;
let node: ServerModeServerNode | undefined;
let manager: ServerModeEndpointManager | undefined;

const noIdentities = {
  getIdentity: () => undefined,
  getBridgeIdentities: () => new Map(),
  heldByOtherIdentity: () => false,
  setIdentity() {},
  markIdentityMissing() {},
  clearIdentityMissing() {},
} as unknown as EntityIdentityStorage;

// One node process: same storage dir and node id across restarts.
async function start(
  ha: HomeAssistantRegistry,
  config = bridgeData,
  identities = noIdentities,
) {
  const env = new Environment("sm-cv", Environment.default);
  env.get(VariableService).set("storage.path", dir);
  env.set(HomeAssistantActions, {
    call() {},
    fireEvent() {},
  } as unknown as HomeAssistantActions);
  env.set(HomeAssistantConfig, {
    unitSystem: { temperature: "°C" },
  } as unknown as HomeAssistantConfig);
  const data = new BridgeDataProvider(config);
  env.set(BridgeDataProvider, data);
  env.set(EntityStateProvider, new EntityStateProvider(ha));
  node = new ServerModeServerNode(env, config);
  await node.construction.ready;
  manager = new ServerModeEndpointManager(
    node,
    {
      connection: {},
      haRunning: true,
      runningSince: 0,
    } as unknown as HomeAssistantClient,
    new BridgeRegistry(ha, data),
    {
      getMapping: () => undefined,
      getMappingsForBridge: () => [],
      markMappingMissing() {},
      clearMappingMissing() {},
    } as unknown as EntityMappingStorage,
    identities,
    data,
    Logger.get("sm-cv"),
  );
  await manager.refreshDevices();
  return manager;
}

async function stop() {
  manager?.stopObserving();
  await node?.close().catch(() => {});
  manager = undefined;
  node = undefined;
}

const trackerOf = (m: ServerModeEndpointManager) =>
  (
    m as unknown as {
      topology: {
        timer?: ReturnType<typeof setTimeout>;
        enqueue(run: () => Promise<unknown>): Promise<void>;
        compare(): Promise<void>;
      };
    }
  ).topology;

const settleArmed = (m: ServerModeEndpointManager) =>
  trackerOf(m).timer !== undefined;

// Runs the armed settle compare now instead of after the settle delay.
async function settle(m: ServerModeEndpointManager) {
  const t = trackerOf(m);
  if (t.timer === undefined) return;
  clearTimeout(t.timer);
  t.timer = undefined;
  await t.enqueue(() => t.compare());
}

const version = () =>
  node!.stateOf(BasicInformationServer).configurationVersion;

const stored = () =>
  node!.env
    .get(ServerNodeStore)
    .storage.createContext("hamh")
    .get<string>("topology", "");

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hamh-sm-cv-"));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await stop();
  rmSync(dir, { recursive: true, force: true });
});

describe("server mode ConfigurationVersion follows the device set", () => {
  it("stores the first set without bumping", async () => {
    const m = await start(haRegistry(["switch.a"]));
    expect(await stored()).toBe("");
    await settle(m);
    expect(version()).toBe(1);
    expect(await stored()).toMatch(/^v3:/);
  });

  it("bumps once for a device added after the first settle", async () => {
    const ha = haRegistry(["switch.a"]);
    const m = await start(ha);
    await settle(m);
    addSwitch(ha, "switch.b");
    await m.refreshDevices();
    expect(m.devices).toHaveLength(2);
    expect(version()).toBe(1);
    await settle(m);
    expect(version()).toBe(2);
    await m.refreshDevices();
    await settle(m);
    expect(version()).toBe(2);
  });

  it("skips a compare during a refresh and announces the set once after it", async () => {
    const ha = haRegistry(["switch.a"]);
    const m = await start(ha);
    await settle(m);
    const t = (
      m as unknown as {
        topology: {
          enqueue(run: () => Promise<unknown>): Promise<void>;
          compare(): Promise<void>;
        };
      }
    ).topology;
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let mounted!: () => void;
    const added = new Promise<void>((r) => {
      mounted = r;
    });
    const addDevice = node!.addDevice.bind(node!);
    vi.spyOn(node!, "addDevice").mockImplementationOnce(async (endpoint) => {
      await addDevice(endpoint);
      mounted();
      await gate;
    });

    addSwitch(ha, "switch.b");
    const refresh = m.refreshDevices();
    await added;
    // the new device is mounted, the refresh is not done yet
    await t.enqueue(() => t.compare());
    expect(version()).toBe(1);
    release();
    await refresh;
    await settle(m);
    expect(version()).toBe(2);
    await settle(m);
    expect(version()).toBe(2);
  });

  it("adds a separate live humidity endpoint without replacing the temperature endpoint", async () => {
    const tempId = "sensor.temperature";
    const humidityId = "sensor.humidity";
    const ha = haRegistry([tempId]);
    ha.entities[tempId].device_id = "multi";
    ha.states[tempId].state = "21";
    ha.states[tempId].attributes = {
      device_class: "temperature",
      unit_of_measurement: "°C",
    };
    const m = await start(ha, {
      ...bridgeData,
      filter: {
        ...bridgeData.filter,
        include: [{ type: HomeAssistantMatcherType.Pattern, value: tempId }],
      },
      featureFlags: { ...bridgeData.featureFlags, autoComposedDevices: true },
    });
    const [temperature] = m.devices;
    const temperatureNumber = temperature.number;
    await settle(m);

    addSwitch(ha, humidityId);
    ha.entities[humidityId].device_id = "multi";
    ha.states[humidityId].state = "40";
    ha.states[humidityId].attributes = {
      device_class: "humidity",
      unit_of_measurement: "%",
    };
    await m.refreshDevices();
    expect(m.devices).toHaveLength(2);
    const [retained, humidity] = m.devices;
    expect(retained).toBe(temperature);
    expect(retained.number).toBe(temperatureNumber);
    expect(node!.parts.get(humidity.id)).toBe(humidity);
    expect(humidity.number).not.toBe(temperatureNumber);
    expect(temperature.stateOf(DescriptorServer).deviceTypeList).toEqual([
      {
        deviceType: TemperatureSensorDevice.deviceType,
        revision: TemperatureSensorDevice.deviceRevision,
      },
    ]);
    expect(humidity.stateOf(DescriptorServer).deviceTypeList).toEqual([
      {
        deviceType: HumiditySensorDevice.deviceType,
        revision: HumiditySensorDevice.deviceRevision,
      },
    ]);
    expect(
      humidity.stateOf(RelativeHumidityMeasurementServer).measuredValue,
    ).toBe(4000);
    ha.states[humidityId] = { ...ha.states[humidityId], state: "55" };
    await m.updateStates(ha.states, new Set([humidityId]));
    await expect
      .poll(
        () => humidity.stateOf(RelativeHumidityMeasurementServer).measuredValue,
      )
      .toBe(5500);
    await settle(m);
    expect(version()).toBe(2);
  });

  it("stays put across a restart with the same set", async () => {
    const ha = haRegistry(["switch.a"]);
    const m = await start(ha);
    await settle(m);
    addSwitch(ha, "switch.b");
    await m.refreshDevices();
    await settle(m);
    expect(version()).toBe(2);
    await stop();

    const restarted = await start(ha);
    expect(restarted.devices).toHaveLength(2);
    await settle(restarted);
    expect(version()).toBe(2);
  });

  const pendingOf = (m: ServerModeEndpointManager) =>
    (m as unknown as { pendingRemovals: Map<string, { since: number }> })
      .pendingRemovals;
  const device = (m: ServerModeEndpointManager, id: string) =>
    m.devices.find((d) => d.entityId === id);

  // switch.b leaves HA and its grace has passed for the next refresh
  async function removeAfterGrace(
    ha: HomeAssistantRegistry,
    m: ServerModeEndpointManager,
  ) {
    delete ha.entities["switch.b"];
    delete ha.states["switch.b"];
    await m.refreshDevices();
    pendingOf(m).get("switch.b")!.since = 0;
    (ha as unknown as { snapshotGeneration: number }).snapshotGeneration++;
  }

  it.each([
    { stableIdentity: false, keeps: false },
    { stableIdentity: true, keeps: true },
  ])("removes a device after the grace and bumps once per change, stableIdentity $stableIdentity", async ({
    stableIdentity,
    keeps,
  }) => {
    const ha = haRegistry(["switch.a", "switch.b"]);
    const m = await start(ha, {
      ...bridgeData,
      featureFlags: { ...bridgeData.featureFlags, stableIdentity },
    });
    await settle(m);
    const number = device(m, "switch.b")!.number;

    await removeAfterGrace(ha, m);
    await m.refreshDevices();
    expect(device(m, "switch.b")).toBeUndefined();
    expect(pendingOf(m).has("switch.b")).toBe(false);
    await settle(m);
    expect(version()).toBe(2);

    addSwitch(ha, "switch.b");
    await m.refreshDevices();
    expect(device(m, "switch.b")!.number === number).toBe(keeps);
    await settle(m);
    expect(version()).toBe(3);
    await m.refreshDevices();
    await settle(m);
    expect(version()).toBe(3);
  });

  it("keeps a device whose grace delete failed tracked and retries it", async () => {
    const ha = haRegistry(["switch.a", "switch.b"]);
    const m = await start(ha);
    await settle(m);
    await removeAfterGrace(ha, m);
    const part = device(m, "switch.b")!;
    vi.spyOn(part, "delete").mockRejectedValueOnce(new Error("busy"));
    await m.refreshDevices();
    expect(device(m, "switch.b")).toBe(part);
    expect(pendingOf(m).has("switch.b")).toBe(true);

    // what the removal recheck runs
    await m.refreshDevices();
    expect(device(m, "switch.b")).toBeUndefined();
    expect(node!.parts.has(part.id)).toBe(false);
    expect(pendingOf(m).has("switch.b")).toBe(false);
  });

  it("waits for the retry of a run that threw after a removal", async () => {
    const ha = haRegistry(["switch.a", "switch.b"]);
    const m = await start(ha);
    await settle(m);
    await removeAfterGrace(ha, m);
    await settle(m);
    const before = version();

    addSwitch(ha, "switch.c");
    const sm = m as unknown as {
      removeAfterGrace(ids: string[]): Promise<void>;
    };
    const removeAfter = sm.removeAfterGrace.bind(m);
    // throws after switch.b is deleted and before switch.c is added
    vi.spyOn(sm, "removeAfterGrace").mockImplementationOnce(async (ids) => {
      await removeAfter(ids);
      throw new Error("boom");
    });
    await expect(m.refreshDevices()).rejects.toThrow("boom");
    expect(device(m, "switch.b")).toBeUndefined();
    expect(device(m, "switch.c")).toBeUndefined();
    expect(settleArmed(m)).toBe(false);

    await expect(m.refreshDevices()).resolves.toBe(true);
    expect(device(m, "switch.c")).toBeDefined();
    await settle(m);
    expect(version()).toBe(before + 1);
  });

  // Fails the add of switch_b, each time with its own reason when distinct.
  function failAdd(times: number, distinct = false) {
    const addDevice = ServerModeServerNode.prototype.addDevice;
    let failed = 0;
    vi.spyOn(ServerModeServerNode.prototype, "addDevice").mockImplementation(
      function (this: ServerModeServerNode, endpoint) {
        if (endpoint.id === "switch_b" && failed < times) {
          failed++;
          return Promise.reject(
            new Error(distinct ? `add failed ${failed}` : "add failed"),
          );
        }
        return addDevice.call(this, endpoint);
      },
    );
  }

  it("waits for a partial start to retry before comparing the set", async () => {
    const ha = haRegistry(["switch.a", "switch.b"]);
    const m = await start(ha);
    await settle(m);
    await stop();

    failAdd(1);
    const restarted = await start(ha);
    expect(restarted.devices).toHaveLength(1);
    expect(settleArmed(restarted)).toBe(false);
    await settle(restarted);
    expect(version()).toBe(1);

    await expect(restarted.refreshDevices()).resolves.toBe(true);
    expect(restarted.devices).toHaveLength(2);
    await settle(restarted);
    expect(version()).toBe(1);
  });

  it("compares a set that stays partial once the retries are spent", async () => {
    const ha = haRegistry(["switch.a", "switch.b"]);
    const m = await start(ha);
    await settle(m);
    await stop();

    failAdd(Number.POSITIVE_INFINITY, true);
    const restarted = await start(ha);
    for (let i = 0; i < 2; i++) {
      await expect(restarted.refreshDevices()).resolves.toBe(false);
      expect(settleArmed(restarted)).toBe(false);
    }
    // the registry's third retry, none follows it
    spend(ha, true);
    await expect(restarted.refreshDevices()).resolves.toBe(false);
    expect(settleArmed(restarted)).toBe(true);
    await settle(restarted);
    expect(restarted.devices).toHaveLength(1);
    expect(version()).toBe(2);
  });

  const spend = (ha: HomeAssistantRegistry, spent: boolean) => {
    (ha as unknown as { refreshRetriesSpent: boolean }).refreshRetriesSpent =
      spent;
  };

  // switch.x* with Stable Device Identity on an in-memory record store
  function startKeyed(ha: HomeAssistantRegistry) {
    const records = new Map<string, Record<string, unknown>>();
    const identities = {
      getIdentity: (_b: string, k: string) => records.get(k),
      getBridgeIdentities: () => records,
      heldByOtherIdentity: EntityIdentityStorage.prototype.heldByOtherIdentity,
      setIdentity: (_b: string, k: string, r: Record<string, unknown>) =>
        records.set(k, r),
      markIdentityMissing() {},
      clearIdentityMissing() {},
    } as unknown as EntityIdentityStorage;
    return start(
      ha,
      {
        ...bridgeData,
        filter: {
          include: [
            { type: HomeAssistantMatcherType.Pattern, value: "switch.x*" },
          ],
          exclude: [],
          includeMode: "any",
        },
        featureFlags: { ...bridgeData.featureFlags, stableIdentity: true },
      } as BridgeData,
      identities,
    );
  }

  it("moves a device off the id of an entity renamed out of the filter with Stable Device Identity", async () => {
    const ha = haRegistry([]);
    const keyed = (id: string, key: string) => {
      addSwitch(ha, id);
      Object.assign(ha.entities[id], { unique_id: key, platform: "test" });
    };
    keyed("switch.x_a", "UA");
    const m = await startKeyed(ha);
    const at = (id: string) => m.devices.find((d) => d.id === id)?.number;
    const a = { id: device(m, "switch.x_a")!.id, number: at("switch_x_a") };
    expect(a.id).toBe("switch_x_a");

    // A is renamed out of the filter, a new entity B takes its entity_id
    delete ha.entities["switch.x_a"];
    delete ha.states["switch.x_a"];
    keyed("switch.a", "UA");
    keyed("switch.x_a", "UB");
    await m.refreshDevices();
    const b = { id: device(m, "switch.x_a")!.id, number: at("switch_x_a_2") };
    expect(b.id).toBe("switch_x_a_2");
    expect(b.number).not.toBe(a.number);

    // A comes back into the filter
    delete ha.entities["switch.a"];
    delete ha.states["switch.a"];
    keyed("switch.x_c", "UA");
    await m.refreshDevices();
    expect(device(m, "switch.x_c")?.id).toBe("switch_x_a");
    expect(at("switch_x_a")).toBe(a.number);
    expect(at("switch_x_a_2")).toBe(b.number);
  });

  it("waits again for the retries HA's return grants after deferred runs", async () => {
    const ha = haRegistry(["switch.a", "switch.b"]);
    const m = await start(ha);
    await settle(m);
    await stop();

    const entities = ha.entities;
    (ha as unknown as { entities: object }).entities = {};
    const restarted = await start(ha);
    for (let i = 0; i < 3; i++) await restarted.refreshDevices();
    expect(restarted.refreshDeferred).toBe(true);
    spend(ha, true);

    // the registry coming back is a change, it grants new retries
    (ha as unknown as { entities: object }).entities = entities;
    spend(ha, false);
    failAdd(1);
    await expect(restarted.refreshDevices()).resolves.toBe(false);
    expect(restarted.devices).toHaveLength(1);
    expect(settleArmed(restarted)).toBe(false);
    await settle(restarted);
    expect(version()).toBe(1);

    await expect(restarted.refreshDevices()).resolves.toBe(true);
    await settle(restarted);
    expect(version()).toBe(1);
  });

  const clientOf = (m: ServerModeEndpointManager) =>
    (m as unknown as { client: { haRunning: boolean } }).client;

  it("compares a partial set once runs deferred while HA was down spent the retries", async () => {
    const ha = haRegistry(["switch.a"]);
    const m = await start(ha);
    await settle(m);

    // a change while HA is down, its run and two retries are deferred
    addSwitch(ha, "switch.b");
    addSwitch(ha, "switch.c");
    clientOf(m).haRunning = false;
    for (let i = 0; i < 3; i++) await m.refreshDevices();
    expect(m.refreshDeferred).toBe(true);

    // the third retry finds HA back, none follows it
    spend(ha, true);
    clientOf(m).haRunning = true;
    failAdd(Number.POSITIVE_INFINITY);
    await expect(m.refreshDevices()).resolves.toBe(false);
    expect(m.devices).toHaveLength(2);
    expect(settleArmed(m)).toBe(true);
    await settle(m);
    expect(version()).toBe(2);
    await m.refreshDevices();
    await settle(m);
    expect(version()).toBe(2);
  });

  it("retries a failed move off another identity's id before comparing the set", async () => {
    const ha = haRegistry([]);
    const keyed = (id: string, key: string) => {
      addSwitch(ha, id);
      Object.assign(ha.entities[id], { unique_id: key, platform: "test" });
    };
    keyed("switch.x_a", "UA");
    const m = await startKeyed(ha);
    await settle(m);

    // A is renamed out of the filter, a new switch takes its entity_id, C joins
    delete ha.entities["switch.x_a"];
    delete ha.states["switch.x_a"];
    keyed("switch.a", "UA");
    keyed("switch.x_a", "UB");
    keyed("switch.x_c", "UC");
    const old = m.devices.find((d) => d.id === "switch_x_a")!;
    vi.spyOn(old, "close").mockRejectedValueOnce(new Error("busy"));
    const marked = vi.spyOn(ha, "markRefreshIncomplete");
    await expect(m.refreshDevices()).resolves.toBe(false);
    expect(marked).toHaveBeenCalled();
    expect(device(m, "switch.x_a")?.id).toBe("switch_x_a");
    expect(settleArmed(m)).toBe(false);

    await expect(m.refreshDevices()).resolves.toBe(true);
    expect(device(m, "switch.x_a")?.id).toBe("switch_x_a_2");
    await settle(m);
    expect(version()).toBe(2);
  });
});
