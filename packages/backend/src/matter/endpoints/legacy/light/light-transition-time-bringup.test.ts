import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type HomeAssistantEntityInformation,
  LightDeviceColorMode,
} from "@home-assistant-matter-hub/common";
import { Environment, VariableService } from "@matter/general";
import { Endpoint, VendorId } from "@matter/main";
import { ServerNode } from "@matter/main/node";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { LoggerService } from "../../../../core/app/logger.js";
import { BridgeDataProvider } from "../../../../services/bridges/bridge-data-provider.js";
import { HomeAssistantActions } from "../../../../services/home-assistant/home-assistant-actions.js";
import type { HomeAssistantClient } from "../../../../services/home-assistant/home-assistant-client.js";
import { HomeAssistantConfig } from "../../../../services/home-assistant/home-assistant-config.js";
import { AggregatorEndpoint } from "../../aggregator-endpoint.js";
import { LightDevice } from "./index.js";

// The command's transitionTime (tenths) reaches HA as transition in seconds,
// from the argument matter.js passes to the Logic method, per interaction.

let dir: string;
let env: Environment;
let sent: { service: string; data: Record<string, unknown> }[];
let counter = 0;
let server: ServerNode | undefined;

function realActions() {
  const client = {
    haRunning: true,
    messageTimeoutMs: 1000,
    connection: {
      sendMessagePromise: async (message: {
        type: string;
        domain?: string;
        service?: string;
        service_data?: Record<string, unknown>;
      }) => {
        if (message.type === "call_service") {
          sent.push({
            service: `${message.domain}.${message.service}`,
            data: message.service_data ?? {},
          });
        }
        return {};
      },
    },
  } as unknown as HomeAssistantClient;
  const logger = {
    get: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
  } as unknown as LoggerService;
  return new HomeAssistantActions(logger, client, {
    retryAttempts: 1,
    retryBaseDelayMs: 1,
  });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hamh-transition-"));
  env = new Environment("test", Environment.default);
  env.get(VariableService).set("storage.path", dir);
  sent = [];
  env.set(HomeAssistantActions, realActions());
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
});

afterEach(async () => {
  await server?.close().catch(() => {});
  server = undefined;
  rmSync(dir, { recursive: true, force: true });
});

// hs + color_temp light, on at 4000 K
function colorLight(entityId: string): HomeAssistantEntityInformation {
  const s = {
    entity_id: entityId,
    state: "on",
    attributes: {
      friendly_name: "Example",
      supported_color_modes: [
        LightDeviceColorMode.HS,
        LightDeviceColorMode.COLOR_TEMP,
      ],
      color_mode: LightDeviceColorMode.COLOR_TEMP,
      brightness: 200,
      hs_color: [30, 50],
      color_temp_kelvin: 4000,
      min_color_temp_kelvin: 2000,
      max_color_temp_kelvin: 6500,
    },
    context: { id: "ctx" },
    last_changed: "2026-01-01T00:00:00",
    last_updated: "2026-01-01T00:00:00",
  };
  // biome-ignore lint/suspicious/noExplicitAny: test fixture
  return { entity_id: entityId, state: s as any };
}

