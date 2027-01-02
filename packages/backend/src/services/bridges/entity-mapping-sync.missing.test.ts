import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type BridgeData,
  type BridgeFeatureFlags,
  type EntityMappingConfig,
  HomeAssistantMatcherType,
} from "@home-assistant-matter-hub/common";
import { Environment, VariableService } from "@matter/general";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BridgeServerNode } from "../../matter/endpoints/bridge-server-node.js";
import { ServerModeServerNode } from "../../matter/endpoints/server-mode-server-node.js";
import { diagnosticEventBus } from "../diagnostics/diagnostic-event-bus.js";
import { HomeAssistantActions } from "../home-assistant/home-assistant-actions.js";
import type { HomeAssistantClient } from "../home-assistant/home-assistant-client.js";
import { HomeAssistantConfig } from "../home-assistant/home-assistant-config.js";
import type { HomeAssistantRegistry } from "../home-assistant/home-assistant-registry.js";
import type { EntityIdentityStorage } from "../storage/entity-identity-storage.js";
import type { EntityMappingStorage } from "../storage/entity-mapping-storage.js";
import { BridgeDataProvider } from "./bridge-data-provider.js";
import { BridgeEndpointManager } from "./bridge-endpoint-manager.js";
import { BridgeRegistry } from "./bridge-registry.js";
import { EntityStateProvider } from "./entity-state-provider.js";
import { ServerModeEndpointManager } from "./server-mode-endpoint-manager.js";

// A mapped entity that was renamed or removed in Home Assistant took its part
// off the device without any log line.

const LIGHT = "light.desk";
const BATTERY = "sensor.desk_battery";

const gone = (id: string, owner = LIGHT) =>
  `Mapped entity ${id} of ${owner} does not exist in Home Assistant (removed or renamed?)`;

let dir: string;
let seq = 0;
const cleanups: (() => unknown)[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hamh-missing-mapped-"));
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  rmSync(dir, { recursive: true, force: true });
});

async function start(
  ids: string[],
  mappings: Record<string, Partial<EntityMappingConfig>>,
  flags: BridgeFeatureFlags = {},
) {
  const entities: Record<string, object> = {};
  const states: Record<string, object> = {};
  const add = (id: string, registered = true) => {
    if (registered) {
      entities[id] = { entity_id: id, device_id: id, unique_id: id };
    }
    states[id] = {
      entity_id: id,
      state: "20",
      attributes: {
        friendly_name: id,
        ...(id.endsWith("_temperature") && { device_class: "temperature" }),
      },
      context: { id: "ctx" },
      last_changed: "2026-01-01T00:00:00",
      last_updated: "2026-01-01T00:00:00",
    };
  };
  const remove = (id: string) => {
    delete entities[id];
    delete states[id];
  };
  for (const id of ids) add(id);
  const ha = {
    entities,
    states,
    devices: {},
    areas: new Map(),
    labels: [],
    snapshotGeneration: 1,
    markRefreshIncomplete() {},
  } as unknown as HomeAssistantRegistry;

  const data = {
    id: `missing${seq++}`,
    name: "b",
    port: 0,
    filter: {
      include: ["light.*", "*_temperature", "vacuum.*"].map((value) => ({
        type: HomeAssistantMatcherType.Pattern,
        value,
      })),
      exclude: [],
      includeMode: "any",
    },
    featureFlags: flags,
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
  const provider = new BridgeDataProvider(data);
  const env = new Environment(data.id, Environment.default);
  env.get(VariableService).set("storage.path", dir);
  env.set(BridgeDataProvider, provider);
  env.set(EntityStateProvider, new EntityStateProvider(ha));
  env.set(HomeAssistantActions, { call() {}, fireEvent() {} } as never);
  env.set(HomeAssistantConfig, {
    unitSystem: { temperature: "°C" },
  } as never);

  const client = { connection: {}, haRunning: true, runningSince: 0 };
  const registry = new BridgeRegistry(ha, provider);
  const mappingStorage = {
    getMapping: (_: string, entityId: string) =>
      mappings[entityId] && { entityId, ...mappings[entityId] },
    getMappingsForBridge: () => [],
    markMappingMissing() {},
    clearMappingMissing() {},
  } as unknown as EntityMappingStorage;
  const identityStorage = {
    getIdentity: () => undefined,
    getBridgeIdentities: () => new Map(),
    setIdentity() {},
    markIdentityMissing() {},
    clearIdentityMissing() {},
  } as unknown as EntityIdentityStorage;
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

  let manager: BridgeEndpointManager | ServerModeEndpointManager;
  let server: BridgeServerNode | ServerModeServerNode;
  if (flags.serverMode) {
    const node = new ServerModeServerNode(env, data);
    server = node;
    manager = new ServerModeEndpointManager(
      node,
      client as unknown as HomeAssistantClient,
      registry,
      mappingStorage,
      identityStorage,
      provider,
      log as never,
    );
  } else {
    manager = new BridgeEndpointManager(
      client as unknown as HomeAssistantClient,
      registry,
      mappingStorage,
      identityStorage,
      data.id,
      log as never,
    );
    server = new BridgeServerNode(env, provider, manager.root);
  }
  await server.construction.ready;
  cleanups.push(
    () => manager.stopObserving(),
    () => server.close(),
  );

  // what one refresh says about mapped entities
  const refresh = async () => {
    log.warn.mockClear();
    await manager.refreshDevices();
    return log.warn.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.startsWith("Mapped entity"));
  };
  return { add, remove, mappings, client, refresh };
}

