import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  EntityMappingConfig,
  HomeAssistantEntityRegistry,
  HomeAssistantEntityState,
} from "@home-assistant-matter-hub/common";
import { Environment, VariableService } from "@matter/general";
import { ControllerBehavior, VendorId } from "@matter/main";
import {
  Thermostat,
  ThermostatUserInterfaceConfiguration,
} from "@matter/main/clusters";
import { ServerNode } from "@matter/main/node";
import { Write } from "@matter/main/protocol";
import { StatusCode } from "@matter/main/types";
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

// #572: an IR air conditioner switched on with its remote still reads "off"
// in HA. matter.js drops a controller write that repeats the current value
// before $Changing/$Changed fire, so Alexa's Off never reached HA.

const DEVICE = "ir-ac-dev";
let CLIMATE = "climate.ir_ac";

let dir: string;
let env: Environment;
let counter = 0;
let server: ServerNode | undefined;
let controller: ServerNode | undefined;
let calls: HomeAssistantAction[] = [];

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

function acState(
  value: string,
  extra: Record<string, unknown> = {},
): HomeAssistantEntityState {
  return {
    entity_id: CLIMATE,
    state: value,
    attributes: {
      friendly_name: "Bedroom AC",
      hvac_modes: ["off", "cool", "heat"],
      min_temp: 16,
      max_temp: 30,
      temperature: 22,
      current_temperature: 24,
      // TARGET_TEMPERATURE | TURN_OFF | TURN_ON
      supported_features: 385,
      ...extra,
    },
    context: { id: "ctx" },
    last_changed: "2026-01-01T00:00:00",
    last_updated: "2026-01-01T00:00:00",
  } as unknown as HomeAssistantEntityState;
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

function registry(
  value: string,
  extra?: Record<string, unknown>,
): BridgeRegistry {
  const haRegistry = {
    areas: new Map(),
    devices: { [DEVICE]: { id: DEVICE, name: "Bedroom AC" } },
    entities: {
      [CLIMATE]: {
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
      } as unknown as HomeAssistantEntityRegistry,
    },
    labels: [],
    states: { [CLIMATE]: acState(value, extra) },
  } as unknown as HomeAssistantRegistry;
  return new BridgeRegistry(haRegistry, dataProvider());
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hamh-572climate-"));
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

async function mount(
  value: string,
  mapping?: Partial<EntityMappingConfig>,
  extra?: Record<string, unknown>,
  domain = "climate",
) {
  CLIMATE = `${domain}.ir_ac${counter}`;
  const endpoint = await LegacyEndpoint.create(
    registry(value, extra),
    CLIMATE,
    {
      entityId: CLIMATE,
      ...mapping,
    },
  );
  expect(endpoint).toBeDefined();
  server = await ServerNode.create({
    // biome-ignore lint/suspicious/noExplicitAny: env valid at runtime
    environment: env as any,
    id: `572climate-node-${counter}`,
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
      id: `572climate-controller-${counter++}`,
      network: { port: 0 },
      basicInformation: { vendorId: VendorId(0xfff1), productId: 0x8001 },
    },
  );
  await controller.start();
  const client = await controller.peers.forDescriptor({
    addresses: [{ type: "udp", ip: "127.0.0.1", port }],
    deviceIdentifier: `572-${counter}`,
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
  calls = [];
  return { endpoint: endpoint!, client };
}

// Writes systemMode, then any extra attributes in the same request, and
// returns the systemMode status the controller sees.
async function writeMode(
  // biome-ignore lint/suspicious/noExplicitAny: matter.js client API is loosely typed
  client: any,
  endpointNo: number,
  value: Thermostat.SystemMode,
  extra: Record<string, number> = {},
): Promise<number | undefined> {
  const result = await client.interaction.write(
    Write(
      ...Object.entries({ systemMode: value, ...extra }).map(([name, v]) =>
        Write.Attribute({
          endpoint: endpointNo,
          cluster: Thermostat,
          attributes: name,
          value: v,
          // biome-ignore lint/suspicious/noExplicitAny: matter.js client API is loosely typed
        } as any),
      ),
    ),
  );
  await delay(100);
  return result[0]?.status;
}

// One write with systemMode values before and after 60 filler attributes.
// About 48 fit one message, so it is chunked. matter.js opens a new context
// per chunk; returns how many it opened.
async function chunkedModeWrite(
  // biome-ignore lint/suspicious/noExplicitAny: matter.js client API is loosely typed
  client: any,
  endpointNo: number,
  before: Thermostat.SystemMode[],
  after: Thermostat.SystemMode[],
): Promise<number> {
  const contexts = new Set<unknown>();
  // biome-ignore lint/suspicious/noExplicitAny: matter.js node protocol
  const ui = (server as any).protocol[endpointNo][
    ThermostatUserInterfaceConfiguration.Cluster.id
  ];
  const open = ui.openForWrite.bind(ui);
  ui.openForWrite = (session: unknown) => {
    contexts.add(session);
    return open(session);
  };
  const attribute = (cluster: unknown, name: string, value: number) =>
    Write.Attribute({
      endpoint: endpointNo,
      cluster,
      attributes: name,
      value,
      // biome-ignore lint/suspicious/noExplicitAny: matter.js client API is loosely typed
    } as any);
  const mode = (value: number) => attribute(Thermostat, "systemMode", value);
  await client.interaction.write(
    Write(
      ...before.map(mode),
      ...Array.from({ length: 60 }, () =>
        attribute(
          ThermostatUserInterfaceConfiguration,
          "temperatureDisplayMode",
          0,
        ),
      ),
      ...after.map(mode),
    ),
  );
  await delay(100);
  return contexts.size;
}

const thermostat = (endpoint: LegacyEndpoint) =>
  // biome-ignore lint/suspicious/noExplicitAny: read cluster state
  (endpoint.state as any).thermostat;
const modeCalls = () =>
  calls.filter((c) => c.action === "climate.set_hvac_mode");
const hvacMode = (action: HomeAssistantAction) =>
  (action.data as { hvac_mode?: string } | undefined)?.hvac_mode;

describe("repeated systemMode writes (#572)", { timeout: 30_000 }, () => {
  it("passes Off on while HA already shows off", async () => {
    const { endpoint, client } = await mount("off");
    expect(thermostat(endpoint).systemMode).toBe(Thermostat.SystemMode.Off);

    expect(
      await writeMode(client, endpoint.number, Thermostat.SystemMode.Off),
    ).toBe(StatusCode.Success);
    expect(calls).toHaveLength(1);
    expect(modeCalls()).toHaveLength(1);
    expect(hvacMode(modeCalls()[0])).toBe("off");
  });

  it("passes a repeated Off on to a water heater", async () => {
    const { endpoint, client } = await mount(
      "off",
      undefined,
      { operation_list: ["eco", "off"], operation_mode: "off" },
      "water_heater",
    );
    expect(thermostat(endpoint).systemMode).toBe(Thermostat.SystemMode.Off);

    await writeMode(client, endpoint.number, Thermostat.SystemMode.Off);
    expect(calls).toEqual([
      {
        action: "water_heater.set_operation_mode",
        data: { operation_mode: "off" },
      },
    ]);
  });

  it("keeps a repeated Off back with climateBlockOff", async () => {
    const { endpoint, client } = await mount("off", { climateBlockOff: true });
    expect(thermostat(endpoint).systemMode).toBe(Thermostat.SystemMode.Off);

    await writeMode(client, endpoint.number, Thermostat.SystemMode.Off);
    expect(calls).toEqual([]);
  });

  it("does not resend an unchanged Cool without climateForceTurnOn", async () => {
    const { endpoint, client } = await mount("cool");
    expect(thermostat(endpoint).systemMode).toBe(Thermostat.SystemMode.Cool);

    expect(
      await writeMode(client, endpoint.number, Thermostat.SystemMode.Cool),
    ).toBe(StatusCode.Success);
    expect(calls).toEqual([]);
  });

  it("resends an unchanged Cool with climateForceTurnOn", async () => {
    const { endpoint, client } = await mount("cool", {
      climateForceTurnOn: true,
    });

    await writeMode(client, endpoint.number, Thermostat.SystemMode.Cool);
    expect(calls).toHaveLength(1);
    expect(modeCalls()).toHaveLength(1);
    expect(hvacMode(modeCalls()[0])).toBe("cool");
  });

  it("sends a real change to Off exactly once", async () => {
    const { endpoint, client } = await mount("cool");

    await writeMode(client, endpoint.number, Thermostat.SystemMode.Off);
    expect(calls).toHaveLength(1);
    expect(modeCalls()).toHaveLength(1);
    expect(hvacMode(modeCalls()[0])).toBe("off");
  });

  it("drops a repeated Off once a setpoint in the same write resumed Heat", async () => {
    const { endpoint, client } = await mount("off");

    await writeMode(client, endpoint.number, Thermostat.SystemMode.Off, {
      occupiedHeatingSetpoint: 2300,
    });
    expect(thermostat(endpoint).systemMode).toBe(Thermostat.SystemMode.Heat);
    expect(calls.filter((c) => hvacMode(c) === "off")).toEqual([]);
    expect(modeCalls().map(hvacMode)).toEqual(["heat"]);
    expect(
      calls
        .filter((c) => c.action === "climate.set_temperature")
        .map((c) => c.data),
    ).toEqual([{ temperature: 23, hvac_mode: "heat" }]);
  });

  it("passes on a repeated Off from a later chunk of one write", async () => {
    const { endpoint, client } = await mount("off");

    expect(
      await chunkedModeWrite(
        client,
        endpoint.number,
        [],
        [Thermostat.SystemMode.Off],
      ),
    ).toBeGreaterThan(1);
    expect(calls).toHaveLength(1);
    expect(modeCalls().map(hvacMode)).toEqual(["off"]);
  });

  it("sends Off once when one chunked write changes to it and repeats it", async () => {
    const { endpoint, client } = await mount("cool");

    expect(
      await chunkedModeWrite(
        client,
        endpoint.number,
        [Thermostat.SystemMode.Off],
        [Thermostat.SystemMode.Off],
      ),
    ).toBeGreaterThan(1);
    expect(thermostat(endpoint).systemMode).toBe(Thermostat.SystemMode.Off);
    expect(modeCalls().map(hvacMode)).toEqual(["off"]);

    // A separate write is a new interaction and still goes out.
    await writeMode(client, endpoint.number, Thermostat.SystemMode.Off);
    expect(modeCalls().map(hvacMode)).toEqual(["off", "off"]);
  });

  // SmartIR auto+cool: HA auto below target computes Heat, which the
  // cooling-only thermostat shows as Cool.
  for (const current of [20, 25]) {
    it(`resends auto for a repeated Cool on a cooling-only unit at ${current} C`, async () => {
      const { endpoint, client } = await mount(
        "auto",
        { climateForceTurnOn: true },
        { hvac_modes: ["off", "auto", "cool"], current_temperature: current },
      );
      expect(thermostat(endpoint).systemMode).toBe(Thermostat.SystemMode.Cool);

      await writeMode(client, endpoint.number, Thermostat.SystemMode.Cool);
      expect(calls).toHaveLength(1);
      expect(modeCalls().map(hvacMode)).toEqual(["auto"]);
    });
  }

  for (const state of ["heat_cool", "auto"]) {
    it(`resends ${state} for a repeated Auto with climateForceTurnOn`, async () => {
      const { endpoint, client } = await mount(
        state,
        { climateForceTurnOn: true },
        { hvac_modes: ["off", "cool", "heat", "heat_cool", "auto"] },
      );
      expect(thermostat(endpoint).systemMode).toBe(Thermostat.SystemMode.Auto);

      await writeMode(client, endpoint.number, Thermostat.SystemMode.Auto);
      expect(calls).toHaveLength(1);
      expect(modeCalls().map(hvacMode)).toEqual([state]);
    });
  }

  it("sends nothing for a repeated mode HA does not show", async () => {
    const { endpoint, client } = await mount("off", {
      climateForceTurnOn: true,
    });

    // HA never confirms the first Cool, so the second one repeats a guess.
    await writeMode(client, endpoint.number, Thermostat.SystemMode.Cool);
    await writeMode(client, endpoint.number, Thermostat.SystemMode.Cool);
    expect(thermostat(endpoint).systemMode).toBe(Thermostat.SystemMode.Cool);
    expect(modeCalls().map(hvacMode)).toEqual(["cool"]);
  });

  it("does not take HA state updates for controller writes", async () => {
    const { endpoint } = await mount("cool", { climateForceTurnOn: true });

    await endpoint.updateStates({ [CLIMATE]: acState("cool") });
    await endpoint.updateStates({
      [CLIMATE]: acState("cool", { current_temperature: 25 }),
    });
    await delay(150);
    expect(thermostat(endpoint).systemMode).toBe(Thermostat.SystemMode.Cool);
    expect(calls).toEqual([]);
  });
});
