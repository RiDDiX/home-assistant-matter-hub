import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HomeAssistantMatcherType } from "@home-assistant-matter-hub/common";
import { Environment, type Logger, VariableService } from "@matter/general";
import { type Endpoint, VendorId } from "@matter/main";
import { ServerNode } from "@matter/main/node";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

// #545 / #549: Google stopped taking device list changes on bridges whose
// temperature endpoint also carried the humidity and pressure of its device.
// alpha.1006 gave each reading its own endpoint, this pins that shape.

const TEMP = "sensor.wallbox_temperature";
const HUM = "sensor.wallbox_humidity";
const PRES = "sensor.wallbox_pressure";

const BRIDGED_NODE = 0x0013;
const POWER_SOURCE = 0x0011;
const RELATIVE_HUMIDITY_MEASUREMENT = 0x0405;
const PRESSURE_MEASUREMENT = 0x0403;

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
}

class FakeMappingStorage {
  getMapping() {
    return undefined;
  }
  getMappingsForBridge() {
    return [];
  }
  markMappingMissing() {}
  clearMappingMissing() {}
}

function st(id: string, state: string, attributes: Record<string, unknown>) {
  return {
    entity_id: id,
    state,
    attributes: { friendly_name: id, ...attributes },
    context: { id: "ctx" },
    last_changed: "2026-01-01T00:00:00",
    last_updated: "2026-01-01T00:00:00",
  };
}

function makeHa() {
  return {
    // biome-ignore lint/suspicious/noExplicitAny: minimal registry stub
    entities: {} as Record<string, any>,
    // biome-ignore lint/suspicious/noExplicitAny: minimal registry stub
    states: {} as Record<string, any>,
    devices: { wallbox: { id: "wallbox", name: "Wallbox" } },
    areas: new Map<string, string>(),
    labels: [],
    snapshotGeneration: 1,
  };
}

function addSensor(
  ha: ReturnType<typeof makeHa>,
  id: string,
  state: string,
  deviceClass: string,
  unit: string,
) {
  ha.entities[id] = { entity_id: id, device_id: "wallbox" };
  ha.states[id] = st(id, state, {
    device_class: deviceClass,
    unit_of_measurement: unit,
    state_class: "measurement",
  });
}

let dir: string;
let server: ServerNode | undefined;
let manager: BridgeEndpointManager | undefined;

async function startBridge(ha: ReturnType<typeof makeHa>) {
  const provider = new BridgeDataProvider({
    id: "bridge-545-shape",
    name: "b",
    port: 0,
    filter: {
      include: [
        { type: HomeAssistantMatcherType.Pattern, value: "sensor.wallbox_*" },
        { type: HomeAssistantMatcherType.Pattern, value: "light.*" },
      ],
      exclude: [],
      includeMode: "any",
    },
    // autoHumidityMapping and autoPressureMapping on, autoComposedDevices off
    featureFlags: {},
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
  const env = new Environment("test", Environment.default);
  env.get(VariableService).set("storage.path", join(dir, "bridge"));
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
  server = await ServerNode.create({
    // biome-ignore lint/suspicious/noExplicitAny: env valid at runtime
    environment: env as any,
    id: "bem545-shape-node",
    network: { port: 0 },
    commissioning: { passcode: 20202021, discriminator: 3840 },
    basicInformation: { vendorId: VendorId(0xfff1), productId: 0x8000 },
  });
  // biome-ignore lint/suspicious/noExplicitAny: minimal registry stub
  const registry = new BridgeRegistry(ha as any, provider);
  manager = new BridgeEndpointManager(
    // biome-ignore lint/suspicious/noExplicitAny: client only used for observing
    { connection: {}, haRunning: true, runningSince: 0 } as any,
    registry,
    new FakeMappingStorage() as unknown as EntityMappingStorage,
    new FakeIdentityStorage() as unknown as EntityIdentityStorage,
    provider.id,
    {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    } as unknown as Logger,
  );
  await server.add(manager.root);
  await manager.refreshDevices();
  return manager;
}

function part(bem: BridgeEndpointManager, entityId: string) {
  const ep = [...bem.root.parts].find(
    (p) => (p as EntityEndpoint).entityId === entityId,
  );
  if (!ep) throw new Error(`${entityId} not mounted`);
  return ep;
}

function descriptor(ep: Endpoint) {
  // biome-ignore lint/suspicious/noExplicitAny: read descriptor state
  return (ep.state as any).descriptor as {
    deviceTypeList: { deviceType: number }[];
    serverList: number[];
    partsList: number[];
  };
}

function applicationTypes(ep: Endpoint) {
  return descriptor(ep)
    .deviceTypeList.map((t) => t.deviceType)
    .filter((t) => t !== BRIDGED_NODE && t !== POWER_SOURCE);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hamh-bem545-shape-"));
});

afterEach(async () => {
  await manager?.dispose().catch(() => {});
  await server?.close().catch(() => {});
  manager = undefined;
  server = undefined;
  rmSync(dir, { recursive: true, force: true });
});

describe("temperature, humidity and pressure of one device stay separate (#545)", () => {
  it("gives each reading its own endpoint with one device type and keeps taking new devices", async () => {
    const ha = makeHa();
    addSensor(ha, TEMP, "21.5", "temperature", "°C");
    addSensor(ha, HUM, "48", "humidity", "%");
    addSensor(ha, PRES, "1013", "pressure", "hPa");
    const bem = await startBridge(ha);

    const temp = part(bem, TEMP);
    const hum = part(bem, HUM);
    const pres = part(bem, PRES);
    expect(new Set([temp.number, hum.number, pres.number]).size).toBe(3);
    expect(applicationTypes(temp)).toEqual([0x0302]);
    expect(applicationTypes(hum)).toEqual([0x0307]);
    expect(applicationTypes(pres)).toEqual([0x0305]);
    expect(descriptor(temp).serverList).not.toContain(
      RELATIVE_HUMIDITY_MEASUREMENT,
    );
    expect(descriptor(temp).serverList).not.toContain(PRESSURE_MEASUREMENT);

    ha.entities["light.extra"] = { entity_id: "light.extra" };
    ha.states["light.extra"] = st("light.extra", "on", {
      supported_color_modes: ["onoff"],
    });
    await bem.refreshDevices();

    const light = [...bem.root.parts].find((p) => p.id === "light_extra");
    expect(light).toBeDefined();
    expect(descriptor(bem.root).partsList).toContain(light?.number);
  });
});
