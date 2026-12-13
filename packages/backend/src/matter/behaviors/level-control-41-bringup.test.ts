import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type HomeAssistantEntityInformation,
  LightDeviceColorMode,
} from "@home-assistant-matter-hub/common";
import { Environment, VariableService } from "@matter/general";
import {
  ControllerBehavior,
  Endpoint,
  type EndpointType,
  VendorId,
} from "@matter/main";
import { LevelControl } from "@matter/main/clusters";
import { ServerNode } from "@matter/main/node";
import { Invoke } from "@matter/main/protocol";
import {
  TlvNullable,
  TlvObject,
  TlvOptionalField,
  TlvUInt8,
  TlvUInt16,
  TlvVoid,
} from "@matter/main/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPluginEndpointType } from "../../plugins/plugin-device-factory.js";
import { BridgeDataProvider } from "../../services/bridges/bridge-data-provider.js";
import { EntityStateProvider } from "../../services/bridges/entity-state-provider.js";
import {
  type HomeAssistantAction,
  HomeAssistantActions,
} from "../../services/home-assistant/home-assistant-actions.js";
import { HomeAssistantConfig } from "../../services/home-assistant/home-assistant-config.js";
import { AggregatorEndpoint } from "../endpoints/aggregator-endpoint.js";
import { createLegacyEndpointType } from "../endpoints/legacy/create-legacy-endpoint-type.js";
import { LightDevice } from "../endpoints/legacy/light/index.js";
import { HomeAssistantEntityBehavior } from "./home-assistant-entity-behavior.js";

// #41: Google sends MoveToLevel and Step without transitionTime. These go
// through the real server decode and validation with a hand-built TLV, the
// matter.js client refuses to encode a request without it.

let dir: string;
let env: Environment;
let counter = 0;
let server: ServerNode | undefined;
let controller: ServerNode | undefined;
let calls: HomeAssistantAction[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hamh-level-41-"));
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
  state: string,
  attributes: Record<string, unknown>,
): HomeAssistantEntityInformation {
  return {
    entity_id: entityId,
    state: {
      entity_id: entityId,
      state,
      attributes: { friendly_name: "L", ...attributes },
      context: { id: "ctx" },
      last_changed: "2026-01-01T00:00:00",
      last_updated: "2026-01-01T00:00:00",
      // biome-ignore lint/suspicious/noExplicitAny: test fixture
    } as any,
  };
}

const light = () =>
  LightDevice({
    entity: entity(`light.l${counter}`, "on", {
      supported_color_modes: [LightDeviceColorMode.BRIGHTNESS],
      color_mode: LightDeviceColorMode.BRIGHTNESS,
      brightness: 128,
    }),
  } as never);

function mediaPlayer(volume = 0.2): EndpointType {
  const info = entity(`media_player.m${counter}`, "playing", {
    // VOLUME_SET | VOLUME_MUTE | TURN_ON | TURN_OFF
    supported_features: 4 | 8 | 128 | 256,
    volume_level: volume,
    is_volume_muted: false,
  });
  return createLegacyEndpointType(info, { entityId: info.entity_id })!;
}

function pluginDimmableLight(): EndpointType {
  return createPluginEndpointType("dimmable_light")!.set({
    pluginDevice: {
      device: { id: `p${counter}`, name: "P", clusters: [] },
      pluginName: "p",
    },
    // biome-ignore lint/suspicious/noExplicitAny: plugin state fixture
  } as any);
}