describe.each<[string, BridgeFeatureFlags]>([
  ["a bridge", {}],
  ["a server mode bridge", { serverMode: true }],
])("missing mapped entities on %s", { timeout: 20_000 }, (_, flags) => {
  it("names a battery that is not there once, and each time it is lost", async () => {
    const mappings = { [LIGHT]: { batteryEntity: BATTERY } };
    const { add, remove, refresh } = await start([LIGHT], mappings, flags);
    expect(await refresh()).toEqual([
      "Mapped entity sensor.desk_battery of light.desk does not exist in Home Assistant (removed or renamed?)",
    ]);
    expect(await refresh()).toEqual([]);

    add(BATTERY);
    expect(await refresh()).toEqual([]);
    remove(BATTERY);
    expect(await refresh()).toEqual([gone(BATTERY)]);
    expect(await refresh()).toEqual([]);
  });

  it("knows an entity that only has a state so far", async () => {
    const mappings = { [LIGHT]: { batteryEntity: BATTERY } };
    const { add, refresh } = await start([LIGHT], mappings, flags);
    add(BATTERY, false);
    expect(await refresh()).toEqual([]);
  });

  it("names the next one when the mapping moves to another missing entity", async () => {
    const { mappings, refresh } = await start(
      [LIGHT],
      { [LIGHT]: { batteryEntity: BATTERY } },
      flags,
    );
    expect(await refresh()).toEqual([gone(BATTERY)]);
    mappings[LIGHT] = {
      batteryEntity: "sensor.desk_battery_2",
      powerEntity: "sensor.desk_power",
    };
    expect(await refresh()).toEqual([
      gone("sensor.desk_battery_2"),
      gone("sensor.desk_power"),
    ]);
  });

  it("leaves out what the bridge does not expose or use", async () => {
    const battery = { batteryEntity: BATTERY };
    const { refresh } = await start(
      [LIGHT, "light.off", "switch.fan"],
      {
        [LIGHT]: { ...battery, disableBatteryMapping: true },
        "light.off": { ...battery, disabled: true },
        "switch.fan": battery,
      },
      flags,
    );
    expect(await refresh()).toEqual([]);
  });

  it("says nothing while Home Assistant is down or the device itself is gone", async () => {
    const mappings = { [LIGHT]: { batteryEntity: BATTERY } };
    const { add, remove, client, refresh } = await start(
      [LIGHT, BATTERY, "light.other"],
      mappings,
      flags,
    );
    await refresh();

    client.haRunning = false;
    remove(BATTERY);
    expect(await refresh()).toEqual([]);

    client.haRunning = true;
    remove(LIGHT);
    expect(await refresh()).toEqual([]);

    add(LIGHT);
    expect(await refresh()).toEqual([gone(BATTERY)]);
    remove(LIGHT);
    await refresh();
    add(LIGHT);
    expect(await refresh()).toEqual([]);
  });

  it("leaves the humidity source of a temperature sensor to the registry", async () => {
    const named: unknown[] = [];
    const stop = diagnosticEventBus.subscribe(({ type, details }) => {
      if (type === "entity_warning") named.push(details?.sourceId);
    });
    cleanups.push(stop);
    const sensor = "sensor.desk_temperature";
    const { refresh } = await start(
      [sensor],
      {
        [sensor]: {
          batteryEntity: BATTERY,
          humidityEntity: "sensor.desk_humidity",
        },
      },
      flags,
    );
    expect(await refresh()).toEqual([gone(BATTERY, sensor)]);
    expect(named).toEqual(["sensor.desk_humidity"]);
  });
});

it("names the room buttons and the area targets of a vacuum", async () => {
  const robot = "vacuum.robot";
  const { refresh } = await start(
    [robot, "button.hall"],
    {
      [robot]: {
        roomEntities: ["button.hall", "button.bath"],
        customServiceAreas: [
          { name: "Kitchen", service: "button.press", target: "button.sink" },
          { name: "All", service: "vacuum.start" },
          { name: "Hall", service: "vacuum.start", target: "" },
        ],
      },
    },
    { serverMode: true },
  );
  expect(await refresh()).toEqual([
    gone("button.bath", robot),
    gone("button.sink", robot),
  ]);
}, 20_000);

it("names a grouped entity only when the device had it", async () => {
  const { add, remove, refresh } = await start(
    [LIGHT, "switch.a"],
    {
      [LIGHT]: {
        composedEntities: [{ entityId: "switch.a" }, { entityId: "switch.b" }],
      },
    },
    { autoComposedDevices: true },
  );
  // the build left switch.b out with its own warning
  expect(await refresh()).toEqual([]);

  remove("switch.a");
  expect(await refresh()).toEqual([gone("switch.a")]);
  add("switch.a");
  expect(await refresh()).toEqual([]);
}, 20_000);
