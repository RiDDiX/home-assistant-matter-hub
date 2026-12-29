import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ComposedSubEntity,
  type EntityMappingConfig,
  HomeAssistantMatcherType,
} from "@home-assistant-matter-hub/common";
import { Environment, type Logger, VariableService } from "@matter/general";
import { VendorId } from "@matter/main";
import { ServerNode } from "@matter/main/node";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import type { EntityEndpoint } from "../../matter/endpoints/entity-endpoint.js";
import {
  type HomeAssistantAction,
  HomeAssistantActions,
} from "../home-assistant/home-assistant-actions.js";
import type {
  HomeAssistantClient,
  HomeAssistantClientProps,
} from "../home-assistant/home-assistant-client.js";
import { HomeAssistantConfig } from "../home-assistant/home-assistant-config.js";
import { HomeAssistantRegistry } from "../home-assistant/home-assistant-registry.js";
import type { EntityIdentityStorage } from "../storage/entity-identity-storage.js";
import type { EntityMappingStorage } from "../storage/entity-mapping-storage.js";
import { BridgeDataProvider } from "./bridge-data-provider.js";
import { BridgeEndpointManager } from "./bridge-endpoint-manager.js";
import { BridgeRegistry } from "./bridge-registry.js";
import { EntityStateProvider } from "./entity-state-provider.js";

// A light picks OnOff/Dimmable/ExtendedColor once from supported_color_modes.
// One that was unavailable at bridge start had none, mounted as OnOffLight and
// stayed that way. The shape rank is part of the fingerprint now and only an
// upgrade rebuilds.

const LIGHT = "light.desk";
const ON_OFF = 0x0100;
const EXTENDED_COLOR = 0x010d;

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
  constructor(private readonly mapping?: EntityMappingConfig) {}
  getMapping(_bridgeId: string, entityId: string) {
    return entityId === this.mapping?.entityId ? this.mapping : undefined;
  }
  getMappingsForBridge() {
    return [];
  }
  markMappingMissing() {}
  clearMappingMissing() {}
  async deleteMapping() {}
  async deleteBridgeMappings() {}
}

interface HaClient {
  haRunning: boolean;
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

function makeHa(
  state: string,
  attributes: Record<string, unknown>,
  entityId = LIGHT,
): FakeHa {
  const ha: FakeHa = {
    entities: {},
    states: {},
    devices: { d1: { id: "d1", name: "Device" } },
    areas: new Map(),
    labels: [],
    snapshotGeneration: 1,
  };
  ha.entities[entityId] = { entity_id: entityId, device_id: "d1" };
  ha.states[entityId] = {
    entity_id: entityId,
    state,
    attributes: { friendly_name: "Desk", ...attributes },
    context: { id: "ctx" },
    last_changed: "2026-01-01T00:00:00",
    last_updated: "2026-01-01T00:00:00",
  };
  return ha;
}

const COLOR = {
  supported_color_modes: ["color_temp", "xy"],
  min_color_temp_kelvin: 2000,
  max_color_temp_kelvin: 6500,
  color_mode: null,
  brightness: null,
  color_temp_kelvin: null,
  xy_color: null,
  hs_color: null,
};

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
    id: "bridge-light",
    name: "b",
    port: 0,
    filter: {
      include: [{ type: HomeAssistantMatcherType.Pattern, value: "*" }],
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
  mapping?: EntityMappingConfig,
  featureFlags = {},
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
    id: `bemlight-node-${seq++}`,
    network: { port: 0 },
    commissioning: { passcode: 20202021, discriminator: 3840 },
    basicInformation: { vendorId: VendorId(0xfff1), productId: 0x8000 },
  });
  servers.push(server);
  // biome-ignore lint/suspicious/noExplicitAny: minimal registry stub
  const registry = new BridgeRegistry(ha as any, provider);
  const client = { connection: {}, haRunning: true, runningSince: 0 };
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

