import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HomeAssistantEntityInformation } from "@home-assistant-matter-hub/common";
import { Environment, VariableService } from "@matter/general";
import { ControllerBehavior, Endpoint, VendorId } from "@matter/main";
import { Thermostat } from "@matter/main/clusters";
import { ServerNode } from "@matter/main/node";
import { Invoke } from "@matter/main/protocol";
import {
  TlvInt8,
  TlvObject,
  TlvOptionalField,
  TlvUInt8,
  TlvVoid,
} from "@matter/main/types";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BridgeDataProvider } from "../../services/bridges/bridge-data-provider.js";
import { EntityStateProvider } from "../../services/bridges/entity-state-provider.js";
import {
  type HomeAssistantAction,
  HomeAssistantActions,
} from "../../services/home-assistant/home-assistant-actions.js";
import { HomeAssistantConfig } from "../../services/home-assistant/home-assistant-config.js";
import { AggregatorEndpoint } from "../endpoints/aggregator-endpoint.js";
import {
  createLegacyEndpointType,
  type LegacyEndpointOptions,
} from "../endpoints/legacy/create-legacy-endpoint-type.js";

// #576: Google sends SetpointRaiseLower with only `amount`. matter.js used to
// answer InvalidCommand before the handler ran. These go through the real
// server decode and validation with a hand-built TLV, the matter.js client
// refuses to encode a request without mode.

