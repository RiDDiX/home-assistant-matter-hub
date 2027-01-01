import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type BridgeData,
  type BridgeFeatureFlags,
  BridgeStatus,
  type EntityMappingConfig,
  type HomeAssistantFilter,
  type HomeAssistantMatcher,
  HomeAssistantMatcherType,
  MAX_SERVER_MODE_DEVICES,
} from "@home-assistant-matter-hub/common";
import { Environment, VariableService } from "@matter/general";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BridgeServerNode } from "../../matter/endpoints/bridge-server-node.js";
import { ServerModeServerNode } from "../../matter/endpoints/server-mode-server-node.js";
import { HomeAssistantActions } from "../home-assistant/home-assistant-actions.js";
import type { HomeAssistantClient } from "../home-assistant/home-assistant-client.js";
import { HomeAssistantConfig } from "../home-assistant/home-assistant-config.js";
import type { HomeAssistantRegistry } from "../home-assistant/home-assistant-registry.js";
import type { EntityIdentityStorage } from "../storage/entity-identity-storage.js";
import type { EntityMappingStorage } from "../storage/entity-mapping-storage.js";
import { Bridge } from "./bridge.js";
import { BridgeDataProvider } from "./bridge-data-provider.js";
import { BridgeEndpointManager } from "./bridge-endpoint-manager.js";
import { BridgeRegistry } from "./bridge-registry.js";
import { EntityIsolationService } from "./entity-isolation-service.js";
import { EntityStateProvider } from "./entity-state-provider.js";
import { ServerModeBridge } from "./server-mode-bridge.js";
import { ServerModeEndpointManager } from "./server-mode-endpoint-manager.js";

const { Pattern, Domain, DeviceClass, Platform, AnyFieldRegex } =
  HomeAssistantMatcherType;

interface FakeEntity {
  registry?: Record<string, unknown>;
  // null: Home Assistant has no state for it
  state?: string | null;
  attributes?: Record<string, unknown>;
}

function makeHa(entities: Record<string, FakeEntity>): HomeAssistantRegistry {
  const ids = Object.keys(entities);
  return {
    entities: Object.fromEntries(
      ids.map((id) => [
        id,
        {
          entity_id: id,
          device_id: id,
          unique_id: id,
          ...entities[id].registry,
        },
      ]),
    ),
    states: Object.fromEntries(
      ids
        .filter((id) => entities[id].state !== null)
        .map((id) => [
          id,
          {
            entity_id: id,
            state: entities[id].state ?? "on",
            attributes: { friendly_name: id, ...entities[id].attributes },
            context: { id: "ctx" },
            last_changed: "2026-01-01T00:00:00",
            last_updated: "2026-01-01T00:00:00",
          },
        ]),
    ),
    devices: { hub: { id: "hub", name: "Hub" } },
    areas: new Map(),
    labels: [],
    snapshotGeneration: 1,
    markRefreshIncomplete() {},
    grantRefreshRetries() {},
  } as unknown as HomeAssistantRegistry;
}

interface Options {
  filter?: Partial<HomeAssistantFilter>;
  flags?: BridgeFeatureFlags;
  mappings?: Record<string, Partial<EntityMappingConfig>>;
  status?: BridgeStatus;
}

const log = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
  debugCtx: vi.fn(),
};
const client = { connection: {}, haRunning: true, runningSince: 0 };
const identityStorage = {
  getIdentity: () => undefined,
  getBridgeIdentities: () => new Map(),
  setIdentity() {},
  markIdentityMissing() {},
  clearIdentityMissing() {},
} as unknown as EntityIdentityStorage;

let dir: string;
let seq = 0;
const cleanups: (() => unknown)[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hamh-entity-check-"));
});

afterEach(async () => {
  client.haRunning = true;
  for (const cleanup of cleanups.splice(0)) await cleanup();
  rmSync(dir, { recursive: true, force: true });
});

