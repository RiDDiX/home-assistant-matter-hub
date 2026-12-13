import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  HomeAssistantEntityRegistry,
  HomeAssistantEntityState,
} from "@home-assistant-matter-hub/common";
import { Environment, VariableService } from "@matter/general";
import { ControllerBehavior, VendorId } from "@matter/main";
import { Thermostat } from "@matter/main/clusters";
import { ServerNode } from "@matter/main/node";
import { Write } from "@matter/main/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BridgeDataProvider } from "../../../../services/bridges/bridge-data-provider.js";
import { BridgeRegistry } from "../../../../services/bridges/bridge-registry.js";
import { EntityStateProvider } from "../../../../services/bridges/entity-state-provider.js";
import {
  type HomeAssistantAction,
  HomeAssistantActions,
} from "../../../../services/home-assistant/home-assistant-actions.js";
import { HomeAssistantConfig } from "../../../../services/home-assistant/home-assistant-config.js";
import type { HomeAssistantRegistry } from "../../../../services/home-assistant/home-assistant-registry.js";
import { AggregatorEndpoint } from "../../aggregator-endpoint.js";
import { LegacyEndpoint } from "../legacy-endpoint.js";

// An entity without heat (auto, fan_only or dry plus off) shows as heating
// only. A Heat write from the controller must send a mode the entity offers,
// HA rejects set_hvac_mode heat there.

const DEVICE = "th-dev";
let CLIMATE = "climate.th";

let dir: string;
let env: Environment;
let counter = 0;
let server: ServerNode | undefined;
let controller: ServerNode | undefined;
let calls: HomeAssistantAction[] = [];

function registry(value: string, hvacModes: string[]): BridgeRegistry {
  const state = {
    entity_id: CLIMATE,
    state: value,
    attributes: {
      friendly_name: "TH",
      hvac_modes: hvacModes,
      min_temp: 7,
      max_temp: 35,
      temperature: 21,
      current_temperature: 22,
      // TARGET_TEMPERATURE | TURN_OFF | TURN_ON
      supported_features: 385,
    },
    context: { id: "ctx" },
    last_changed: "2026-01-01T00:00:00",
    last_updated: "2026-01-01T00:00:00",
  } as unknown as HomeAssistantEntityState;
  const entity = {
    area_id: null,
    categories: {},
    device_id: DEVICE,
    disabled_by: null,
    entity_category: null,
    entity_id: CLIMATE,
    has_entity_name: false,
    hidden_by: null,
    id: CLIMATE,
    labels: [],
    name: null,
    original_name: CLIMATE,
    platform: "test",
    translation_key: null,
    unique_id: CLIMATE,
  } as unknown as HomeAssistantEntityRegistry;
  const haRegistry = {
    areas: new Map(),
    devices: { [DEVICE]: { id: DEVICE, name: "TH" } },
    entities: { [CLIMATE]: entity },
    labels: [],
    states: { [CLIMATE]: state },
  } as unknown as HomeAssistantRegistry;
  return new BridgeRegistry(haRegistry, dataProvider());
}

function dataProvider(): BridgeDataProvider {
  return new BridgeDataProvider({
    id: "b",
    name: "b",
    port: 0,
    filter: { include: [], exclude: [], includeMode: "any" },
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

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hamh-climate-modewrite-"));
  env = new Environment("test", Environment.default);
  env.get(VariableService).set("storage.path", dir);
  env.set(BridgeDataProvider, dataProvider());
  env.set(HomeAssistantConfig, {
    unitSystem: { temperature: "°C" },
    // biome-ignore lint/suspicious/noExplicitAny: test stub
  } as any);
  calls = [];
  env.set(HomeAssistantActions, {
    call(action: HomeAssistantAction) {
      calls.push(action);
    },
    fireEvent() {},
    // biome-ignore lint/suspicious/noExplicitAny: test stub
  } as any);
  env.set(EntityStateProvider, {
    getState: () => undefined,
    getNumericState: () => null,
    getBatteryPercent: () => null,
    // biome-ignore lint/suspicious/noExplicitAny: test stub
  } as any);
});

afterEach(async () => {
  await controller?.close().catch(() => {});
  controller = undefined;
  await server?.close().catch(() => {});
  server = undefined;
  rmSync(dir, { recursive: true, force: true });
});

async function mount(value: string, hvacModes: string[]) {
  CLIMATE = `climate.th${counter}`;
  const endpoint = await LegacyEndpoint.create(
    registry(value, hvacModes),
    CLIMATE,
  );
  expect(endpoint).toBeDefined();
  server = await ServerNode.create({
    // biome-ignore lint/suspicious/noExplicitAny: env valid at runtime
    environment: env as any,
    id: `modewrite-node-${counter}`,
    network: { port: 0 },
    commissioning: { passcode: 20202021, discriminator: 3840 },
    basicInformation: { vendorId: VendorId(0xfff1), productId: 0x8000 },
  });
  const aggregator = new AggregatorEndpoint("aggregator");
  await server.add(aggregator);
  await aggregator.add(endpoint!);
  await server.start();
  // biome-ignore lint/suspicious/noExplicitAny: runtime state
  const port = (server.state as any).network.operationalPort as number;

  controller = await ServerNode.create(
    ServerNode.RootEndpoint.with(ControllerBehavior),
    {
      // biome-ignore lint/suspicious/noExplicitAny: env valid at runtime
      environment: env as any,
      id: `modewrite-controller-${counter++}`,
      network: { port: 0 },
      basicInformation: { vendorId: VendorId(0xfff1), productId: 0x8001 },
    },
  );
  await controller.start();
  const client = await controller.peers.forDescriptor({
    addresses: [{ type: "udp", ip: "127.0.0.1", port }],
    deviceIdentifier: `modewrite-${counter}`,
    D: 3840,
    CM: 1,
    // biome-ignore lint/suspicious/noExplicitAny: matter.js client API is loosely typed
  } as any);
  await client.commission({
    passcode: 20202021,
    discriminator: 3840,
    autoSubscribe: false,
    autoStateInitialize: false,
  });
  return { endpoint: endpoint!, client };
}

describe("controller SystemMode write maps to an offered HA mode", () => {
  it.each([
    [["auto", "off"], Thermostat.SystemMode.Heat, "auto"],
    [["fan_only", "off"], Thermostat.SystemMode.Heat, "fan_only"],
    [["dry", "off"], Thermostat.SystemMode.Heat, "dry"],
    [["heat", "off"], Thermostat.SystemMode.Heat, "heat"],
    [["heat", "cool", "heat_cool", "off"], Thermostat.SystemMode.Cool, "cool"],
  ] as const)(
    "%j off, write %i sends %s",
    async (hvacModes, systemMode, expected) => {
      const { endpoint, client } = await mount("off", [...hvacModes]);
      calls = [];
      await client.interaction.write(
        Write(
          Write.Attribute({
            endpoint: endpoint.number,
            cluster: Thermostat,
            attributes: "systemMode",
            value: systemMode,
            // biome-ignore lint/suspicious/noExplicitAny: matter.js client API is loosely typed
          } as any),
        ),
      );
      expect(calls.filter((c) => c.action === "climate.set_hvac_mode")).toEqual(
        [{ action: "climate.set_hvac_mode", data: { hvac_mode: expected } }],
      );
    },
    30_000,
  );
});