async function mount(type: EndpointType = light()) {
  server = await ServerNode.create({
    // biome-ignore lint/suspicious/noExplicitAny: env valid at runtime
    environment: env as any,
    id: `level-41-node-${counter}`,
    network: { port: 0 },
    commissioning: { passcode: 20202021, discriminator: 3840 },
    basicInformation: { vendorId: VendorId(0xfff1), productId: 0x8000 },
  });
  const aggregator = new AggregatorEndpoint("aggregator");
  await server.add(aggregator);
  const endpoint = new Endpoint(type, { id: "dev" });
  await aggregator.add(endpoint);
  await server.start();
  // biome-ignore lint/suspicious/noExplicitAny: runtime state
  const port = (server.state as any).network.operationalPort as number;

  controller = await ServerNode.create(
    ServerNode.RootEndpoint.with(ControllerBehavior),
    {
      // biome-ignore lint/suspicious/noExplicitAny: env valid at runtime
      environment: env as any,
      id: `level-41-controller-${counter++}`,
      network: { port: 0 },
      basicInformation: { vendorId: VendorId(0xfff1), productId: 0x8001 },
    },
  );
  await controller.start();
  const client = await controller.peers.forDescriptor({
    addresses: [{ type: "udp", ip: "127.0.0.1", port }],
    deviceIdentifier: `level-41-${counter}`,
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
  return { endpoint, endpointNo: endpoint.number, client };
}

// Optional fields so a test can leave transitionTime out of the TLV
const MoveToLevelTlv = TlvObject({
  level: TlvOptionalField(0, TlvUInt8),
  transitionTime: TlvOptionalField(1, TlvNullable(TlvUInt16)),
  optionsMask: TlvOptionalField(2, TlvUInt8),
  optionsOverride: TlvOptionalField(3, TlvUInt8),
});
const StepTlv = TlvObject({
  stepMode: TlvOptionalField(0, TlvUInt8),
  stepSize: TlvOptionalField(1, TlvUInt8),
  transitionTime: TlvOptionalField(2, TlvUInt16),
  optionsMask: TlvOptionalField(3, TlvUInt8),
  optionsOverride: TlvOptionalField(4, TlvUInt8),
});

async function invoke(
  // biome-ignore lint/suspicious/noExplicitAny: matter.js client API is loosely typed
  client: any,
  endpointNo: number,
  command: keyof typeof LevelControl.commands,
  fields: Record<string, number | null>,
): Promise<number> {
  const { id } = LevelControl.commands[command];
  const response = client.interaction.invoke(
    Invoke({
      skipValidation: true,
      commands: [
        {
          endpoint: endpointNo,
          cluster: LevelControl,
          command: {
            requestId: id,
            requestSchema: command.startsWith("moveToLevel")
              ? MoveToLevelTlv
              : StepTlv,
            responseId: id,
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

const options = { optionsMask: 0, optionsOverride: 0 };

describe("omitted transitionTime (#41)", { timeout: 30_000 }, () => {
  it.each([
    ["moveToLevel", { level: 200, ...options }, 201],
    ["moveToLevelWithOnOff", { level: 200, ...options }, 201],
    ["step", { stepMode: 0, stepSize: 20, ...options }, 148],
    ["stepWithOnOff", { stepMode: 0, stepSize: 20, ...options }, 148],
  ] as const)("accepts %s", async (command, fields, brightness) => {
    const { endpointNo, client } = await mount();
    expect(await invoke(client, endpointNo, command, fields)).toBe(0);
    await vi.waitFor(() => expect(calls.length).toBeGreaterThan(0));
    expect(calls).toEqual([{ action: "light.turn_on", data: { brightness } }]);
  });

  it("accepts it on a media player volume", async () => {
    const { endpointNo, client } = await mount(mediaPlayer());
    const fields = { level: 127, ...options };
    expect(
      await invoke(client, endpointNo, "moveToLevelWithOnOff", fields),
    ).toBe(0);
    await vi.waitFor(() => expect(calls.length).toBeGreaterThan(0));
    expect(calls).toEqual([
      { action: "media_player.volume_set", data: { volume_level: 0.5 } },
    ]);
  });

  it("accepts it on a plugin dimmable light", async () => {
    const { endpoint, endpointNo, client } = await mount(pluginDimmableLight());
    const fields = { level: 60, ...options };
    expect(
      await invoke(client, endpointNo, "moveToLevelWithOnOff", fields),
    ).toBe(0);
    // plugins get the level through currentLevel, not through an HA action
    await vi.waitFor(() =>
      // biome-ignore lint/suspicious/noExplicitAny: read cluster state
      expect((endpoint.state as any).levelControl.currentLevel).toBe(60),
    );
  });

  it("treats a null transitionTime as instant", async () => {
    const { endpointNo, client } = await mount();
    const fields = { level: 100, transitionTime: null, ...options };
    expect(await invoke(client, endpointNo, "moveToLevel", fields)).toBe(0);
    await vi.waitFor(() => expect(calls.length).toBeGreaterThan(0));
    expect(calls).toEqual([
      { action: "light.turn_on", data: { brightness: 100 } },
    ]);
  });

  it("passes an explicit transitionTime through", async () => {
    const { endpointNo, client } = await mount();
    const fields = { level: 100, transitionTime: 10, ...options };
    expect(await invoke(client, endpointNo, "moveToLevel", fields)).toBe(0);
    await vi.waitFor(() => expect(calls.length).toBeGreaterThan(0));
    expect(calls).toEqual([
      { action: "light.turn_on", data: { brightness: 100, transition: 1 } },
    ]);
  });

  // Same status as the strict TLV check answered before
  it.each([
    ["moveToLevel without level", "moveToLevel", { ...options }, 133],
    ["level 255", "moveToLevel", { level: 255, ...options }, 135],
    [
      "unknown stepMode",
      "step",
      { stepMode: 7, stepSize: 20, ...options },
      135,
    ],
  ] as const)("rejects %s like before", async (_, command, fields, status) => {
    const { endpointNo, client } = await mount();
    expect(await invoke(client, endpointNo, command, fields)).toBe(status);
    expect(calls).toEqual([]);
  });
});

describe("media player volume step", { timeout: 30_000 }, () => {
  it("steps the volume up through HA", async () => {
    const { endpointNo, client } = await mount(mediaPlayer());
    const fields = { stepMode: 0, stepSize: 20, ...options };
    expect(await invoke(client, endpointNo, "step", fields)).toBe(0);
    await vi.waitFor(() => expect(calls.length).toBeGreaterThan(0));
    expect(calls).toHaveLength(1);
    expect(calls[0].action).toBe("media_player.volume_set");
    const volume = (calls[0].data as { volume_level: number }).volume_level;
    expect(volume).toBeCloseTo((0.2 * 254 + 20) / 254, 2);
  });

  it("clamps a step down at the minimum", async () => {
    const { endpointNo, client } = await mount(mediaPlayer());
    const fields = { stepMode: 1, stepSize: 200, ...options };
    expect(await invoke(client, endpointNo, "step", fields)).toBe(0);
    await vi.waitFor(() => expect(calls.length).toBeGreaterThan(0));
    expect(calls).toEqual([
      { action: "media_player.volume_set", data: { volume_level: 0 } },
    ]);
  });

  it("sends a reversed step before HA confirms the first", async () => {
    const { endpointNo, client } = await mount(mediaPlayer(0.5));
    const up = { stepMode: 0, stepSize: 20, ...options };
    const down = { stepMode: 1, stepSize: 20, ...options };
    expect(await invoke(client, endpointNo, "step", up)).toBe(0);
    expect(await invoke(client, endpointNo, "step", down)).toBe(0);
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[0].data).toEqual({ volume_level: 147 / 254 });
    expect(calls[1]).toEqual({
      action: "media_player.volume_set",
      data: { volume_level: 0.5 },
    });
  });

  it("keeps the level when volume_level is dropped", async () => {
    const { endpoint } = await mount(mediaPlayer());
    // biome-ignore lint/suspicious/noExplicitAny: runtime state
    const state = endpoint.state as any;
    const before = state.levelControl.currentLevel;
    expect(before).toBe(Math.round(0.2 * 254));
    const entityId = state.homeAssistantEntity.entity.entity_id;
    await endpoint.setStateOf(HomeAssistantEntityBehavior, {
      entity: entity(entityId, "off", {
        supported_features: 4 | 8 | 128 | 256,
      }),
    });
    expect(state.levelControl.currentLevel).toBe(before);
  });
});