async function mount(entity: HomeAssistantEntityInformation) {
  server = await ServerNode.create({
    // biome-ignore lint/suspicious/noExplicitAny: env valid at runtime
    environment: env as any,
    id: `ntransition-${counter++}`,
    network: { port: 0 },
    commissioning: { passcode: 20202021, discriminator: 3840 },
    basicInformation: { vendorId: VendorId(0xfff1), productId: 0x8000 },
  });
  const aggregator = new AggregatorEndpoint("aggregator");
  await server.add(aggregator);
  const endpoint = new Endpoint(LightDevice({ entity } as never), {
    id: "light",
  });
  await aggregator.add(endpoint);
  return endpoint;
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
// Let the 100 ms debounce flush everything.
const settle = () => wait(250);

const options = {
  optionsMask: { executeIfOff: true },
  optionsOverride: { executeIfOff: true },
};

// biome-ignore lint/suspicious/noExplicitAny: drive controller commands
type Agent = any;
const commands: Record<
  string,
  (a: Agent, transitionTime: number | null) => unknown
> = {
  moveToLevel: (a, transitionTime) =>
    a.levelControl.moveToLevel({ level: 100, transitionTime, ...options }),
  moveToLevelWithOnOff: (a, transitionTime) =>
    a.levelControl.moveToLevelWithOnOff({
      level: 100,
      transitionTime,
      ...options,
    }),
  step: (a, transitionTime) =>
    a.levelControl.step({
      stepMode: 0,
      stepSize: 20,
      transitionTime,
      ...options,
    }),
  stepWithOnOff: (a, transitionTime) =>
    a.levelControl.stepWithOnOff({
      stepMode: 0,
      stepSize: 20,
      transitionTime,
      ...options,
    }),
  // 4000 K is 250 mireds, up 50 lands on 300
  stepColorTemperature: (a, transitionTime) =>
    a.colorControl.stepColorTemperature({
      stepMode: 1,
      stepSize: 50,
      transitionTime,
      colorTemperatureMinimumMireds: 0,
      colorTemperatureMaximumMireds: 0,
      ...options,
    }),
  moveToColorTemperature: (a, transitionTime) =>
    a.colorControl.moveToColorTemperature({
      colorTemperatureMireds: 400,
      transitionTime,
      ...options,
    }),
  moveToHueAndSaturation: (a, transitionTime) =>
    a.colorControl.moveToHueAndSaturation({
      hue: 0,
      saturation: 254,
      transitionTime,
      ...options,
    }),
  moveToColor: (a, transitionTime) =>
    a.colorControl.moveToColor({
      colorX: 20000,
      colorY: 20000,
      transitionTime,
      ...options,
    }),
  moveToHue: (a, transitionTime) =>
    a.colorControl.moveToHue({
      hue: 100,
      direction: 0,
      transitionTime,
      ...options,
    }),
};

const cases: [string, number | null, number | undefined][] = [
  ["moveToLevel", null, undefined],
  ["moveToLevel", 0, undefined],
  ["moveToLevel", 20, 2],
  ["moveToLevelWithOnOff", null, undefined],
  ["moveToLevelWithOnOff", 0, undefined],
  ["moveToLevelWithOnOff", 20, 2],
  ["step", 0, undefined],
  ["step", 20, 2],
  ["stepWithOnOff", 0, undefined],
  ["stepWithOnOff", 20, 2],
  ["stepColorTemperature", 0, undefined],
  ["stepColorTemperature", 20, 2],
  ["moveToColorTemperature", 0, undefined],
  ["moveToColorTemperature", 20, 2],
  ["moveToHueAndSaturation", 0, undefined],
  ["moveToHueAndSaturation", 20, 2],
  ["moveToColor", 0, undefined],
  ["moveToColor", 20, 2],
  ["moveToHue", 0, undefined],
  ["moveToHue", 20, 2],
];

describe("transitionTime to HA transition", () => {
  it.each(
    cases,
  )("%s with transitionTime %s sends transition %s", async (command, transitionTime, transition) => {
    const endpoint = await mount(colorLight(`light.tt_${counter}`));

    await endpoint.act((a: Agent) => commands[command](a, transitionTime));
    await settle();

    expect(sent).toHaveLength(1);
    expect(sent[0].service).toBe("light.turn_on");
    expect(sent[0].data.transition).toBe(transition);
    if (transition === undefined) {
      expect(sent[0].data).not.toHaveProperty("transition");
    }
  });

  it("does not carry an unused transition into a later command", async () => {
    const endpoint = await mount(colorLight(`light.tt_${counter}`));

    // 250 mireds is the 4000 K HA already shows, so nothing is sent
    await endpoint.act((a: Agent) =>
      a.colorControl.moveToColorTemperature({
        colorTemperatureMireds: 250,
        transitionTime: 50,
        ...options,
      }),
    );
    await endpoint.act((a: Agent) => commands.moveToHue(a, 0));
    await settle();

    expect(sent).toHaveLength(1);
    expect(sent[0].data).toHaveProperty("hs_color");
    expect(sent[0].data).not.toHaveProperty("transition");
  });
});