let dir: string;
let env: Environment;
let counter = 0;
let server: ServerNode | undefined;
let controller: ServerNode | undefined;
let calls: HomeAssistantAction[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hamh-576-"));
  env = new Environment("test", Environment.default);
  env.get(VariableService).set("storage.path", dir);
  env.set(
    BridgeDataProvider,
    new BridgeDataProvider({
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
    } as any),
  );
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

function entity(
  entityId: string,
  value: string,
  attributes: Record<string, unknown>,
): HomeAssistantEntityInformation {
  return {
    entity_id: entityId,
    state: {
      entity_id: entityId,
      state: value,
      attributes: { friendly_name: "T", ...attributes },
      context: { id: "ctx" },
      last_changed: "2026-01-01T00:00:00",
      last_updated: "2026-01-01T00:00:00",
      // biome-ignore lint/suspicious/noExplicitAny: test fixture
    } as any,
  };
}

function climate(
  value: string,
  hvacModes: string[],
  extra: Record<string, unknown> = {},
) {
  return entity(`climate.t${counter}`, value, {
    hvac_modes: hvacModes,
    min_temp: 7,
    max_temp: 35,
    temperature: 21,
    current_temperature: 22,
    // TARGET_TEMPERATURE | TURN_OFF | TURN_ON
    supported_features: 385,
    ...extra,
  });
}

const rangeExtra = {
  // TARGET_TEMPERATURE | TARGET_TEMPERATURE_RANGE | TURN_OFF | TURN_ON
  supported_features: 387,
  temperature: null,
  target_temp_low: 20,
  target_temp_high: 24,
};

async function mount(
  info: HomeAssistantEntityInformation,
  options?: LegacyEndpointOptions,
) {
  const type = createLegacyEndpointType(
    info,
    { entityId: info.entity_id },
    undefined,
    options,
  );
  if (!type) {
    throw new Error("no endpoint type");
  }
  server = await ServerNode.create({
    // biome-ignore lint/suspicious/noExplicitAny: env valid at runtime
    environment: env as any,
    id: `576-node-${counter}`,
    network: { port: 0 },
    commissioning: { passcode: 20202021, discriminator: 3840 },
    basicInformation: { vendorId: VendorId(0xfff1), productId: 0x8000 },
  });
  const aggregator = new AggregatorEndpoint("aggregator");
  await server.add(aggregator);
  const endpoint = new Endpoint(type, { id: "thermostat" });
  await aggregator.add(endpoint);
  await server.start();
  // biome-ignore lint/suspicious/noExplicitAny: runtime state
  const port = (server.state as any).network.operationalPort as number;

  controller = await ServerNode.create(
    ServerNode.RootEndpoint.with(ControllerBehavior),
    {
      // biome-ignore lint/suspicious/noExplicitAny: env valid at runtime
      environment: env as any,
      id: `576-controller-${counter++}`,
      network: { port: 0 },
      basicInformation: { vendorId: VendorId(0xfff1), productId: 0x8001 },
    },
  );
  await controller.start();
  const client = await controller.peers.forDescriptor({
    addresses: [{ type: "udp", ip: "127.0.0.1", port }],
    deviceIdentifier: `576-${counter}`,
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
  return { endpointNo: endpoint.number, client };
}

// Optional fields so a test can leave mode or amount out of the TLV
const RaiseLowerTlv = TlvObject({
  mode: TlvOptionalField(0, TlvUInt8),
  amount: TlvOptionalField(1, TlvInt8),
});

async function raiseLower(
  // biome-ignore lint/suspicious/noExplicitAny: matter.js client API is loosely typed
  client: any,
  endpointNo: number,
  fields: { mode?: number; amount?: number },
): Promise<number> {
  const response = client.interaction.invoke(
    Invoke({
      skipValidation: true,
      commands: [
        {
          endpoint: endpointNo,
          cluster: Thermostat,
          command: {
            requestId: Thermostat.commands.setpointRaiseLower.id,
            requestSchema: RaiseLowerTlv,
            responseId: Thermostat.commands.setpointRaiseLower.id,
            responseSchema: TlvVoid,
            timed: false,
          },
          fields,
          // biome-ignore lint/suspicious/noExplicitAny: legacy command shape
        } as any,
      ],
    }),
  );
  const statuses: number[] = [];
  for await (const chunk of response) {
    for (const entry of chunk) {
      statuses.push(entry.status);
    }
  }
  return statuses[0];
}

const setTemperature = (data: Record<string, number>) => [
  { action: "climate.set_temperature", data },
];

describe("SetpointRaiseLower without mode (#576)", { timeout: 30_000 }, () => {
  it("raises the heating setpoint on a heat-only thermostat", async () => {
    const { endpointNo, client } = await mount(
      climate("heat", ["off", "heat"]),
    );
    expect(await raiseLower(client, endpointNo, { amount: 5 })).toBe(0);
    expect(calls).toEqual(setTemperature({ temperature: 21.5 }));
  });

  it("lowers the cooling setpoint on a cool-only thermostat", async () => {
    const { endpointNo, client } = await mount(
      climate("cool", ["off", "cool"], { temperature: 24 }),
    );
    expect(await raiseLower(client, endpointNo, { amount: -10 })).toBe(0);
    expect(calls).toEqual(setTemperature({ temperature: 23 }));
  });

  it("follows Heat on a heat+cool thermostat", async () => {
    const { endpointNo, client } = await mount(
      climate("heat", ["off", "heat", "cool"]),
    );
    expect(await raiseLower(client, endpointNo, { amount: 5 })).toBe(0);
    expect(calls).toEqual(setTemperature({ temperature: 21.5 }));
  });

  it("follows Cool on a heat+cool thermostat", async () => {
    const { endpointNo, client } = await mount(
      climate("cool", ["off", "heat", "cool"], { temperature: 24 }),
    );
    expect(await raiseLower(client, endpointNo, { amount: -5 })).toBe(0);
    expect(calls).toEqual(setTemperature({ temperature: 23.5 }));
  });

  it("moves both setpoints in Auto", async () => {
    const { endpointNo, client } = await mount(
      climate("heat_cool", ["off", "heat", "cool", "heat_cool"], rangeExtra),
    );
    expect(await raiseLower(client, endpointNo, { amount: 10 })).toBe(0);
    expect(calls).toEqual(
      setTemperature({ target_temp_low: 21, target_temp_high: 25 }),
    );
  });

  it("keeps an explicit mode", async () => {
    const { endpointNo, client } = await mount(
      climate("heat_cool", ["off", "heat", "cool", "heat_cool"], rangeExtra),
    );
    expect(
      await raiseLower(client, endpointNo, {
        mode: Thermostat.SetpointRaiseLowerMode.Heat,
        amount: 10,
      }),
    ).toBe(0);
    expect(calls).toEqual(
      setTemperature({ target_temp_low: 21, target_temp_high: 24 }),
    );
  });

  it("answers invalid requests with the same status as before", async () => {
    const { endpointNo, client } = await mount(
      climate("heat", ["off", "heat"]),
    );
    // InvalidCommand for a missing amount, ConstraintError for an unknown mode
    expect(await raiseLower(client, endpointNo, { mode: 0 })).toBe(133);
    expect(await raiseLower(client, endpointNo, { mode: 7, amount: 5 })).toBe(
      135,
    );
    expect(calls).toEqual([]);
  });

  it("accepts it on the Adaptive Temperature variant", async () => {
    const { endpointNo, client } = await mount(
      climate("heat", ["off", "heat", "cool", "heat_cool"], {
        supported_features: 387,
      }),
      { appleAdaptiveTemperature: true },
    );
    expect(await raiseLower(client, endpointNo, { amount: 5 })).toBe(0);
    expect(calls).toEqual(setTemperature({ temperature: 21.5 }));
  });

  it("accepts it on a water heater", async () => {
    const { endpointNo, client } = await mount(
      entity("water_heater.boiler", "eco", {
        operation_list: ["eco", "off"],
        operation_mode: "eco",
        current_temperature: 45,
        temperature: 60,
        min_temp: 30,
        max_temp: 75,
      }),
    );
    expect(await raiseLower(client, endpointNo, { amount: 10 })).toBe(0);
    expect(calls).toEqual([
      { action: "water_heater.set_temperature", data: { temperature: 61 } },
    ]);
  });
});