function bridgeData({ filter, flags }: Options): BridgeData {
  return {
    id: `check${seq++}`,
    name: "Living Room",
    port: 0,
    filter: { include: [], exclude: [], includeMode: "any", ...filter },
    featureFlags: flags ?? {},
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
}

// The real managers and nodes, only the bridge around them is a shell: its
// constructor wants the full app environment.
async function start(
  entities: Record<string, FakeEntity>,
  options: Options = {},
) {
  const ha = makeHa(entities);
  const data = bridgeData(options);
  const provider = new BridgeDataProvider(data);
  const env = new Environment(data.id, Environment.default);
  env.get(VariableService).set("storage.path", dir);
  env.set(BridgeDataProvider, provider);
  env.set(EntityStateProvider, new EntityStateProvider(ha));
  env.set(HomeAssistantActions, { call() {}, fireEvent() {} } as never);
  env.set(HomeAssistantConfig, {
    unitSystem: { temperature: "°C" },
  } as never);
  const registry = new BridgeRegistry(ha, provider);
  const mappingStorage = {
    getMapping: (_: string, entityId: string) =>
      options.mappings?.[entityId] && {
        entityId,
        ...options.mappings[entityId],
      },
    getMappingsForBridge: () => [],
    markMappingMissing() {},
    clearMappingMissing() {},
  } as unknown as EntityMappingStorage;

  const serverMode = options.flags?.serverMode === true;
  let manager: BridgeEndpointManager | ServerModeEndpointManager;
  let server: BridgeServerNode | ServerModeServerNode;
  if (serverMode) {
    const node = new ServerModeServerNode(env, data);
    server = node;
    await server.construction.ready;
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
    await server.construction.ready;
  }
  cleanups.push(
    () => manager.stopObserving(),
    () => server.close(),
  );
  const bridge = Object.create(
    (serverMode ? ServerModeBridge : Bridge).prototype,
  ) as Bridge;
  Object.assign(bridge, {
    log,
    dataProvider: provider,
    endpointManager: manager,
    server,
    status: { code: options.status ?? BridgeStatus.Running },
    lastSyncedStates: new Map(),
  });
  await bridge.refreshDevices();
  const check = (entityId: string) => {
    const { bridgeId, bridgeName, ...verdict } = bridge.checkEntity(entityId);
    expect([bridgeId, bridgeName]).toEqual([data.id, "Living Room"]);
    return verdict;
  };
  return { check, provider, registry, ha };
}

const rule = (
  type: HomeAssistantMatcherType,
  value: string,
): HomeAssistantMatcher => ({ type, value });

describe("checkEntity on a bridge", { timeout: 20_000 }, () => {
  it("reports a mounted entity as exposed", async () => {
    const { check } = await start({ "light.desk": {} });
    expect(check("light.desk")).toEqual({ reason: "exposed" });
  });

  it("says a stopped bridge does not run, but keeps what a start won't change", async () => {
    const { check } = await start(
      { "light.desk": {}, "switch.fan": {} },
      {
        filter: { include: [rule(Domain, "light")] },
        status: BridgeStatus.Stopped,
      },
    );
    expect(check("light.desk")).toEqual({ reason: "bridge_not_running" });
    expect(check("switch.fan")).toEqual({ reason: "not_included" });
  });

  it("tells disabled and hidden in Home Assistant apart", async () => {
    const entities = {
      "light.off": { registry: { disabled_by: "user" }, state: null },
      "light.hidden": { registry: { hidden_by: "user" } },
    };
    const { check } = await start(entities);
    expect(check("light.off")).toEqual({ reason: "disabled_in_ha" });
    expect(check("light.hidden")).toEqual({ reason: "hidden_in_ha" });

    const open = await start(entities, {
      flags: { includeHiddenEntities: true },
    });
    expect(open.check("light.off")).toEqual({ reason: "disabled_in_ha" });
    expect(open.check("light.hidden")).toEqual({ reason: "exposed" });
  });

  it("prefers the rule when unhiding would not bring the entity either", async () => {
    const { check } = await start(
      {
        "light.hidden": { registry: { hidden_by: "user" } },
        "light.off": { registry: { disabled_by: "user" }, state: null },
        "lock.hidden": { registry: { hidden_by: "user" } },
        "sensor.off": { registry: { disabled_by: "user" }, state: null },
      },
      {
        filter: {
          include: [rule(Domain, "lock"), rule(DeviceClass, "temperature")],
        },
      },
    );
    expect(check("light.hidden")).toEqual({ reason: "not_included" });
    expect(check("lock.hidden")).toEqual({ reason: "hidden_in_ha" });
    // its class is unknown without a state, so the rule cannot be blamed
    expect(check("sensor.off")).toEqual({ reason: "disabled_in_ha" });
  });

  it("reports an entity no include rule takes, also when one of all rules fails", async () => {
    const include = [rule(Domain, "light"), rule(Platform, "hue")];
    const entities = {
      "light.hue": { registry: { platform: "hue" } },
      "light.other": { registry: { platform: "zha" } },
      "switch.fan": { registry: { platform: "zha" } },
    };
    const any = await start(entities, { filter: { include } });
    expect(any.check("light.other")).toEqual({ reason: "exposed" });
    expect(any.check("switch.fan")).toEqual({ reason: "not_included" });

    const all = await start(entities, {
      filter: { include, includeMode: "all" },
    });
    expect(all.check("light.hue")).toEqual({ reason: "exposed" });
    expect(all.check("light.other")).toEqual({ reason: "not_included" });
  });

  it("names the exclude rule that removed the entity", async () => {
    const { check } = await start(
      { "light.desk": {}, "light.porch": {} },
      {
        filter: {
          include: [rule(Domain, "light")],
          exclude: [rule(Domain, "switch"), rule(Pattern, "light.po*")],
        },
      },
    );
    expect(check("light.porch")).toEqual({
      reason: "excluded",
      rule: { type: "pattern", value: "light.po*" },
    });
  });

  it("reports an entity disabled in its mapping", async () => {
    const { check } = await start(
      { "light.desk": {} },
      { mappings: { "light.desk": { disabled: true } } },
    );
    expect(check("light.desk")).toEqual({ reason: "mapping_disabled" });
  });

  it("names the device a composed companion and a battery went into", async () => {
    const onHub = { registry: { device_id: "hub" } };
    const entities = {
      "sensor.temp": {
        ...onHub,
        state: "21",
        attributes: { device_class: "temperature" },
      },
      "sensor.humidity": {
        ...onHub,
        state: "40",
        attributes: { device_class: "humidity" },
      },
      "sensor.battery": {
        ...onHub,
        state: "80",
        attributes: { device_class: "battery" },
      },
    };
    const device = {
      entityId: "sensor.temp",
      name: "sensor.temp",
      deviceName: "Hub",
    };
    const { check } = await start(entities, {
      flags: { autoComposedDevices: true },
      // the sub entities sit outside the filter and are grouped all the same
      filter: { include: [rule(Pattern, "sensor.temp")] },
    });
    expect(check("sensor.temp")).toEqual({ reason: "exposed" });
    expect(check("sensor.humidity")).toEqual({ reason: "grouped", device });
    expect(check("sensor.battery")).toEqual({ reason: "grouped", device });

    const flat = await start(entities, { flags: { autoBatteryMapping: true } });
    expect(flat.check("sensor.humidity")).toEqual({ reason: "exposed" });
    expect(flat.check("sensor.battery")).toMatchObject({
      reason: "grouped",
      device: { deviceName: "Hub" },
    });
  });

  it("names no device for a battery that none of them took", async () => {
    const onHub = { registry: { device_id: "hub" } };
    const battery = {
      ...onHub,
      state: "80",
      attributes: { device_class: "battery" },
    };
    const flags = { autoBatteryMapping: true };
    const unsupported = await start(
      {
        "sensor.uptime": {
          ...onHub,
          state: "5",
          attributes: { device_class: "duration" },
        },
        "sensor.battery": battery,
      },
      { flags },
    );
    expect(unsupported.check("sensor.battery")).toEqual({ reason: "grouped" });

    const turnedOff = await start(
      { "light.desk": onHub, "sensor.battery": battery },
      { flags, mappings: { "light.desk": { disableBatteryMapping: true } } },
    );
    expect(turnedOff.check("light.desk")).toEqual({ reason: "exposed" });
    expect(turnedOff.check("sensor.battery")).toEqual({ reason: "grouped" });
  });

  it("names the device that carries a mapped battery from outside the filter", async () => {
    const { check } = await start(
      {
        "light.desk": {},
        "sensor.battery": {
          state: "80",
          attributes: { device_class: "battery" },
        },
      },
      {
        filter: { include: [rule(Domain, "light")] },
        mappings: { "light.desk": { batteryEntity: "sensor.battery" } },
      },
    );
    expect(check("sensor.battery")).toMatchObject({
      reason: "grouped",
      device: { entityId: "light.desk" },
    });
  });

  it("does not point to a device that ignores its composed entities", async () => {
    const entities = {
      "light.desk": {},
      "sensor.temp": {
        state: "21",
        attributes: { device_class: "temperature" },
      },
    };
    const options = {
      filter: { include: [rule(Domain, "light")] },
      mappings: {
        "light.desk": { composedEntities: [{ entityId: "sensor.temp" }] },
      },
    };
    // only Auto Composed Devices builds the composed light
    const flat = await start(entities, options);
    expect(flat.check("sensor.temp")).toEqual({ reason: "not_included" });

    const composed = await start(entities, {
      ...options,
      flags: { autoComposedDevices: true },
    });
    expect(composed.check("sensor.temp")).toMatchObject({
      reason: "grouped",
      device: { entityId: "light.desk" },
    });
  });

  it.each([
    {},
    { serverMode: true },
  ])("says so while it waits for Home Assistant (%o)", async (flags) => {
    client.haRunning = false;
    const { check } = await start(
      { "light.desk": {}, "switch.fan": {} },
      { flags, filter: { include: [rule(Domain, "light")] } },
    );
    expect(check("light.desk")).toEqual({
      reason: "failed",
      detail: "Home Assistant is not ready yet",
    });
    expect(check("switch.fan")).toEqual({ reason: "not_included" });
  });

  it("passes on why an entity failed", async () => {
    const long = `light.${"a".repeat(150)}`;
    const { check } = await start({
      "light.desk": {},
      [long]: {},
      "light.new": { state: null },
    });
    expect(check(long)).toEqual({
      reason: "failed",
      detail: expect.stringContaining("Entity ID too long (156 chars"),
    });
    expect(check("light.new")).toEqual({
      reason: "failed",
      detail: "No state in Home Assistant yet",
    });
  });

  it("does not call a failed entity exposed while its endpoint is mounted", async () => {
    const { check } = await start({ "light.desk": {} });
    const isolated = vi
      .spyOn(EntityIsolationService, "getIsolatedEntities")
      .mockReturnValue([{ entityId: "light.desk", reason: "add failed" }]);
    cleanups.push(() => isolated.mockRestore());
    expect(check("light.desk")).toEqual({
      reason: "failed",
      detail: "add failed",
    });
  });

  it("does not blame a device class rule for an entity without a state", async () => {
    const { check } = await start(
      { "sensor.new": { state: null }, "light.desk": {} },
      { filter: { include: [rule(DeviceClass, "temperature")] } },
    );
    expect(check("sensor.new")).toEqual({
      reason: "failed",
      detail: "No state in Home Assistant yet",
    });
    expect(check("light.desk")).toEqual({ reason: "not_included" });
  });

  it("reports a domain and a device class without a Matter type", async () => {
    const { check } = await start(
      {
        "zone.home": {},
        "sensor.uptime": {
          state: "5",
          attributes: { device_class: "duration" },
        },
        "sensor.typed": {
          state: "5",
          attributes: { device_class: "duration" },
        },
      },
      {
        mappings: { "sensor.typed": { matterDeviceType: "humidity_sensor" } },
      },
    );
    expect(check("zone.home")).toEqual({ reason: "unsupported" });
    expect(check("sensor.uptime")).toEqual({ reason: "unsupported" });
    expect(check("sensor.typed")).toEqual({ reason: "exposed" });
  });

  it("admits it when nothing explains a missing entity", async () => {
    const { check, ha } = await start({ "light.desk": {} });
    // known to Home Assistant, but no refresh has run since
    const later = makeHa({ "light.late": {}, "light.new": { state: null } });
    Object.assign(ha.entities, later.entities);
    Object.assign(ha.states, later.states);
    expect(check("light.late")).toEqual({ reason: "unknown" });
    expect(check("light.new")).toEqual({
      reason: "failed",
      detail: "No state in Home Assistant yet",
    });
  });
});

describe("checkEntity on a server mode bridge", { timeout: 20_000 }, () => {
  const flags = { serverMode: true };

  it("points to the device the node already serves", async () => {
    const lights = Array.from(
      { length: MAX_SERVER_MODE_DEVICES + 1 },
      (_, i) => `light.l${String(i).padStart(2, "0")}`,
    );
    const { check } = await start(
      Object.fromEntries(["switch.fan", ...lights].map((id) => [id, {}])),
      { flags, filter: { include: [rule(Domain, "light")] } },
    );
    const device = { entityId: "light.l00", name: "light.l00" };
    expect(check("light.l00")).toEqual({ reason: "exposed" });
    expect(check("light.l10")).toEqual({
      reason: "failed",
      detail: expect.stringContaining("at most 10 devices"),
    });
    expect(check("switch.fan")).toEqual({
      reason: "server_mode_occupied",
      device,
    });
  });

  it("says no rule matched while the node serves nothing", async () => {
    const { check } = await start(
      { "switch.fan": {} },
      { flags, filter: { include: [rule(Domain, "light")] } },
    );
    expect(check("switch.fan")).toEqual({ reason: "not_included" });
  });

  it("finds the battery the vacuum took and keeps the other reasons", async () => {
    const onHub = { registry: { device_id: "hub" } };
    const { check } = await start(
      {
        "vacuum.robot": {
          ...onHub,
          state: "docked",
          attributes: { supported_features: 4 | 8 | 16 | 4096 | 8192 },
        },
        "sensor.robot_battery": {
          ...onHub,
          state: "80",
          attributes: { device_class: "battery" },
        },
        "sensor.uptime": {
          state: "5",
          attributes: { device_class: "duration" },
        },
        "light.off": {},
      },
      { flags, mappings: { "light.off": { disabled: true } } },
    );
    expect(check("vacuum.robot")).toEqual({ reason: "exposed" });
    expect(check("sensor.robot_battery")).toMatchObject({
      reason: "grouped",
      device: { entityId: "vacuum.robot", deviceName: "Hub" },
    });
    expect(check("sensor.uptime")).toEqual({ reason: "unsupported" });
    expect(check("light.off")).toEqual({ reason: "mapping_disabled" });
  });
});

describe("explainLeftOut", () => {
  it("agrees with what the next refresh selects", () => {
    const entities: Record<string, FakeEntity> = {
      "light.hue": { registry: { platform: "hue" } },
      "light.hidden": { registry: { hidden_by: "user", platform: "hue" } },
      "light.off": { registry: { disabled_by: "user" }, state: null },
      "sensor.temp": { attributes: { device_class: "temperature" } },
      "sensor.lost": {
        state: "unavailable",
        attributes: { device_class: "temperature" },
      },
      "sensor.new": { state: null },
      "switch.fan": { registry: { platform: "zha" } },
    };
    const rules = [
      rule(Domain, "light"),
      rule(Platform, "hue"),
      rule(DeviceClass, "temperature"),
      rule(Pattern, "sensor.*"),
      rule(AnyFieldRegex, "zha|temperature"),
    ];
    const filters: HomeAssistantFilter[] = [
      ...[[], ...rules.map((r) => [r])].flatMap((include) => [
        { include, exclude: [] },
        ...rules.map((r) => ({ include, exclude: [r] })),
      ]),
      { include: rules.slice(0, 2), exclude: [], includeMode: "all" },
      { include: rules.slice(2), exclude: [], includeMode: "all" },
    ];

    let selected = 0;
    for (const filter of filters) {
      const provider = {
        name: "b",
        // nothing selected yet, so every answer comes from the gates
        filter: {
          include: [rule(Pattern, "none")],
          exclude: [],
        } as HomeAssistantFilter,
        featureFlags: {},
      };
      const registry = new BridgeRegistry(
        makeHa(entities),
        provider as unknown as BridgeDataProvider,
      );
      expect(registry.entityIds).toEqual([]);
      provider.filter = filter;
      const passes = Object.keys(entities).filter(
        (id) => registry.explainLeftOut(id) === undefined,
      );
      registry.refresh();
      expect(passes, JSON.stringify(filter)).toEqual(registry.entityIds);
      selected += passes.length;
    }
    expect(selected).toBeGreaterThan(20);
  });

  it("reports a filter that takes too long instead of throwing", () => {
    const provider = {
      name: "b",
      filter: { include: [rule(Pattern, "none")], exclude: [] },
      featureFlags: {},
    };
    const id = `sensor.${"a".repeat(33)}`;
    const registry = new BridgeRegistry(
      makeHa({ [id]: {} }),
      provider as unknown as BridgeDataProvider,
    );
    provider.filter.include = [rule(HomeAssistantMatcherType.Regex, "(.*)*x")];
    expect(registry.explainLeftOut(id)).toEqual({
      reason: "failed",
      detail: expect.stringContaining("takes too long to evaluate"),
    });
  });
});