function endpointOf(
  manager: BridgeEndpointManager,
  entityId: string,
): EntityEndpoint {
  const ep = [...manager.root.parts].find(
    (p) => (p as EntityEndpoint).entityId === entityId,
  );
  if (!ep) throw new Error(`${entityId} endpoint not mounted`);
  return ep as EntityEndpoint;
}

const lightEndpoint = (manager: BridgeEndpointManager) =>
  endpointOf(manager, LIGHT);

function deviceType(ep: EntityEndpoint): number {
  // biome-ignore lint/suspicious/noExplicitAny: read cluster state
  return (ep.state as any).descriptor.deviceTypeList[0].deviceType;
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

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hamh-bemlight-"));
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

async function observe(manager: BridgeEndpointManager) {
  // the retry only runs while observing; the deferred refresh must not dial
  // the fake connection
  // biome-ignore lint/suspicious/noExplicitAny: drive the private hook
  (manager as any).observingRequested = true;
  vi.spyOn(manager, "startObserving").mockResolvedValue(undefined);
}

async function settled(manager: BridgeEndpointManager) {
  await new Promise((r) => setTimeout(r, 50));
  // biome-ignore lint/suspicious/noExplicitAny: reach the retry flag
  await until(() => !(manager as any).mappingSync.retryPending);
}

describe("light shape rebuild", () => {
  it("upgrades a light mounted unavailable, never downgrades it", async () => {
    const ha = makeHa("unavailable", {});
    const { manager, registry } = await buildManager(ha);
    await manager.refreshDevices();
    const first = lightEndpoint(manager);
    expect(deviceType(first)).toBe(ON_OFF);
    await observe(manager);

    ha.states[LIGHT].state = "off";
    ha.states[LIGHT].attributes = { friendly_name: "Desk", ...COLOR };
    await manager.updateStates(ha.states, new Set([LIGHT]));
    await until(() => lightEndpoint(manager) !== first);
    await settled(manager);

    const rebuilt = lightEndpoint(manager);
    expect(rebuilt).not.toBe(first);
    expect(deviceType(rebuilt)).toBe(EXTENDED_COLOR);
    // same endpoint id and number so controllers keep the device (#404)
    expect(rebuilt.id).toBe(first.id);
    expect(rebuilt.number).toBe(first.number);

    // a group whose members dropped out reports fewer modes
    const refresh = vi.spyOn(manager, "refreshDevices");
    ha.states[LIGHT].attributes = {
      friendly_name: "Desk",
      supported_color_modes: ["onoff"],
    };
    await manager.updateStates(ha.states, new Set([LIGHT]));
    await settled(manager);
    expect(refresh).not.toHaveBeenCalled();
    registry.refresh();
    await manager.refreshDevices();
    expect(lightEndpoint(manager)).toBe(rebuilt);

    // unavailable with stripped attributes
    ha.states[LIGHT].state = "unavailable";
    ha.states[LIGHT].attributes = { friendly_name: "Desk" };
    await manager.updateStates(ha.states, new Set([LIGHT]));
    await settled(manager);
    registry.refresh();
    await manager.refreshDevices();
    expect(lightEndpoint(manager)).toBe(rebuilt);
    expect(deviceType(lightEndpoint(manager))).toBe(EXTENDED_COLOR);
  });

  it("a light mounted unknown with color modes keeps its endpoint", async () => {
    const ha = makeHa("unknown", COLOR);
    const { manager, registry } = await buildManager(ha);
    await manager.refreshDevices();
    const first = lightEndpoint(manager);
    expect(deviceType(first)).toBe(EXTENDED_COLOR);
    await observe(manager);
    const refresh = vi.spyOn(manager, "refreshDevices");

    ha.states[LIGHT].state = "on";
    await manager.updateStates(ha.states, new Set([LIGHT]));
    await settled(manager);
    expect(refresh).not.toHaveBeenCalled();
    registry.refresh();
    await manager.refreshDevices();
    expect(lightEndpoint(manager)).toBe(first);
  });

  it("an on/off light that stays on/off never rebuilds", async () => {
    const ha = makeHa("off", { supported_color_modes: ["onoff"] });
    const { manager, registry } = await buildManager(ha);
    await manager.refreshDevices();
    const first = lightEndpoint(manager);
    expect(deviceType(first)).toBe(ON_OFF);
    await observe(manager);
    const refresh = vi.spyOn(manager, "refreshDevices");

    ha.states[LIGHT].state = "on";
    await manager.updateStates(ha.states, new Set([LIGHT]));
    ha.states[LIGHT].state = "unavailable";
    ha.states[LIGHT].attributes = { friendly_name: "Desk" };
    await manager.updateStates(ha.states, new Set([LIGHT]));
    ha.states[LIGHT].state = "off";
    ha.states[LIGHT].attributes = {
      friendly_name: "Desk",
      supported_color_modes: ["onoff"],
    };
    await manager.updateStates(ha.states, new Set([LIGHT]));
    await settled(manager);
    expect(refresh).not.toHaveBeenCalled();
    registry.refresh();
    await manager.refreshDevices();
    expect(lightEndpoint(manager)).toBe(first);
  });
});

// #604: an integration that starts after the bridge serves an unavailable
// placeholder without state attributes, so the clusters built from
// current_humidity and battery were missing until the next restart.
describe("clusters built from state attributes", () => {
  const HEAT = {
    hvac_modes: ["off", "heat"],
    min_temp: 5,
    max_temp: 30,
    supported_features: 1,
  };
  const HUMIDITY = "relativeHumidityMeasurement";
  const BATTERY = "powerSource";

  async function mount(
    entityId: string,
    attributes: Record<string, unknown>,
    mapping?: EntityMappingConfig,
    flags = {},
    others: Record<string, Record<string, unknown>> = {},
  ) {
    const ha = makeHa("unavailable", attributes, entityId);
    for (const [id, attrs] of Object.entries(others)) {
      const other = makeHa("70", attrs, id);
      Object.assign(ha.entities, other.entities);
      Object.assign(ha.states, other.states);
    }
    const { manager, registry } = await buildManager(ha, mapping, flags);
    await manager.refreshDevices();
    await observe(manager);
    const refresh = vi.spyOn(manager, "refreshDevices");
    // a state batch, then the registry poll that follows sooner or later
    const push = async (state: string, extra: Record<string, unknown>) => {
      ha.states[entityId] = {
        ...ha.states[entityId],
        state,
        attributes: { friendly_name: "Desk", ...attributes, ...extra },
      };
      await manager.updateStates(ha.states, new Set([entityId]));
      await settled(manager);
      const rebuilds = refresh.mock.calls.length;
      registry.refresh();
      await manager.refreshDevices();
      refresh.mockClear();
      return rebuilds;
    };
    return { push, endpoint: () => endpointOf(manager, entityId) };
  }

  it.each([
    ["climate.hall", HEAT, "heat", { current_humidity: 44 }, HUMIDITY],
    [
      "humidifier.hall",
      { min_humidity: 30, max_humidity: 80, supported_features: 0 },
      "on",
      { current_humidity: 40 },
      HUMIDITY,
    ],
    [
      "cover.hall",
      { supported_features: 15 },
      "open",
      { current_position: 40, battery_level: 70 },
      BATTERY,
    ],
    // carries a rank and a battery in one fingerprint
    ["climate.valve", HEAT, "heat", { battery: 70 }, BATTERY],
  ])("%s gains its cluster in one rebuild and keeps it", async (entityId, attributes, state, live, cluster) => {
    const { push, endpoint } = await mount(entityId, attributes);
    const first = endpoint();
    expect(first.type.behaviors).not.toHaveProperty(cluster);

    expect(await push(state, live)).toBe(1);
    const rebuilt = endpoint();
    expect(rebuilt).not.toBe(first);
    expect(rebuilt.id).toBe(first.id);
    expect(rebuilt.number).toBe(first.number);
    expect(rebuilt.type.behaviors).toHaveProperty(cluster);

    // the attribute goes away with the integration and comes back
    expect(await push("unavailable", {})).toBe(0);
    expect(await push(state, {})).toBe(0);
    expect(await push(state, live)).toBe(0);
    expect(endpoint()).toBe(rebuilt);
  });

  it("does not rebuild a device whose live state lacks the attribute", async () => {
    const { push, endpoint } = await mount("climate.hall", HEAT);
    const first = endpoint();
    expect(await push("heat", { current_humidity: null })).toBe(0);
    expect(await push("off", {})).toBe(0);
    expect(endpoint()).toBe(first);
  });

  it("does not rebuild for a cluster the build already had", async () => {
    // TARGET_HUMIDITY
    const { push, endpoint } = await mount("climate.hall", {
      ...HEAT,
      supported_features: 5,
    });
    const first = endpoint();
    expect(first.type.behaviors).toHaveProperty(HUMIDITY);
    expect(await push("heat", { current_humidity: 44 })).toBe(0);
    expect(endpoint()).toBe(first);
  });

  const SENSOR = { "sensor.level": { device_class: "battery" } };
  it.each([
    ["cover.hall", "mapped", { batteryEntity: "sensor.level" }, {}],
    ["cover.hall", "auto-mapped", undefined, { autoBatteryMapping: true }],
    [
      "binary_sensor.hall",
      "auto-mapped",
      undefined,
      { autoBatteryMapping: true },
    ],
    ["cover.hall", "disabled", { disableBatteryMapping: true }, {}],
  ])("%s with its battery %s does not rebuild for the attribute", async (entityId, kind, mapping, flags) => {
    const { push, endpoint } = await mount(
      entityId,
      {},
      mapping && { entityId, ...mapping },
      flags,
      SENSOR,
    );
    const first = endpoint();
    expect(BATTERY in first.type.behaviors).toBe(kind !== "disabled");
    expect(await push("on", { battery_level: 70 })).toBe(0);
    expect(endpoint()).toBe(first);
  });

  it("does not rebuild a device type that ignores the attribute", async () => {
    const { push, endpoint } = await mount(
      "switch.hall",
      {},
      {
        entityId: "switch.hall",
        matterDeviceType: "on_off_light",
      },
    );
    const first = endpoint();
    expect(await push("on", { battery: 70 })).toBe(0);
    expect(endpoint()).toBe(first);
  });

  describe("of a grouped entity", () => {
    const PRIMARY = "switch.hall";
    const COVER = { supported_features: 15 };

    // null = Home Assistant has the entity but no state for it yet
    async function mountGroup(
      subs: Record<string, object | null>,
      more: ComposedSubEntity[] = [],
    ) {
      const ha = makeHa("on", {}, PRIMARY);
      for (const [id, attributes] of Object.entries(subs)) {
        const other = makeHa("unavailable", { ...attributes }, id);
        Object.assign(ha.entities, other.entities);
        if (attributes) Object.assign(ha.states, other.states);
      }
      const { manager, registry } = await buildManager(
        ha,
        {
          entityId: PRIMARY,
          composedEntities: [
            ...Object.keys(subs).map((entityId) => ({ entityId })),
            ...more,
          ],
        },
        { autoComposedDevices: true },
      );
      await manager.refreshDevices();
      await observe(manager);
      const refresh = vi.spyOn(manager, "refreshDevices");
      const refreshes = () => refresh.mock.calls.length;
      const endpoint = () => endpointOf(manager, PRIMARY);
      const push = async (id: string, state: string, attributes = {}) => {
        const before = endpoint();
        ha.states[id] = makeHa(state, attributes, id).states[id];
        await manager.updateStates(ha.states, new Set([id]));
        await settled(manager);
        registry.refresh();
        await manager.refreshDevices();
        return endpoint() !== before;
      };
      const part = (index: number) =>
        [...endpoint().parts].find((p) => p.id.endsWith(`_sub_${index}`));
      return { push, endpoint, part, refreshes };
    }

    it.each([
      ["cover.sub", COVER, "open", { battery_level: 70 }, BATTERY],
      ["climate.sub", HEAT, "heat", { current_humidity: 44 }, HUMIDITY],
    ])("%s gains its cluster in one rebuild and keeps it", async (id, attributes, state, live, cluster) => {
      const { push, endpoint, part } = await mountGroup({ [id]: attributes });
      const { number } = endpoint();
      expect(part(0)!.type.behaviors).not.toHaveProperty(cluster);

      expect(await push(id, state, { ...attributes, ...live })).toBe(true);
      expect(part(0)!.type.behaviors).toHaveProperty(cluster);
      expect(endpoint().number).toBe(number);

      expect(await push(id, "unavailable", attributes)).toBe(false);
      expect(await push(id, state, attributes)).toBe(false);
      expect(await push(id, state, { ...attributes, ...live })).toBe(false);
      expect(await push(PRIMARY, "off")).toBe(false);
    });

    it("joins the device once Home Assistant has a state for it", async () => {
      const { push, endpoint, part } = await mountGroup({
        "cover.a": COVER,
        "cover.b": null,
      });
      const { number } = endpoint();
      const first = part(0)!.number;
      expect(part(1)).toBeUndefined();
      expect(await push("cover.b", "open", COVER)).toBe(true);
      expect(part(1)).toBeDefined();
      expect(endpoint().number).toBe(number);
      expect(part(0)!.number).toBe(first);
      expect(await push("cover.b", "closed", COVER)).toBe(false);
    });

    it("turns the flat stand-in into the grouped device", async () => {
      const { push, endpoint, part } = await mountGroup({ "cover.a": null });
      const { number } = endpoint();
      expect(part(0)).toBeUndefined();
      expect(await push("cover.a", "open", COVER)).toBe(true);
      expect(part(0)).toBeDefined();
      expect(endpoint().number).toBe(number);
      expect(await push("cover.a", "closed", COVER)).toBe(false);
    });

    it("joins the device once Home Assistant tells its device class", async () => {
      const { push, part } = await mountGroup({
        "cover.a": COVER,
        "sensor.a": {},
      });
      expect(part(1)).toBeUndefined();
      const attributes = {
        device_class: "temperature",
        unit_of_measurement: "°C",
      };
      expect(await push("sensor.a", "20", attributes)).toBe(true);
      expect(part(1)!.type.behaviors).toHaveProperty("temperatureMeasurement");
      expect(await push("sensor.a", "unavailable")).toBe(false);
      expect(await push("sensor.a", "21", attributes)).toBe(false);
    });

    it("counts an entity listed twice once", async () => {
      const attributes = { ...COVER, battery_level: 70 };
      // the second type has no battery
      const { push, refreshes } = await mountGroup({ "cover.a": attributes }, [
        { entityId: "cover.a", matterDeviceType: "on_off_light" },
      ]);
      for (const state of ["open", "closed", "open"]) {
        expect(await push("cover.a", state, attributes)).toBe(false);
      }
      expect(refreshes()).toBe(3);
    });

    it("stays flat without a rebuild when Matter has no type for it", async () => {
      const { push, part } = await mountGroup({ "calendar.a": {} });
      expect(await push("calendar.a", "on", { battery: 70 })).toBe(false);
      expect(await push("calendar.a", "off")).toBe(false);
      expect(part(0)).toBeUndefined();
    });
  });

  // Zigbee2MQTT brings its devices up one after another while the refresh for
  // the first one already read its snapshot.
  async function burst(
    during: (manager: BridgeEndpointManager, client: HaClient) => void,
  ) {
    // skips the pause between two refreshes
    const { setTimeout: real } = globalThis;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((
      run: () => void,
      ms = 0,
      ...args: []
    ) =>
      real(
        run,
        ms > 4_000 && ms <= 5_000 ? 0 : ms,
        ...args,
      )) as typeof setTimeout);
    const ids = [1, 2, 3, 4, 5].map((n) => `cover.c${n}`);
    const ha = makeHa("unavailable", { supported_features: 15 }, ids[0]);
    for (const id of ids.slice(1)) {
      const other = makeHa("unavailable", { supported_features: 15 }, id);
      Object.assign(ha.entities, other.entities);
      Object.assign(ha.states, other.states);
    }
    const { manager, registry } = await buildManager(ha);
    await manager.refreshDevices();
    await observe(manager);
    const refresh = vi.spyOn(manager, "refreshDevices");
    const goLive = (id: string) => {
      ha.states[id] = {
        ...ha.states[id],
        state: "open",
        attributes: { supported_features: 15, battery_level: 70 },
      };
      return manager.updateStates(ha.states, new Set([id]));
    };
    const snapshot = registry.refresh.bind(registry);
    vi.spyOn(registry, "refresh").mockImplementationOnce((...args) => {
      const result = snapshot(...args);
      for (const id of ids.slice(1)) void goLive(id);
      // biome-ignore lint/suspicious/noExplicitAny: private client
      setTimeout(() => during(manager, (manager as any).client), 0);
      return result;
    });
    await goLive(ids[0]);
    await settled(manager);
    await new Promise((r) => setTimeout(r, 50));
    const battery = ids.filter(
      (id) => BATTERY in endpointOf(manager, id).type.behaviors,
    );
    return { ids, battery, refreshes: refresh.mock.calls.length };
  }

  it("misses no device that goes live while a refresh runs", async () => {
    const { ids, battery, refreshes } = await burst(() => {});
    expect(battery).toEqual(ids);
    expect(refreshes).toBe(2);
  });

  it("leaves the rest to the registry tick when HA stops meanwhile", async () => {
    const { ids, battery, refreshes } = await burst((_, client) => {
      client.haRunning = false;
    });
    expect(battery).toEqual([ids[0]]);
    expect(refreshes).toBe(1);
  });

  it("schedules nothing after a stop", async () => {
    const { ids, battery, refreshes } = await burst((manager) =>
      manager.stopObserving(),
    );
    expect(battery).toEqual([ids[0]]);
    expect(refreshes).toBe(1);
  });

  // the tick gives up after three retries, a refresh that fails later needs
  // its own
  it("gets the cluster from the tick when the rebuild fails with no retry left", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const cover = "cover.hall";
    const ha = makeHa("unavailable", { supported_features: 15 }, cover);
    const haRegistry = new HomeAssistantRegistry(
      { runningSince: 0 } as HomeAssistantClient,
      { refreshInterval: 60 } as HomeAssistantClientProps,
    );
    Object.assign(haRegistry, {
      initialize: undefined,
      reload: async () => false,
      _entities: ha.entities,
      _states: ha.states,
      _devices: ha.devices,
      _snapshotGeneration: 1,
    });
    const { manager, registry } = await buildManager(haRegistry);
    onTestFinished(() => {
      haRegistry.disableAutoRefresh();
      vi.useRealTimers();
    });
    await manager.refreshDevices();
    await observe(manager);

    const onRefresh = vi.fn(async () => false);
    haRegistry.enableAutoRefresh(onRefresh);
    haRegistry.markRefreshIncomplete();
    const tick = () => vi.advanceTimersByTimeAsync(60_000);
    for (let i = 0; i < 4; i++) await tick();
    expect(onRefresh).toHaveBeenCalledTimes(3);

    vi.spyOn(registry, "refresh").mockImplementationOnce(() => {
      throw new Error("refresh failed");
    });
    ha.states[cover] = {
      ...ha.states[cover],
      state: "open",
      attributes: { supported_features: 15, battery_level: 70 },
    };
    await manager.updateStates(ha.states, new Set([cover]));
    await settled(manager);
    const behaviors = () => endpointOf(manager, cover).type.behaviors;
    expect(behaviors()).not.toHaveProperty(BATTERY);

    onRefresh.mockImplementation(() => manager.refreshDevices());
    await tick();
    await vi.waitFor(() => expect(behaviors()).toHaveProperty(BATTERY));
  });
});
