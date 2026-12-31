import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type HomeAssistantEntityInformation,
  LightDeviceColorMode,
} from "@home-assistant-matter-hub/common";
import { Environment, VariableService } from "@matter/general";
import { Endpoint, type EndpointType, VendorId } from "@matter/main";
import { OnOffServer } from "@matter/main/behaviors";
import { ColorControl } from "@matter/main/clusters/color-control";
import { LevelControl } from "@matter/main/clusters/level-control";
import { ServerNode } from "@matter/main/node";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// endpoint.act() counts as local, commands only fail for a remote controller
vi.mock("../../../../utils/transaction-is-offline.js", () => ({
  transactionIsOffline: () => false,
}));

import type { LoggerService } from "../../../../core/app/logger.js";
import { BridgeDataProvider } from "../../../../services/bridges/bridge-data-provider.js";
import { HomeAssistantActions } from "../../../../services/home-assistant/home-assistant-actions.js";
import type { HomeAssistantClient } from "../../../../services/home-assistant/home-assistant-client.js";
import { HomeAssistantConfig } from "../../../../services/home-assistant/home-assistant-config.js";
import { HomeAssistantEntityBehavior } from "../../../behaviors/home-assistant-entity-behavior.js";
import { AggregatorEndpoint } from "../../aggregator-endpoint.js";
import { DimmablePlugInUnitType } from "../switch/dimmable-plugin-unit.js";
import { ExtendedColorLightType } from "./devices/extended-color-light.js";
import { LightDevice } from "./index.js";

// #542: Google sends the color with a transition, then On. HA got the color
// and a bare turn_on right after it, and the bare one cut the transition short
// on a Shelly RGBW, so the light kept its old color.

let dir: string;
let env: Environment;
let sent: { service: string; data: Record<string, unknown> }[];
let counter = 0;
let server: ServerNode | undefined;

let haRunning: boolean;
let haRefuses: boolean;
let haDelay: number;

function realActions() {
  const client = {
    get haRunning() {
      return haRunning;
    },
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
          if (haDelay) await wait(haDelay);
          if (haRefuses) throw { code: "home_assistant_error" };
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
  dir = mkdtempSync(join(tmpdir(), "hamh-542-"));
  env = new Environment("test", Environment.default);
  env.get(VariableService).set("storage.path", dir);
  sent = [];
  haRunning = true;
  haRefuses = false;
  haDelay = 0;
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
  vi.useRealTimers();
  await server?.close().catch(() => {});
  server = undefined;
  rmSync(dir, { recursive: true, force: true });
});

// The reporter's Shelly Plus RGBW PM: rgbw only, blue while on.
function rgbwLight(
  entityId: string,
  on: boolean,
  extra: Record<string, unknown> = {},
): HomeAssistantEntityInformation {
  const s = {
    entity_id: entityId,
    state: on ? "on" : "off",
    attributes: {
      friendly_name: "Example",
      supported_color_modes: [LightDeviceColorMode.RGBW],
      color_mode: on ? LightDeviceColorMode.RGBW : null,
      brightness: on ? 200 : null,
      hs_color: on ? [240, 100] : null,
      rgbw_color: on ? [0, 0, 255, 0] : null,
      ...extra,
    },
    context: { id: "ctx" },
    last_changed: "2026-01-01T00:00:00",
    last_updated: "2026-01-01T00:00:00",
  };
  // biome-ignore lint/suspicious/noExplicitAny: test fixture
  return { entity_id: entityId, state: s as any };
}

const temperatureLight = (entityId: string) =>
  rgbwLight(entityId, true, {
    supported_color_modes: [LightDeviceColorMode.COLOR_TEMP],
    color_mode: LightDeviceColorMode.COLOR_TEMP,
    color_temp_kelvin: 4000,
    min_color_temp_kelvin: 2000,
    max_color_temp_kelvin: 6500,
    hs_color: null,
    rgbw_color: null,
  });

const redLight = (entityId: string) =>
  rgbwLight(entityId, true, { hs_color: [0, 100], rgbw_color: [255, 0, 0, 0] });

async function mount(
  entity: HomeAssistantEntityInformation,
  device: (state: never) => EndpointType = LightDevice,
) {
  server = await ServerNode.create({
    // biome-ignore lint/suspicious/noExplicitAny: env valid at runtime
    environment: env as any,
    id: `n542-${counter++}`,
    network: { port: 0 },
    commissioning: { passcode: 20202021, discriminator: 3840 },
    basicInformation: { vendorId: VendorId(0xfff1), productId: 0x8000 },
  });
  const aggregator = new AggregatorEndpoint("aggregator");
  await server.add(aggregator);
  const endpoint = new Endpoint(device({ entity } as never), {
    id: "light",
  });
  await aggregator.add(endpoint);
  return endpoint;
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
// what Google sends with a voice color command
const options = {
  optionsMask: { executeIfOff: true },
  optionsOverride: { executeIfOff: true },
};

// biome-ignore lint/suspicious/noExplicitAny: drive controller commands
type Agent = any;
const on = (e: Endpoint) => e.act((a: Agent) => a.onOff.on());
const red = (e: Endpoint) =>
  e.act((a: Agent) =>
    a.colorControl.moveToHueAndSaturation({
      hue: 0,
      saturation: 254,
      transitionTime: 2,
      ...options,
    }),
  );
const blue = (e: Endpoint) =>
  e.act((a: Agent) =>
    a.colorControl.moveToHueAndSaturation({
      hue: 169,
      saturation: 254,
      transitionTime: 0,
      ...options,
    }),
  );
const level = (e: Endpoint, value: number) =>
  e.act((a: Agent) =>
    a.levelControl.moveToLevel({ level: value, transitionTime: 2, ...options }),
  );

const levelWithOnOff = (e: Endpoint, value: number) =>
  e.act((a: Agent) =>
    a.levelControl.moveToLevelWithOnOff({
      level: value,
      transitionTime: 0,
      ...options,
    }),
  );

const step = (
  e: Endpoint,
  command: "step" | "stepWithOnOff",
  stepMode: LevelControl.StepMode,
) =>
  e.act((a: Agent) =>
    a.levelControl[command]({
      stepMode,
      stepSize: 50,
      transitionTime: 0,
      ...options,
    }),
  );
const temperature = (e: Endpoint, colorTemperatureMireds: number) =>
  e.act((a: Agent) =>
    a.colorControl.moveToColorTemperature({
      colorTemperatureMireds,
      transitionTime: 0,
      ...options,
    }),
  );
const xy = (e: Endpoint, colorX: number, colorY: number) =>
  e.act((a: Agent) =>
    a.colorControl.moveToColor({
      colorX,
      colorY,
      transitionTime: 0,
      ...options,
    }),
  );
const move = (
  e: Endpoint,
  command: "move" | "moveWithOnOff",
  moveMode: LevelControl.MoveMode,
  rate: number | null,
) =>
  e.act((a: Agent) => a.levelControl[command]({ moveMode, rate, ...options }));
const stop = (e: Endpoint) =>
  e.act((a: Agent) => a.levelControl.stopWithOnOff(options));
const color = (e: Endpoint, command: string, request: object) =>
  e.act((a: Agent) => a.colorControl[command]({ ...request, ...options }));
const off = (e: Endpoint) => e.act((a: Agent) => a.onOff.off());

const turnOns = () => sent.filter((c) => c.service === "light.turn_on");

// Let the 100 ms debounce flush everything.
const settle = () => wait(250);

// A slow storage commit in act() must not eat the debounce window, so call
// this after mount and move the clock with tick().
const fakeClock = () =>
  vi.useFakeTimers({
    toFake: [
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
      "Date",
    ],
  });
const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const report = (e: Endpoint, entity: HomeAssistantEntityInformation) =>
  e.setStateOf(HomeAssistantEntityBehavior, { entity });

describe("#542 color then On from Google", () => {
  it("sends only the color when the light is already on", async () => {
    const endpoint = await mount(rgbwLight("light.l542a", true));

    await red(endpoint);
    await wait(3);
    await on(endpoint);
    await settle();

    expect(turnOns()).toEqual([
      {
        service: "light.turn_on",
        data: { hs_color: [0, 100], transition: 0.2 },
      },
    ]);
  });

  it("drops the On after a level change on a light that is on", async () => {
    const endpoint = await mount(rgbwLight("light.l542b", true));

    await level(endpoint, 100);
    await wait(3);
    await on(endpoint);
    await settle();

    expect(turnOns()).toHaveLength(1);
    expect(turnOns()[0].data).toMatchObject({ transition: 0.2 });
  });

  it("turns an off light on with the color in one call", async () => {
    const endpoint = await mount(rgbwLight("light.l542c", false));

    await red(endpoint);
    await wait(3);
    await on(endpoint);
    await settle();

    expect(turnOns()).toEqual([
      {
        service: "light.turn_on",
        data: { hs_color: [0, 100], transition: 0.2 },
      },
    ]);
  });

  // #453: some lights only switch on through the bare On
  it("keeps the On while HA still reports the light off", async () => {
    const endpoint = await mount(rgbwLight("light.l542d", false));

    await level(endpoint, 100);
    await wait(3);
    await on(endpoint);
    await settle();

    expect(turnOns()).toHaveLength(2);
    expect(turnOns()).toContainEqual({ service: "light.turn_on", data: {} });
  });

  it("keeps the second On of On, level, On while HA still reports off", async () => {
    const endpoint = await mount(rgbwLight("light.l542g", false));

    // the level drops the first On (#491), Matter already shows on
    await on(endpoint);
    await wait(3);
    await level(endpoint, 100);
    await wait(3);
    await on(endpoint);
    await settle();

    // a slow commit can let the first On out as well, so no exact count
    expect(turnOns().some((c) => c.data.brightness != null)).toBe(true);
    expect(turnOns()).toContainEqual({ service: "light.turn_on", data: {} });
  });

  it("keeps the On while Matter still shows the light off", async () => {
    const endpoint = await mount(rgbwLight("light.l542h", true));
    // HA has not caught up with an earlier off yet
    await endpoint.setStateOf(OnOffServer, { onOff: false });

    await level(endpoint, 100);
    await wait(3);
    await on(endpoint);
    await settle();

    expect(turnOns()).toHaveLength(2);
    expect(turnOns()).toContainEqual({ service: "light.turn_on", data: {} });
  });

  it("keeps the On for a light whose state HA only assumes", async () => {
    const endpoint = await mount(
      rgbwLight("light.l542e", true, { assumed_state: true }),
    );

    await red(endpoint);
    await wait(3);
    await on(endpoint);
    await settle();

    expect(turnOns()).toHaveLength(2);
    expect(turnOns()).toContainEqual({ service: "light.turn_on", data: {} });
  });

  it("still sends a plain On to a light that is on", async () => {
    const endpoint = await mount(rgbwLight("light.l542f", true));

    await on(endpoint);
    await settle();

    expect(turnOns()).toEqual([{ service: "light.turn_on", data: {} }]);
  });
});

describe("color then level on a light that is off", () => {
  it("turns the light on with the color and the level in one call", async () => {
    const endpoint = await mount(rgbwLight("light.lcl_a", false));

    await red(endpoint);
    await wait(3);
    await levelWithOnOff(endpoint, 100);
    await settle();

    // without the transition of the color, the level asked for none
    expect(turnOns()).toEqual([
      {
        service: "light.turn_on",
        data: { hs_color: [0, 100], brightness: 100 },
      },
    ]);
  });

  it.each([
    ["a plain level", "h", (e: Endpoint) => level(e, 75)],
    ["the lowest level", "i", (e: Endpoint) => levelWithOnOff(e, 1)],
  ])("sends the color with %s and then a newer one", async (_name, id, next) => {
    const endpoint = await mount(rgbwLight(`light.lcl_${id}`, false));

    await red(endpoint);
    await next(endpoint);
    expect(endpoint.stateOf(OnOffServer).onOff).toBe(true);
    await wait(150);
    await blue(endpoint);
    await on(endpoint);
    await settle();

    const colors = turnOns().flatMap((c) => c.data.hs_color ?? []);
    expect(colors.slice(0, 2)).toEqual([0, 100]);
    expect(colors.slice(-2)).toEqual([240, 100]);
  });

  it("stays one call when an On follows", async () => {
    const endpoint = await mount(rgbwLight("light.lcl_b", false));

    fakeClock();
    await red(endpoint);
    await tick(3);
    await levelWithOnOff(endpoint, 100);
    await tick(3);
    await on(endpoint);
    await tick(300);

    expect(turnOns()).toEqual([
      {
        service: "light.turn_on",
        data: { hs_color: [0, 100], transition: 0.2, brightness: 100 },
      },
    ]);
  });

  // the order Google sends for a color with a brightness
  it("sends the color once when an On comes before the level", async () => {
    const endpoint = await mount(rgbwLight("light.lcl_d", false));

    await red(endpoint);
    await wait(10);
    await on(endpoint);
    await wait(350);
    await levelWithOnOff(endpoint, 127);
    await settle();

    expect(turnOns()).toEqual([
      {
        service: "light.turn_on",
        data: { hs_color: [0, 100], transition: 0.2 },
      },
      { service: "light.turn_on", data: { brightness: 128 } },
    ]);
  });

  // HA has not reported the light on yet, so the first color is still staged
  it.each([
    ["a level", "e", (e: Endpoint) => levelWithOnOff(e, 50)],
    ["an On", "f", on],
  ])("keeps a newer color when %s follows", async (_name, id, next) => {
    const endpoint = await mount(rgbwLight(`light.lcl_${id}`, false));

    await red(endpoint);
    await levelWithOnOff(endpoint, 100);
    await wait(150);
    await blue(endpoint);
    await wait(150);
    await next(endpoint);
    await settle();

    const colors = turnOns().flatMap((c) => c.data.hs_color ?? []);
    expect(colors.slice(0, 2)).toEqual([0, 100]);
    expect(colors.slice(-2)).toEqual([240, 100]);
  });

  // HA still shows the light on and blue, right after the Off
  it("goes back to the color HA still shows", async () => {
    const endpoint = await mount(rgbwLight("light.lcl_g", true));

    await off(endpoint);
    await red(endpoint);
    await blue(endpoint);
    await on(endpoint);
    await levelWithOnOff(endpoint, 100);
    await settle();

    const colors = turnOns().flatMap((c) => c.data.hs_color ?? []);
    expect(colors).toEqual([240, 100]);
  });

  it("does not repeat the color on a later level", async () => {
    const endpoint = await mount(rgbwLight("light.lcl_c", false));

    await red(endpoint);
    await levelWithOnOff(endpoint, 100);
    await settle();
    await endpoint.setStateOf(HomeAssistantEntityBehavior, {
      entity: rgbwLight("light.lcl_c", true),
    });
    sent.length = 0;

    await levelWithOnOff(endpoint, 50);
    await settle();

    expect(turnOns()).toEqual([
      { service: "light.turn_on", data: { brightness: 50 } },
    ]);
  });

  it("goes back to the color temperature HA still shows", async () => {
    const endpoint = await mount(temperatureLight("light.lcl_j"));

    fakeClock();
    await off(endpoint);
    await temperature(endpoint, 400);
    await tick(3100);
    await temperature(endpoint, 250);
    await on(endpoint);
    await tick(300);

    expect(turnOns()).toEqual([
      { service: "light.turn_on", data: { color_temp_kelvin: 4000 } },
    ]);
  });

  it("turns back on with the level HA still shows after an Off", async () => {
    const endpoint = await mount(rgbwLight("light.lcl_k", true));

    fakeClock();
    await off(endpoint);
    await red(endpoint);
    // past the #434 window, HA has not reported the off yet
    await tick(1100);
    await levelWithOnOff(endpoint, 199);
    await tick(300);

    expect(turnOns()).toEqual([
      {
        service: "light.turn_on",
        data: { hs_color: [0, 100], brightness: 200 },
      },
    ]);
    expect(endpoint.stateOf(OnOffServer).onOff).toBe(true);
  });

  it.each([
    ["the remembered level", "l", 100, 151],
    ["full brightness", "m", 254, 255],
  ])("steps up from %s with the color", async (_name, id, from, brightness) => {
    const endpoint = await mount(rgbwLight(`light.lcl_${id}`, false));
    await endpoint.setStateOf("levelControl", { currentLevel: from });

    fakeClock();
    await red(endpoint);
    await step(endpoint, "stepWithOnOff", LevelControl.StepMode.Up);
    await tick(300);

    expect(turnOns()).toEqual([
      { service: "light.turn_on", data: { hs_color: [0, 100], brightness } },
    ]);
    expect(endpoint.stateOf(OnOffServer).onOff).toBe(true);
  });

  it("stays off with a step down or a plain step", async () => {
    const endpoint = await mount(rgbwLight("light.lcl_n", false));
    await endpoint.setStateOf("levelControl", { currentLevel: 100 });

    fakeClock();
    await step(endpoint, "stepWithOnOff", LevelControl.StepMode.Down);
    await step(endpoint, "step", LevelControl.StepMode.Up);
    await tick(300);

    expect(sent).toEqual([]);
  });

  // some lights keep their brightness while off
  it("stays off with a step that does not set OnOff", async () => {
    const endpoint = await mount(
      rgbwLight("light.lcl_ac", false, { brightness: 101 }),
    );

    fakeClock();
    await step(endpoint, "step", LevelControl.StepMode.Up);
    await step(endpoint, "stepWithOnOff", LevelControl.StepMode.Down);
    await tick(300);
    expect(sent).toEqual([]);

    await step(endpoint, "stepWithOnOff", LevelControl.StepMode.Up);
    await tick(300);
    expect(turnOns().map((c) => c.data)).toEqual([{ brightness: 152 }]);
  });

  it("does not step up a switch shown as a light", async () => {
    const endpoint = await mount(rgbwLight("switch.lcl_r", false));

    fakeClock();
    await step(endpoint, "stepWithOnOff", LevelControl.StepMode.Up);
    await tick(300);

    expect(sent).toEqual([]);
    expect(endpoint.stateOf(OnOffServer).onOff).toBe(false);
  });

  it("keeps the saturation of a staged color for a later hue", async () => {
    const endpoint = await mount(rgbwLight("light.lcl_o", false));

    fakeClock();
    await red(endpoint);
    await tick(3100);
    await report(endpoint, rgbwLight("light.lcl_o", false, { effect: "none" }));
    await tick(10);
    await endpoint.act((a: Agent) =>
      a.colorControl.moveToHue({
        hue: 169,
        direction: 0,
        transitionTime: 0,
        ...options,
      }),
    );
    await on(endpoint);
    await tick(300);

    expect(turnOns()).toEqual([
      { service: "light.turn_on", data: { hs_color: [240, 100] } },
    ]);
  });

  it("does not take an off report for a confirmed color", async () => {
    const endpoint = await mount(rgbwLight("light.lcl_p", false));

    fakeClock();
    // white is what an off report without color looks like
    await endpoint.act((a: Agent) =>
      a.colorControl.moveToHueAndSaturation({
        hue: 0,
        saturation: 0,
        transitionTime: 0,
        ...options,
      }),
    );
    await report(endpoint, rgbwLight("light.lcl_p", false, { effect: "none" }));
    await tick(10);
    await on(endpoint);
    // HA turns on with the old color first
    await report(endpoint, rgbwLight("light.lcl_p", true));
    await tick(10);

    expect(endpoint.stateOf("colorControl")).toMatchObject({
      currentHue: 0,
      currentSaturation: 0,
    });
  });

  // The same light on a second bridge, built right after a color command
  it("starts a second endpoint while a color is on its way", async () => {
    const entity = rgbwLight("light.lcl_q", true);
    const endpoint = await mount(entity);
    await red(endpoint);

    const second = new Endpoint(LightDevice({ entity } as never), {
      id: "second",
    });
    await endpoint.owner?.add(second);

    expect(second.stateOf("colorControl")).toMatchObject({
      colorMode: 0,
      currentHue: 169,
      currentSaturation: 254,
    });
  });

  it("shows no saturation when a light that is on turns white", async () => {
    const endpoint = await mount(redLight("light.lcl_s"));

    await report(
      endpoint,
      rgbwLight("light.lcl_s", true, {
        color_mode: LightDeviceColorMode.WHITE,
        hs_color: null,
        rgbw_color: null,
      }),
    );

    await vi.waitFor(() =>
      expect(endpoint.stateOf("colorControl")).toMatchObject({
        currentSaturation: 0,
      }),
    );
  });

  it.each([
    [
      "color temperature",
      "t",
      (e: Endpoint) => temperature(e, 400),
      { colorMode: 2, colorTemperatureMireds: 400 },
    ],
    [
      "xy color",
      "u",
      (e: Endpoint) => xy(e, 10000, 5000),
      { colorMode: 1, currentX: 10000, currentY: 5000 },
    ],
  ])("keeps a staged %s when HA reports off", async (_n, id, stage, shown) => {
    const endpoint = await mount(redLight(`light.lcl_${id}`));

    fakeClock();
    await off(endpoint);
    await stage(endpoint);
    await tick(3100);
    await report(endpoint, rgbwLight(`light.lcl_${id}`, false));
    await tick(10);

    expect(endpoint.stateOf("colorControl")).toMatchObject(shown);
  });

  it("does not send an xy color HA already shows", async () => {
    const endpoint = await mount(rgbwLight("light.lcl_ab", true));
    const { currentX, currentY } = endpoint.stateOf("colorControl") as {
      currentX: number;
      currentY: number;
    };

    fakeClock();
    await xy(endpoint, currentX, currentY);
    await xy(endpoint, currentX, currentY);
    await tick(300);

    expect(sent).toEqual([]);
    expect(endpoint.stateOf("colorControl")).toMatchObject({
      currentX,
      currentY,
    });
  });

  // left over from when the light still had color
  it("corrects a hue mode on a temperature light that is off", async () => {
    const attributes = {
      supported_color_modes: [LightDeviceColorMode.COLOR_TEMP],
    };
    const endpoint = await mount(rgbwLight("light.ct_a", false, attributes));
    await endpoint.setStateOf("colorControl", { colorMode: 0 });

    await report(
      endpoint,
      rgbwLight("light.ct_a", false, { ...attributes, effect: "none" }),
    );

    await vi.waitFor(() =>
      expect(endpoint.stateOf("colorControl")).toMatchObject({ colorMode: 2 }),
    );
  });

  it("sends a color HA still shows behind a newer one", async () => {
    const endpoint = await mount(rgbwLight("light.lcl_v", true));

    fakeClock();
    await red(endpoint);
    await tick(20);
    await blue(endpoint);
    await tick(300);

    expect(turnOns().at(-1)?.data).toMatchObject({ hs_color: [240, 100] });
  });

  it("sends a color temperature HA still shows behind a newer one", async () => {
    const endpoint = await mount(temperatureLight("light.lcl_w"));

    fakeClock();
    await temperature(endpoint, 400);
    await tick(20);
    await temperature(endpoint, 250);
    await tick(300);

    expect(turnOns().at(-1)?.data).toEqual({ color_temp_kelvin: 4000 });
  });

  it.each([
    [
      "a staged temperature",
      "x",
      async (e: Endpoint) => {
        await off(e);
        await temperature(e, 250);
      },
    ],
    // the attributes survive that, the staged color does not
    [
      "a restart",
      "y",
      async (e: Endpoint) => {
        await report(e, rgbwLight("light.lcl_y", false));
        await tick(10);
        await e.setStateOf("colorControl", {
          colorMode: 1,
          currentX: 41943,
          currentY: 21627,
        });
      },
    ],
  ])("sends the xy color Matter still holds after %s", async (_n, id, before) => {
    const endpoint = await mount(redLight(`light.lcl_${id}`));

    fakeClock();
    await before(endpoint);
    await xy(endpoint, 41943, 21627);
    await on(endpoint);
    await tick(300);

    expect(turnOns()).toHaveLength(1);
    // 0.64/0.33 is the sRGB red, a little less than HA's
    const [hue] = turnOns()[0].data.hs_color as number[];
    expect(hue).toBeLessThan(20);
  });
});

describe("hold to dim", () => {
  const { Up, Down } = LevelControl.MoveMode;

  it("dims up in one transition and stops where it got to", async () => {
    const endpoint = await mount(
      rgbwLight("light.move_a", true, { brightness: 54 }),
    );

    fakeClock();
    await move(endpoint, "moveWithOnOff", Up, 50);
    expect(endpoint.stateOf("levelControl")).toMatchObject({
      currentLevel: 254,
    });
    await tick(1000);
    // HA follows the fade, here it is just at the level Stop asks for
    await report(
      endpoint,
      rgbwLight("light.move_a", true, { brightness: 255 }),
    );
    await report(
      endpoint,
      rgbwLight("light.move_a", true, { brightness: 104 }),
    );
    await tick(0);
    await stop(endpoint);
    expect(endpoint.stateOf("levelControl")).toMatchObject({
      currentLevel: 104,
    });
    await tick(300);
    await stop(endpoint);
    await tick(300);

    expect(sent).toEqual([
      { service: "light.turn_on", data: { brightness: 255, transition: 4 } },
      { service: "light.turn_on", data: { brightness: 104, transition: 0 } },
    ]);
  });

  it("dims to the lowest level and stays on with a plain move", async () => {
    const endpoint = await mount(
      rgbwLight("light.move_b", true, { brightness: 101 }),
    );

    fakeClock();
    await move(endpoint, "move", Down, 50);
    await tick(3000);
    await stop(endpoint);
    await tick(300);

    expect(sent).toEqual([
      { service: "light.turn_on", data: { brightness: 1, transition: 2 } },
    ]);
    expect(endpoint.stateOf(OnOffServer).onOff).toBe(true);
  });

  it("fades out with OnOff and comes back when stopped before", async () => {
    const endpoint = await mount(
      rgbwLight("light.move_c", true, { brightness: 101 }),
    );

    fakeClock();
    await move(endpoint, "moveWithOnOff", Down, 50);
    expect(endpoint.stateOf(OnOffServer).onOff).toBe(false);
    await tick(500);
    await report(endpoint, rgbwLight("light.move_c", false));
    await tick(500);
    await stop(endpoint);
    await tick(300);

    expect(sent).toEqual([
      { service: "light.turn_off", data: { transition: 2 } },
      { service: "light.turn_on", data: { brightness: 51, transition: 0 } },
    ]);
    expect(endpoint.stateOf(OnOffServer).onOff).toBe(true);
  });

  it("starts over from the level a running move got to", async () => {
    const endpoint = await mount(
      rgbwLight("light.move_d", true, { brightness: 54 }),
    );

    fakeClock();
    await move(endpoint, "move", Up, 50);
    await tick(1000);
    await move(endpoint, "move", Down, 103);
    await tick(300);

    expect(turnOns().at(-1)?.data).toEqual({ brightness: 1, transition: 1 });
  });

  it("stays off when an Off comes during the fade", async () => {
    const endpoint = await mount(rgbwLight("light.move_m", true));

    fakeClock();
    await move(endpoint, "moveWithOnOff", Down, 50);
    await tick(1000);
    await off(endpoint);
    // past the #434 window
    await tick(1500);
    await stop(endpoint);
    await tick(300);

    expect(turnOns()).toEqual([]);
    expect(endpoint.stateOf(OnOffServer).onOff).toBe(false);
  });

  it("has nothing left to stop after HA refused the move", async () => {
    const endpoint = await mount(
      rgbwLight("light.move_n", true, { brightness: 54 }),
    );

    fakeClock();
    haRefuses = true;
    await move(endpoint, "move", Up, 50);
    await tick(300);
    haRefuses = false;
    await stop(endpoint);
    await tick(300);

    expect(sent).toHaveLength(1);
  });

  it("stops after an On that was dropped", async () => {
    const endpoint = await mount(
      rgbwLight("light.move_o", true, { brightness: 54 }),
    );

    fakeClock();
    await move(endpoint, "moveWithOnOff", Up, 50);
    await tick(1000);
    await on(endpoint);
    await tick(300);
    await stop(endpoint);
    await tick(300);

    expect(sent.map((c) => c.data)).toEqual([
      { brightness: 255, transition: 4 },
      { brightness: 119, transition: 0 },
    ]);
  });

  it("does not hand the transition of the move to the next level", async () => {
    const endpoint = await mount(
      rgbwLight("light.move_q", true, { brightness: 54 }),
    );

    fakeClock();
    await move(endpoint, "move", Up, 50);
    await tick(60);
    await levelWithOnOff(endpoint, 100);
    await tick(300);
    await move(endpoint, "move", Up, 154);
    await tick(60);
    await step(endpoint, "step", LevelControl.StepMode.Up);
    await tick(300);

    expect(sent.map((c) => c.data)).toEqual([
      { brightness: 100, transition: 0 },
      { brightness: 160, transition: 0 },
    ]);
  });

  it("can repeat a Stop that HA could not take", async () => {
    const endpoint = await mount(
      rgbwLight("light.move_r", true, { brightness: 54 }),
    );

    fakeClock();
    await move(endpoint, "move", Up, 50);
    await tick(1000);
    haRunning = false;
    await expect((async () => stop(endpoint))()).rejects.toThrow(
      "not reachable",
    );
    haRunning = true;
    await stop(endpoint);
    await tick(300);

    expect(sent.at(-1)?.data).toEqual({ brightness: 104, transition: 0 });
  });

  // OnOff is false during the fade, matter.js would drop these
  it.each([
    ["stop", {}, 150],
    ["moveToLevel", { level: 100, transitionTime: 0 }, 100],
    ["step", { stepMode: 0, stepSize: 20, transitionTime: 0 }, 170],
    ["move", { moveMode: 0, rate: null }, 255],
  ])("takes a %s without ExecuteIfOff during the fade", async (command, request, brightness) => {
    const endpoint = await mount(rgbwLight(`light.fade_${command}`, true));

    fakeClock();
    await move(endpoint, "moveWithOnOff", Down, 100);
    await tick(500);
    await endpoint.act((a: Agent) =>
      a.levelControl[command]({
        ...request,
        optionsMask: { executeIfOff: true },
        optionsOverride: {},
      }),
    );
    await tick(300);

    expect(sent.at(-1)?.data).toMatchObject({ brightness, transition: 0 });
    expect(endpoint.stateOf(OnOffServer).onOff).toBe(true);
  });

  it.each([
    ["u", Down, 200, 255],
    ["v", Up, 100, 5],
  ])("forgets a move HA has overruled (%s)", async (id, mode, from, to) => {
    const light = (brightness: number) =>
      rgbwLight(`light.over_${id}`, true, { brightness });
    const endpoint = await mount(light(from));

    fakeClock();
    await move(endpoint, "move", mode, 2);
    await tick(5000);
    await report(endpoint, light(to));
    await tick(10);
    sent.length = 0;
    await stop(endpoint);
    await tick(300);

    expect(sent).toEqual([]);
  });

  // The off of the fade itself comes at once, last_changed tells it apart
  const offAt = (entityId: string, lastChanged: string) => {
    const entity = rgbwLight(entityId, false);
    entity.state.last_changed = lastChanged;
    return entity;
  };

  it.each([
    ["late", "a", [], 3500, []],
    ["after a level on the way", "b", [185], 1000, []],
    ["at once", "c", [], 100, [{ brightness: 181, transition: 0 }]],
    [
      "after the level of the start",
      "d",
      [198],
      100,
      [{ brightness: 181, transition: 0 }],
    ],
    [
      "after the lowest level",
      "e",
      [1],
      100,
      [{ brightness: 181, transition: 0 }],
    ],
  ])("a fade is over once HA reports off %s", async (_name, id, levels, at, stopped) => {
    const entityId = `light.wall_${id}`;
    const endpoint = await mount(rgbwLight(entityId, true));

    fakeClock();
    await move(endpoint, "moveWithOnOff", Down, 20);
    await tick(at - 50);
    for (const brightness of levels) {
      await report(endpoint, rgbwLight(entityId, true, { brightness }));
      await tick(10);
    }
    await tick(50 - 10 * levels.length);
    await report(endpoint, offAt(entityId, "2026-01-01T00:01:00"));
    await tick(at < 1000 ? 850 : 100);
    await stop(endpoint);
    await tick(300);

    expect(turnOns().map((c) => c.data)).toEqual(stopped);
  });

  it.each([
    ["the first of two steps", "i", [170, 221]],
    ["the last step", "j", [170]],
  ])("does not take the late report of %s for a level on the way", async (_name, id, levels) => {
    const entityId = `light.wall_${id}`;
    const light = (brightness: number) =>
      rgbwLight(entityId, true, { brightness });
    const endpoint = await mount(light(120));

    fakeClock();
    await step(endpoint, "step", LevelControl.StepMode.Up);
    await tick(300);
    await step(endpoint, "step", LevelControl.StepMode.Up);
    await tick(200);
    await move(endpoint, "moveWithOnOff", Down, 40);
    await tick(100);
    for (const brightness of levels) {
      await report(endpoint, light(brightness));
      await tick(10);
    }
    await report(endpoint, offAt(entityId, "2026-01-01T00:01:00"));
    await tick(900 - 10 * levels.length);
    await stop(endpoint);
    await tick(300);

    expect(sent.at(-1)?.data).toEqual({ brightness: 181, transition: 0 });
  });

  it("takes back a level on the way once HA shows the start", async () => {
    const id = "light.wall_k";
    const light = (brightness: number) => rgbwLight(id, true, { brightness });
    const endpoint = await mount(light(120));

    fakeClock();
    await level(endpoint, 221);
    await tick(200);
    await move(endpoint, "moveWithOnOff", Down, 40);
    await tick(500);
    await report(endpoint, light(213));
    await tick(10);
    await report(endpoint, light(222));
    await tick(10);
    await report(endpoint, offAt(id, "2026-01-01T00:01:00"));
    await tick(80);
    await stop(endpoint);
    await tick(300);

    expect(sent.at(-1)?.data).toEqual({ brightness: 198, transition: 0 });
  });

  it("does not take a rounded start for a level on the way", async () => {
    const id = "light.wall_h";
    const endpoint = await mount(rgbwLight(id, true, { brightness: 120 }));

    fakeClock();
    await level(endpoint, 200);
    await tick(200);
    await move(endpoint, "moveWithOnOff", Down, 20);
    await tick(100);
    await report(endpoint, rgbwLight(id, true, { brightness: 198 }));
    await tick(10);
    await report(endpoint, offAt(id, "2026-01-01T00:01:00"));
    await tick(890);
    await stop(endpoint);
    await tick(300);

    expect(sent.at(-1)?.data).toEqual({ brightness: 181, transition: 0 });
  });

  it("does not take an off it knows for a new one", async () => {
    const id = "light.wall_f";
    const endpoint = await mount(rgbwLight(id, true));

    fakeClock();
    await move(endpoint, "moveWithOnOff", Down, 20);
    await tick(100);
    await report(endpoint, offAt(id, "2026-01-01T00:01:00"));
    await tick(900);
    // a new move over the fade that HA already shows as off
    await move(endpoint, "moveWithOnOff", Down, 20);
    await tick(3900);
    const again = offAt(id, "2026-01-01T00:01:00");
    again.state.last_updated = "2026-01-01T00:01:05";
    await report(endpoint, again);
    await tick(100);
    await stop(endpoint);
    await tick(300);

    expect(turnOns().map((c) => c.data)).toEqual([
      { brightness: 99, transition: 0 },
    ]);
  });

  it("does not take the mean of a group for a level on the way", async () => {
    const id = "light.wall_g";
    const group = { entity_id: ["light.a", "light.b"] };
    const endpoint = await mount(rgbwLight(id, true, group));

    fakeClock();
    await move(endpoint, "moveWithOnOff", Down, 20);
    await tick(100);
    await report(endpoint, rgbwLight(id, true, { ...group, brightness: 100 }));
    await tick(10);
    await report(endpoint, offAt(id, "2026-01-01T00:01:00"));
    await tick(890);
    await stop(endpoint);
    await tick(300);

    expect(turnOns()).toHaveLength(1);
  });

  it.each([
    ["the level from before is late", "x", [120], 1],
    ["HA has caught up and goes back there", "y", [200, 120], 0],
    ["HA shows another one", "z", [60], 0],
  ])("a Stop after another level and a move: %s", async (_name, id, levels, calls) => {
    const light = (brightness: number, last_updated = "") => {
      const entity = rgbwLight(`light.over_${id}`, true, { brightness });
      entity.state.last_updated = last_updated;
      return entity;
    };
    const endpoint = await mount(light(120));

    fakeClock();
    await level(endpoint, 200);
    await tick(200);
    await move(endpoint, "move", Up, 5);
    await tick(3200);
    for (const [i, brightness] of levels.entries()) {
      await report(endpoint, light(brightness, `${i}`));
      await tick(10);
    }
    sent.length = 0;
    await stop(endpoint);
    await tick(300);

    expect(sent).toHaveLength(calls);
  });

  it("stops a light group whose mean drops as a member joins", async () => {
    const group = (brightness: number) =>
      rgbwLight("light.over_w", true, {
        brightness,
        entity_id: ["light.a", "light.b"],
      });
    const endpoint = await mount(group(200));

    fakeClock();
    await move(endpoint, "moveWithOnOff", Up, 8);
    await tick(3100);
    await report(endpoint, group(115));
    await tick(900);
    await stop(endpoint);
    await tick(300);

    expect(sent.at(-1)?.data).toEqual({ brightness: 232, transition: 0 });
  });

  it("stops a fade right after an Off and On", async () => {
    const endpoint = await mount(rgbwLight("light.move_s", true));

    fakeClock();
    await off(endpoint);
    await on(endpoint);
    await tick(150);
    await move(endpoint, "moveWithOnOff", Down, 100);
    await tick(500);
    await stop(endpoint);
    await tick(300);

    expect(sent.at(-1)?.data).toEqual({ brightness: 150, transition: 0 });
    expect(endpoint.stateOf(OnOffServer).onOff).toBe(true);
  });

  it.each([
    [
      "move",
      "t",
      (e: Endpoint) => move(e, "move", Up, 154),
      { brightness: 255, transition: 1 },
    ],
    [
      "step",
      "u",
      (e: Endpoint) => step(e, "step", LevelControl.StepMode.Down),
      { brightness: 50, transition: 0 },
    ],
  ])("takes a plain %s during the fade", async (_name, id, next, data) => {
    const endpoint = await mount(rgbwLight(`light.move_${id}`, true));

    fakeClock();
    await move(endpoint, "moveWithOnOff", Down, 100);
    await tick(300);
    await report(endpoint, rgbwLight(`light.move_${id}`, false));
    await tick(690);
    await next(endpoint);
    await tick(300);

    expect(turnOns().at(-1)?.data).toEqual(data);
    expect(endpoint.stateOf(OnOffServer).onOff).toBe(true);
  });

  it("turns off at once without a rate", async () => {
    const endpoint = await mount(rgbwLight("light.move_e", true));

    fakeClock();
    await move(endpoint, "move", Down, 50);
    await move(endpoint, "moveWithOnOff", Down, null);
    await tick(300);
    sent.length = 0;
    await stop(endpoint);
    await tick(300);

    expect(sent).toEqual([]);
    expect(endpoint.stateOf(OnOffServer).onOff).toBe(false);
  });

  it("turns an off light on from the lowest level with the color", async () => {
    const endpoint = await mount(rgbwLight("light.move_f", false));
    await endpoint.setStateOf("levelControl", { currentLevel: 100 });

    fakeClock();
    await off(endpoint);
    await tick(300);
    sent.length = 0;
    await red(endpoint);
    await move(endpoint, "moveWithOnOff", Up, 253);
    expect(endpoint.stateOf(OnOffServer).onOff).toBe(true);
    await tick(300);

    expect(sent).toEqual([
      {
        service: "light.turn_on",
        data: { hs_color: [0, 100], brightness: 255, transition: 1 },
      },
    ]);
  });

  it("leaves an off light off", async () => {
    const endpoint = await mount(rgbwLight("light.move_g", false));

    fakeClock();
    await move(endpoint, "move", Up, 50);
    await move(endpoint, "move", Down, 50);
    await move(endpoint, "moveWithOnOff", Down, 50);
    await stop(endpoint);
    await tick(300);

    expect(sent).toEqual([]);
  });

  it.each([
    [
      "an On",
      "h",
      // later ones go out, HA ends the fade then
      async (e: Endpoint) => {
        await tick(1500);
        await on(e);
      },
    ],
    ["an Off", "i", off],
    ["a level", "j", (e: Endpoint) => level(e, 100)],
    [
      "a step",
      "k",
      (e: Endpoint) => step(e, "step", LevelControl.StepMode.Down),
    ],
    [
      "HA turning it off",
      "l",
      (e: Endpoint) => report(e, rgbwLight("light.move_l", false)),
    ],
  ])("has nothing left to stop after %s", async (_name, id, next) => {
    const endpoint = await mount(
      rgbwLight(`light.move_${id}`, true, { brightness: 54 }),
    );

    fakeClock();
    await move(endpoint, "move", Up, 50);
    await tick(1000);
    await next(endpoint);
    await tick(300);
    sent.length = 0;
    await stop(endpoint);
    await tick(300);

    expect(sent).toEqual([]);
  });
});

describe("color steps", () => {
  const { Up, Down } = ColorControl.StepMode;

  it.each([
    ["stepHue", { stepMode: Up, stepSize: 100 }, [20, 100]],
    ["stepHue", { stepMode: Down, stepSize: 170 }, [0, 100]],
    ["stepSaturation", { stepMode: Down, stepSize: 127 }, [240, 50]],
    ["stepSaturation", { stepMode: Down, stepSize: 255 }, [240, 0]],
  ])("sends %s %o to HA", async (command, request, hs) => {
    const endpoint = await mount(rgbwLight("light.step_a", true));

    await color(endpoint, command, { ...request, transitionTime: 5 });
    await settle();

    expect(sent).toEqual([
      { service: "light.turn_on", data: { hs_color: hs, transition: 0.5 } },
    ]);
  });

  it("sends stepColor to HA and stays inside the range", async () => {
    const endpoint = await mount(redLight("light.step_b"));

    await color(endpoint, "stepColor", {
      stepX: 32767,
      stepY: -32768,
      transitionTime: 0,
    });
    await settle();

    expect(turnOns()).toHaveLength(1);
    expect(turnOns()[0].data).toHaveProperty("hs_color");
    expect(endpoint.stateOf("colorControl")).toMatchObject({
      currentX: 65279,
      currentY: 0,
    });
  });

  // Blue converts to the warmest value, HA still needs the command
  it("steps from a color to a temperature at the end of the range", async () => {
    const endpoint = await mount(
      rgbwLight("light.step_f", true, {
        supported_color_modes: [
          LightDeviceColorMode.HS,
          LightDeviceColorMode.COLOR_TEMP,
        ],
        color_mode: LightDeviceColorMode.HS,
        min_color_temp_kelvin: 2000,
        max_color_temp_kelvin: 6500,
      }),
    );

    await color(endpoint, "stepColorTemperature", {
      stepMode: Up,
      stepSize: 20,
      transitionTime: 0,
      colorTemperatureMinimumMireds: 0,
      colorTemperatureMaximumMireds: 0,
    });
    await settle();

    expect(turnOns().map((c) => c.data)).toEqual([{ color_temp_kelvin: 2000 }]);
  });

  it.each([
    ["no temperature", "d", null, 300],
    ["its old temperature", "e", 4000, 300],
  ])("steps a staged temperature while HA shows %s", async (_n, id, kelvin, mireds) => {
    const attributes = {
      supported_color_modes: [LightDeviceColorMode.COLOR_TEMP],
      min_color_temp_kelvin: 2000,
      max_color_temp_kelvin: 6500,
      color_temp_kelvin: kelvin,
    };
    const endpoint = await mount(
      rgbwLight(`light.step_${id}`, false, attributes),
    );

    fakeClock();
    await temperature(endpoint, 200);
    await tick(3100);
    await color(endpoint, "stepColorTemperature", {
      stepMode: Up,
      stepSize: 100,
      transitionTime: 0,
      colorTemperatureMinimumMireds: 0,
      colorTemperatureMaximumMireds: 0,
    });
    await on(endpoint);
    await tick(300);

    expect(turnOns()).toHaveLength(1);
    expect(turnOns()[0].data.color_temp_kelvin).toBeCloseTo(1e6 / mireds, 3);
  });
});

describe("hold to change color", () => {
  const { Up, Down, Stop } = ColorControl.MoveMode;
  const range = {
    colorTemperatureMinimumMireds: 0,
    colorTemperatureMaximumMireds: 0,
  };
  const bothModes = {
    supported_color_modes: [
      LightDeviceColorMode.HS,
      LightDeviceColorMode.COLOR_TEMP,
    ],
    min_color_temp_kelvin: 2000,
    max_color_temp_kelvin: 6500,
  };
  const colorOf = (e: Endpoint) =>
    // biome-ignore lint/suspicious/noExplicitAny: plain attribute read
    e.stateOf("colorControl") as any;
  const data = () => sent.map((c) => c.data);
  const degrees = (hue: number) => Math.round((hue / 254) * 360);
  // a step holds the lock until it is stored, which takes real time
  const seconds = async (e: Endpoint, n: number) => {
    for (let i = 0; i < n; i++) {
      await tick(1000);
      await e.act((a: Agent) => a.context.transaction.lock(a.colorControl));
    }
  };
  const hs = (id: string, hue: number, saturation = 100, on = true) =>
    rgbwLight(id, on, {
      ...bothModes,
      color_mode: LightDeviceColorMode.HS,
      rgbw_color: null,
      hs_color: [hue, saturation],
    });
  const kelvin = (id: string, value: number) =>
    rgbwLight(id, true, {
      ...bothModes,
      color_mode: LightDeviceColorMode.COLOR_TEMP,
      hs_color: null,
      rgbw_color: null,
      color_temp_kelvin: value,
    });

  it.each([
    ["stopMoveStep", {}],
    ["moveHue", { moveMode: Stop, rate: 0 }],
    ["moveSaturation", { moveMode: Stop, rate: 0 }],
  ])("turns the hue step by step and stops where it got to with %s", async (command, request) => {
    const endpoint = await mount(hs(`light.hold_a_${command}`, 0));

    fakeClock();
    await color(endpoint, "moveHue", { moveMode: Up, rate: 20 });
    expect(colorOf(endpoint).currentHue).toBe(20);
    await seconds(endpoint, 2);
    await tick(500);
    await color(endpoint, command, request);
    expect(colorOf(endpoint)).toMatchObject({ currentHue: 50, colorMode: 0 });
    await seconds(endpoint, 3);
    expect(
      endpoint.act((a: Agent) => a.colorControl.internal.moveTimer.isRunning),
    ).toBe(false);

    expect(data()).toEqual([
      { hs_color: [degrees(20), 100], transition: 1 },
      { hs_color: [degrees(40), 100], transition: 1 },
      { hs_color: [degrees(60), 100], transition: 1 },
      { hs_color: [degrees(50), 100], transition: 0 },
    ]);
  });

  it("takes a Stop while a step is being stored", async () => {
    const endpoint = await mount(hs("light.hold_2", 0));

    fakeClock();
    await color(endpoint, "moveHue", { moveMode: Up, rate: 20 });
    await tick(1000);
    await color(endpoint, "stopMoveStep", {});

    expect(colorOf(endpoint).currentHue).toBe(20);
  });

  it("goes round past red in both directions", async () => {
    const endpoint = await mount(hs("light.hold_b", 0));

    fakeClock();
    await color(endpoint, "moveHue", { moveMode: Down, rate: 50 });
    expect(colorOf(endpoint).currentHue).toBe(204);
    await seconds(endpoint, 1);
    expect(colorOf(endpoint).currentHue).toBe(154);
    // starts from the reached 204, not from the 154 on its way
    await color(endpoint, "moveHue", { moveMode: Up, rate: 60 });
    expect(colorOf(endpoint).currentHue).toBe(10);
  });

  it("never steps further than a light goes the right way round", async () => {
    const endpoint = await mount(hs("light.hold_c", 0));

    fakeClock();
    await color(endpoint, "moveHue", { moveMode: Up, rate: 254 });

    expect(colorOf(endpoint).currentHue).toBe(84);
  });

  it("ends a hue without a Stop after five minutes", async () => {
    const endpoint = await mount(hs("light.hold_d", 0));

    fakeClock();
    await color(endpoint, "moveHue", { moveMode: Up, rate: 1 });
    await seconds(endpoint, 299);
    expect(colorOf(endpoint).currentHue).toBe(300 - 254);
    await seconds(endpoint, 1);
    const calls = sent.length;
    await seconds(endpoint, 5);

    expect(sent).toHaveLength(calls);
    expect(colorOf(endpoint).currentHue).toBe(300 - 254);
  });

  it("ends the saturation at its limit", async () => {
    const endpoint = await mount(hs("light.hold_e", 240, 50));

    fakeClock();
    await color(endpoint, "moveSaturation", { moveMode: Up, rate: 100 });
    await seconds(endpoint, 4);
    await color(endpoint, "moveSaturation", { moveMode: Up, rate: 100 });
    await color(endpoint, "moveSaturation", { moveMode: Stop, rate: 0 });
    await seconds(endpoint, 1);

    expect(data()).toEqual([
      { hs_color: [240, 89], transition: 1 },
      { hs_color: [240, 100], transition: 0.27 },
    ]);
  });

  it("sends a slow saturation only when HA gets another value", async () => {
    const endpoint = await mount(hs("light.hold_f", 240, 0));

    fakeClock();
    await color(endpoint, "moveSaturation", { moveMode: Up, rate: 1 });
    await seconds(endpoint, 10);

    expect(sent.map((c) => (c.data.hs_color as number[])[1])).toEqual([
      1, 2, 3, 4,
    ]);
  });

  it.each([
    ["the range of the light", "g", Down, range, 153],
    [
      "the range of the command",
      "h",
      Up,
      { ...range, colorTemperatureMaximumMireds: 280 },
      280,
    ],
    [
      "where it is when that is beyond the range",
      "i",
      Up,
      { ...range, colorTemperatureMaximumMireds: 200 },
      undefined,
    ],
  ])("ends the color temperature at %s", async (_name, id, moveMode, limits, end) => {
    const endpoint = await mount(kelvin(`light.hold_${id}`, 4000));

    fakeClock();
    await color(endpoint, "moveColorTemperature", {
      moveMode,
      rate: 20,
      ...limits,
    });
    await seconds(endpoint, 8);

    expect(colorOf(endpoint).colorTemperatureMireds).toBe(end ?? 250);
    expect(sent.at(-1)?.data.color_temp_kelvin).toEqual(end && 1e6 / end);
    expect(sent).toHaveLength(end ? Math.ceil(Math.abs(end - 250) / 20) : 0);
  });

  it("moves x and y until each is at its end", async () => {
    const endpoint = await mount(hs("light.hold_j", 0));
    const { currentX, currentY } = colorOf(endpoint);

    fakeClock();
    await color(endpoint, "moveColor", { rateX: -30000, rateY: 10000 });
    await seconds(endpoint, 1);
    expect(colorOf(endpoint)).toMatchObject({
      currentX: 0,
      currentY: currentY + 20000,
      colorMode: 1,
    });
    await tick(500);
    await color(endpoint, "moveColor", { rateX: 0, rateY: 0 });
    expect(currentX).toBeLessThan(60000);
    expect(colorOf(endpoint)).toMatchObject({
      currentX: Math.max(0, currentX - 45000),
      currentY: currentY + 15000,
    });
    await seconds(endpoint, 3);

    expect(data().map((d) => d.transition)).toEqual([1, 1, 0]);
  });

  it("waits with a slow x until the color changes in HA", async () => {
    const endpoint = await mount(hs("light.hold_k", 0));

    fakeClock();
    await color(endpoint, "moveColor", { rateX: -20, rateY: 0 });
    await seconds(endpoint, 60);

    const colors = data().map((d) => JSON.stringify(d.hs_color));
    expect(colors.length).toBeGreaterThan(1);
    expect(colors.length).toBeLessThan(60);
    colors.forEach((c, i) => {
      expect(c).not.toBe(colors[i - 1]);
    });
  });

  it("keeps its position while HA reports the fade", async () => {
    const id = "light.hold_l";
    const endpoint = await mount(hs(id, 0));

    fakeClock();
    await color(endpoint, "moveHue", { moveMode: Up, rate: 3 });
    // near enough to count as the confirmation of a single command
    await report(endpoint, hs(id, degrees(1)));
    await tick(10);
    await report(endpoint, hs(id, 180));
    await tick(10);
    expect(colorOf(endpoint).currentHue).toBe(3);

    await color(endpoint, "stopMoveStep", {});
    await tick(4000);
    await report(endpoint, hs(id, 90));
    await tick(10);
    expect(colorOf(endpoint).currentHue).toBe(64);
  });

  const hue100 = [degrees(100), 100];
  it.each([
    [
      "moveToHue",
      "m",
      { hue: 100, direction: 0, transitionTime: 0 },
      { hs_color: hue100, transition: 0 },
    ],
    [
      "stepHue",
      "n",
      { stepMode: 1, stepSize: 70, transitionTime: 5 },
      { hs_color: hue100, transition: 0.5 },
    ],
    [
      "moveToSaturation",
      "o",
      { saturation: 127, transitionTime: 0 },
      { hs_color: [degrees(30), 50], transition: 0 },
    ],
    [
      "moveToColorTemperature",
      "p",
      { colorTemperatureMireds: 250, transitionTime: 0 },
      { color_temp_kelvin: 4000, transition: 0 },
    ],
  ])("ends with a %s from the reached position", async (command, id, request, last) => {
    const endpoint = await mount(hs(`light.hold_${id}`, 0));

    fakeClock();
    await color(endpoint, "moveHue", { moveMode: Up, rate: 20 });
    await seconds(endpoint, 1);
    await tick(500);
    await color(endpoint, command, request);
    await seconds(endpoint, 3);

    expect(sent).toHaveLength(3);
    expect(sent.at(-1)?.data).toEqual(last);
  });

  it("does not hand the transition of a step to the next color", async () => {
    const endpoint = await mount(hs("light.hold_q", 0));

    fakeClock();
    await color(endpoint, "moveHue", { moveMode: Up, rate: 20 });
    await tick(50);
    await temperature(endpoint, 250);
    await seconds(endpoint, 2);

    expect(data()).toEqual([{ color_temp_kelvin: 4000, transition: 0 }]);
  });

  it("sends the end of the range from a color that converts to it", async () => {
    const endpoint = await mount(hs("light.hold_3", 30));

    fakeClock();
    await color(endpoint, "moveColorTemperature", {
      moveMode: Up,
      rate: 20,
      ...range,
    });
    await seconds(endpoint, 2);

    expect(data()).toEqual([{ color_temp_kelvin: 2000 }]);
    expect(colorOf(endpoint).colorMode).toBe(2);
  });

  it("stops the move that replaced the one it was sent for", async () => {
    const endpoint = await mount(hs("light.hold_4", 40, 40));

    fakeClock();
    await color(endpoint, "moveHue", { moveMode: Up, rate: 5 });
    await tick(1000);
    await Promise.all([
      color(endpoint, "moveColorTemperature", {
        moveMode: Down,
        rate: 20,
        ...range,
      }),
      color(endpoint, "stopMoveStep", {}),
    ]);
    await seconds(endpoint, 2);

    expect(data().at(-1)).toEqual({
      color_temp_kelvin: expect.any(Number),
      transition: 0,
    });
    expect(colorOf(endpoint).colorMode).toBe(2);
  });

  it("leaves a color temperature move to its own Stop", async () => {
    const endpoint = await mount(kelvin("light.hold_r", 4000));
    const request = { moveMode: Down, rate: 10, ...range };

    fakeClock();
    await color(endpoint, "moveColorTemperature", request);
    await color(endpoint, "moveHue", { moveMode: Stop, rate: 0 });
    await seconds(endpoint, 1);
    expect(sent).toHaveLength(1);
    await color(endpoint, "moveColorTemperature", {
      ...request,
      moveMode: Stop,
      rate: 0,
    });
    await seconds(endpoint, 2);

    expect(data().at(-1)).toEqual({
      color_temp_kelvin: 1e6 / 240,
      transition: 0,
    });
  });

  it("stops where it is when a new move has no way to go", async () => {
    const endpoint = await mount(kelvin("light.hold_s", 4000));
    const request = { rate: 10, ...range };

    fakeClock();
    await color(endpoint, "moveColorTemperature", {
      moveMode: Down,
      ...request,
    });
    await seconds(endpoint, 1);
    await color(endpoint, "moveColorTemperature", {
      moveMode: Up,
      ...request,
      colorTemperatureMaximumMireds: 235,
    });
    await seconds(endpoint, 3);

    expect(data().at(-1)).toEqual({
      color_temp_kelvin: 1e6 / 240,
      transition: 0,
    });
  });

  it.each([
    ["moveHue", { moveMode: Up, rate: 20 }],
    ["moveSaturation", { moveMode: Down, rate: 20 }],
    ["moveColor", { rateX: 500, rateY: 500 }],
    ["moveColorTemperature", { moveMode: Up, rate: 20, ...range }],
  ])("changes nothing on %s while the light is off", async (command, request) => {
    const endpoint = await mount(rgbwLight("light.hold_t", false, bothModes));

    fakeClock();
    await blue(endpoint);
    const before = { ...colorOf(endpoint) };
    await color(endpoint, command, request);
    await seconds(endpoint, 2);

    expect({ ...colorOf(endpoint) }).toEqual(before);
    expect(sent).toEqual([]);
  });

  it.each([
    ["an Off", "u", off],
    [
      "HA reporting it off",
      "v",
      (e: Endpoint) => report(e, hs("light.hold_v", 0, 100, false)),
    ],
    [
      "a fade to off",
      "w",
      (e: Endpoint) =>
        move(e, "moveWithOnOff", LevelControl.MoveMode.Down, 100),
    ],
  ])("ends with %s, also when an On follows", async (_name, id, next) => {
    const endpoint = await mount(hs(`light.hold_${id}`, 0));

    fakeClock();
    await color(endpoint, "moveHue", { moveMode: Up, rate: 20 });
    await tick(200);
    await next(endpoint);
    await tick(200);
    await on(endpoint);
    await color(endpoint, "stopMoveStep", {});
    await seconds(endpoint, 3);

    expect(sent.filter((c) => c.data.hs_color)).toHaveLength(1);
  });

  it("takes back a step on its way when HA reports it off", async () => {
    const id = "light.hold_5";
    const endpoint = await mount(hs(id, 0));

    fakeClock();
    await color(endpoint, "moveHue", { moveMode: Up, rate: 20 });
    await seconds(endpoint, 1);
    await report(endpoint, hs(id, 0, 100, false));
    await seconds(endpoint, 2);

    expect(sent).toHaveLength(1);
  });

  it("keeps a level on its way when a fade to off ends it", async () => {
    const endpoint = await mount(hs("light.hold_6", 0));

    fakeClock();
    await color(endpoint, "moveHue", { moveMode: Up, rate: 20 });
    await seconds(endpoint, 1);
    await level(endpoint, 100);
    await move(endpoint, "moveWithOnOff", LevelControl.MoveMode.Down, 100);
    await seconds(endpoint, 1);

    expect(data().slice(1)).toEqual([
      { brightness: 100, transition: 0.2 },
      { transition: 0.99 },
    ]);
  });

  it("ends when switched off at the wall right after an On", async () => {
    const id = "light.hold_7";
    const endpoint = await mount(hs(id, 0));

    fakeClock();
    await on(endpoint);
    await tick(300);
    await color(endpoint, "moveHue", { moveMode: Up, rate: 20 });
    await tick(500);
    await report(endpoint, hs(id, 0, 100, false));
    await seconds(endpoint, 3);

    expect(data()).toEqual([
      {},
      { hs_color: [degrees(20), 100], transition: 1 },
    ]);
  });

  it("goes on when HA repeats the off from before the On and ends with a new one", async () => {
    const id = "light.hold_8";
    const endpoint = await mount(hs(id, 0, 100, false));

    fakeClock();
    await on(endpoint);
    await color(endpoint, "moveHue", { moveMode: Up, rate: 20 });
    await tick(200);
    await report(endpoint, hs(id, 0, 90, false));
    await seconds(endpoint, 1);

    expect(colorOf(endpoint).currentHue).toBe(40);
    // An On that goes out again makes OnOff ignore the next off
    const shownOn = hs(id, 0);
    Object.assign(shownOn.state.attributes, { assumed_state: true });
    await report(endpoint, shownOn);
    await on(endpoint);
    await tick(200);
    await report(endpoint, hs(id, 0, 100, false));
    const calls = data().length;
    await seconds(endpoint, 2);
    expect(data()).toHaveLength(calls);
  });

  it.each([
    ["at once", "x", 0, 1],
    ["after the next one was on its way", "9", 950, 2],
  ])("ends after HA refused a step %s", async (_name, id, delay, calls) => {
    const endpoint = await mount(hs(`light.hold_${id}`, 0));

    fakeClock();
    await color(endpoint, "moveHue", { moveMode: Up, rate: 20 });
    haRefuses = true;
    haDelay = delay;
    await seconds(endpoint, 5);

    expect(sent).toHaveLength(calls);
    expect(colorOf(endpoint).currentHue).toBe(0);
  });

  it("ends when HA is not reachable, and does not start then", async () => {
    const endpoint = await mount(hs("light.hold_y", 0));
    const request = { moveMode: Up, rate: 20 };

    fakeClock();
    await color(endpoint, "moveHue", request);
    await tick(500);
    haRunning = false;
    await seconds(endpoint, 1);
    haRunning = true;
    await seconds(endpoint, 2);
    expect(sent).toHaveLength(1);

    haRunning = false;
    await expect((async () => color(endpoint, "moveHue", request))())
      .rejects //
      .toThrow("not reachable");
    haRunning = true;
    await seconds(endpoint, 2);
    expect(sent).toHaveLength(1);
    // HA counts again
    await report(endpoint, hs("light.hold_y", 90));
    await tick(10);
    expect(colorOf(endpoint).currentHue).toBe(64);
  });

  it("ends with a color from another bridge or when it is removed", async () => {
    const entity = hs("light.hold_z", 0);
    const endpoint = await mount(entity);
    const second = new Endpoint(LightDevice({ entity } as never), {
      id: "second",
    });
    await endpoint.owner?.add(second);

    fakeClock();
    await color(endpoint, "moveHue", { moveMode: Up, rate: 20 });
    await seconds(endpoint, 1);
    await tick(500);
    await blue(second);
    await seconds(endpoint, 3);
    expect(data().at(-1)).toEqual({ hs_color: [240, 100] });
    expect(sent).toHaveLength(3);

    await color(second, "moveHue", { moveMode: Up, rate: 20 });
    await tick(200);
    await second.close();
    await seconds(endpoint, 3);
    expect(sent).toHaveLength(4);
  });

  it("stops at a color HA shows on the way on two bridges", async () => {
    const id = "light.hold_two";
    const entity = hs(id, 0);
    const endpoint = await mount(entity);
    const second = new Endpoint(LightDevice({ entity } as never), {
      id: "second",
    });
    await endpoint.owner?.add(second);

    fakeClock();
    await color(endpoint, "moveHue", { moveMode: Up, rate: 4 });
    await tick(500);
    // the second endpoint takes it for the confirmation
    const shown = hs(id, (2 / 254) * 360);
    await report(second, shown);
    await report(endpoint, shown);
    await tick(0);
    await color(endpoint, "stopMoveStep", {});
    await tick(300);

    expect(data().at(-1)).toEqual({
      hs_color: [degrees(2), 100],
      transition: 0,
    });
  });

  const mountTwice = async (entity: HomeAssistantEntityInformation) => {
    const endpoint = await mount(entity);
    const second = new Endpoint(LightDevice({ entity } as never), {
      id: "second",
    });
    await endpoint.owner?.add(second);
    return [endpoint, second];
  };

  it.each([
    ["with a report before the next step", "a", 0, [240]],
    ["without a new report", "b", 240, []],
  ])("shows the color another bridge ended it with %s", async (_name, id, from, reports) => {
    const entityId = `light.hold_blue_${id}`;
    const [endpoint, second] = await mountTwice(hs(entityId, from));

    fakeClock();
    await color(endpoint, "moveHue", { moveMode: Up, rate: 20 });
    await seconds(endpoint, 1);
    await tick(300);
    await blue(second);
    await tick(200);
    for (const hue of reports) {
      await report(second, hs(entityId, hue));
      await report(endpoint, hs(entityId, hue));
    }
    await seconds(endpoint, 2);

    expect(colorOf(endpoint).currentHue).toBe(169);
  });

  it.each([
    ["the color HA shows", "a", blue],
    [
      "a move that has no way to go",
      "b",
      (e: Endpoint) => color(e, "moveSaturation", { moveMode: Up, rate: 100 }),
    ],
  ])("ends with %s from another bridge", async (_name, id, next) => {
    const [endpoint, second] = await mountTwice(
      hs(`light.hold_same_${id}`, 240),
    );

    fakeClock();
    await color(endpoint, "moveSaturation", { moveMode: Down, rate: 1 });
    await tick(500);
    await next(second);
    await seconds(endpoint, 4);

    expect(data()).toEqual([{ hs_color: [240, 100] }]);
  });

  it.each([
    ["an Off", "a", 1050, off],
    ["an Off before the next step", "b", 1500, off],
    [
      "a fade to off",
      "c",
      1050,
      (e: Endpoint) =>
        move(e, "moveWithOnOff", LevelControl.MoveMode.Down, 100),
    ],
  ])("ends with %s from another bridge", async (_name, id, at, next) => {
    const [endpoint, second] = await mountTwice(hs(`light.hold_off_${id}`, 0));

    fakeClock();
    await color(endpoint, "moveHue", { moveMode: Up, rate: 20 });
    await seconds(endpoint, 1);
    await tick(at - 1000);
    const before = at < 1100 ? 1 : 2;
    await next(second);
    await seconds(endpoint, 3);

    expect(endpoint.stateOf(OnOffServer).onOff).toBe(true);
    expect(turnOns()).toHaveLength(before);
    expect(sent).toHaveLength(before + 1);
  });

  it("ends when its bridge stops, also when that starts again", async () => {
    const endpoint = await mount(hs("light.hold_stop", 0));
    await server?.start();

    await color(endpoint, "moveHue", { moveMode: Up, rate: 20 });
    await wait(200);
    await server?.stop();
    await server?.start();
    const calls = sent.length;
    expect(calls).toBeGreaterThan(0);
    await wait(2200);

    expect(sent).toHaveLength(calls);
  }, 20_000);

  it("takes the light back from a faster move it replaces", async () => {
    const endpoint = await mount(hs("light.hold_back", 0));

    fakeClock();
    await color(endpoint, "moveHue", { moveMode: Up, rate: 80 });
    await tick(500);
    await color(endpoint, "moveSaturation", { moveMode: Down, rate: 1 });
    await tick(200);

    expect(data()).toEqual([
      { hs_color: [degrees(80), 100], transition: 1 },
      { hs_color: [degrees(40), 100], transition: 1 },
    ]);
  });

  it("sends the limit when the last step comes too late", async () => {
    const endpoint = await mount(hs("light.hold_late", 240, 0));

    fakeClock();
    await color(endpoint, "moveSaturation", { moveMode: Up, rate: 100 });
    await tick(500);
    vi.setSystemTime(Date.now() + 5000);
    await seconds(endpoint, 3);

    expect(data()).toEqual([
      { hs_color: [240, 39], transition: 1 },
      { hs_color: [240, 100] },
    ]);
    expect(colorOf(endpoint).currentSaturation).toBe(254);
    expect(
      endpoint.act((a: Agent) => a.colorControl.internal.moveTimer.isRunning),
    ).toBe(false);
  });

  it("goes on with a level and an On in between", async () => {
    const endpoint = await mount(hs("light.hold_1", 0));

    fakeClock();
    await color(endpoint, "moveHue", { moveMode: Up, rate: 20 });
    await tick(500);
    await levelWithOnOff(endpoint, 100);
    await tick(200);
    await on(endpoint);
    await tick(300);
    await seconds(endpoint, 1);
    await tick(200);

    expect(data()).toEqual([
      { hs_color: [degrees(20), 100], transition: 1 },
      { brightness: 100 },
      { hs_color: [degrees(40), 100], transition: 1 },
      { hs_color: [degrees(60), 100], transition: 1 },
    ]);
  });
});

describe("a level in the same call as a color step", () => {
  const { Up } = LevelControl.MoveMode;

  it.each([
    [
      "a move before it",
      "a",
      950,
      (e: Endpoint) => move(e, "move", Up, 50),
      { brightness: 255, transition: 1.1 },
    ],
    [
      "a level behind it",
      "b",
      1050,
      (e: Endpoint) => levelWithOnOff(e, 100),
      { brightness: 100 },
    ],
  ])("keeps its own time with %s", async (_name, id, at, send, sentLevel) => {
    const endpoint = await mount(redLight(`light.both_${id}`));

    fakeClock();
    await color(endpoint, "moveHue", {
      moveMode: ColorControl.MoveMode.Up,
      rate: 20,
    });
    await tick(at);
    await send(endpoint);
    await tick(1200 - at);

    expect(sent.map((c) => c.data)).toEqual([
      { hs_color: [28, 100], transition: 1 },
      { hs_color: [57, 100], ...sentLevel },
    ]);
  });
});

describe("staged color", () => {
  it("survives an On that HA cannot take", async () => {
    const endpoint = await mount(rgbwLight("light.keep_a", false));

    await red(endpoint);
    haRunning = false;
    await expect((async () => on(endpoint))()).rejects.toThrow("not reachable");
    haRunning = true;
    await on(endpoint);
    await settle();

    expect(turnOns()).toEqual([
      {
        service: "light.turn_on",
        data: { hs_color: [0, 100], transition: 0.2 },
      },
    ]);
  });

  it.each([
    ["stays when another endpoint of the light closes", "b", false, [0, 100]],
    ["goes when its own endpoint closes", "c", true, undefined],
  ])("%s", async (_name, id, own, hs) => {
    const entity = rgbwLight(`light.keep_${id}`, false);
    const endpoint = await mount(entity);
    const second = new Endpoint(LightDevice({ entity } as never), {
      id: "second",
    });
    await endpoint.owner?.add(second);

    await red(own ? second : endpoint);
    await second.close();
    await on(endpoint);
    await settle();

    expect(turnOns()).toHaveLength(1);
    expect(turnOns()[0].data.hs_color).toEqual(hs);
  });
});

describe("dimmable plug for an entity without brightness", () => {
  const plug = (state: never) =>
    DimmablePlugInUnitType.set({ homeAssistantEntity: state });

  it.each([
    ["switch.plug_a", ["homeassistant.turn_on"]],
    ["script.plug_a", []],
    ["valve.plug_a", []],
  ])("sends a level for %s as %j", async (entityId, services) => {
    const endpoint = await mount(rgbwLight(entityId, false), plug);

    await levelWithOnOff(endpoint, 100);
    await settle();

    expect(sent.map((c) => c.service)).toEqual(services);
    expect(endpoint.stateOf(OnOffServer).onOff).toBe(false);
    expect(endpoint.stateOf("levelControl")).toMatchObject({
      currentLevel: 100,
    });
  });

  it("does not switch on for the lowest level or when it runs", async () => {
    const endpoint = await mount(rgbwLight("switch.plug_b", false), plug);

    await levelWithOnOff(endpoint, 1);
    await report(endpoint, rgbwLight("switch.plug_b", true));
    await vi.waitFor(() =>
      expect(endpoint.stateOf(OnOffServer).onOff).toBe(true),
    );
    await levelWithOnOff(endpoint, 100);
    await settle();

    expect(sent).toEqual([]);
  });
});

describe("group shown as a light", () => {
  const colorLight = (state: never) =>
    ExtendedColorLightType(true).set({ homeAssistantEntity: state });

  it("passes level and color to its lights", async () => {
    const endpoint = await mount(rgbwLight("group.a", false), colorLight);

    fakeClock();
    await red(endpoint);
    await levelWithOnOff(endpoint, 100);
    expect(endpoint.stateOf(OnOffServer).onOff).toBe(true);
    await tick(300);

    expect(sent).toEqual([
      {
        service: "light.turn_on",
        data: { hs_color: [0, 100], brightness: 100 },
      },
    ]);
  });

  it("turns every member on with the color for the lights", async () => {
    const endpoint = await mount(rgbwLight("group.b", false), colorLight);

    fakeClock();
    await red(endpoint);
    await on(endpoint);
    await tick(300);

    expect(sent).toEqual([
      { service: "light.turn_on", data: { hs_color: [0, 100] } },
      { service: "homeassistant.turn_on", data: {} },
    ]);
  });

  it("turns every member off when dimmed to off", async () => {
    const endpoint = await mount(rgbwLight("group.c", true), colorLight);

    fakeClock();
    await move(endpoint, "moveWithOnOff", LevelControl.MoveMode.Down, 50);
    await tick(300);

    expect(sent.map((c) => c.service)).toEqual(["homeassistant.turn_off"]);
  });
});

describe("scene with a level", () => {
  const red = { enhancedColorMode: 1, currentX: 45940, currentY: 19610 };
  const recall = (
    e: Endpoint,
    onOff: boolean,
    transition: number,
    order: string[],
  ) =>
    e.act((a: Agent) => {
      const values: Agent = {
        onOff: { onOff },
        levelControl: { currentLevel: 100 },
        colorControl: red,
      };
      for (const name of order) {
        // what ScenesManagement does for a RecallScene
        a.scenesManagement.internal.endpointSceneableBehaviors
          .get("name", name)
          .applyFunc.call(a[name], values[name], transition);
      }
    });
  const level = "levelControl";
  const color = "colorControl";

  it.each([
    ["a", ["onOff", level]],
    ["b", [level, "onOff"]],
  ])("keeps an off light off and has the level for the next On (%s)", async (id, order) => {
    const endpoint = await mount(rgbwLight(`light.scene_${id}`, false));

    fakeClock();
    await recall(endpoint, false, 0, order);
    await tick(300);
    expect(sent).toEqual([]);
    expect(endpoint.stateOf(OnOffServer).onOff).toBe(false);
    expect(endpoint.stateOf(level)).toMatchObject({ currentLevel: 100 });

    haRunning = false;
    await expect((async () => on(endpoint))()).rejects.toThrow("not reachable");
    haRunning = true;
    await on(endpoint);
    await tick(300);
    expect(turnOns().map((c) => c.data)).toEqual([{ brightness: 100 }]);

    await off(endpoint);
    await on(endpoint);
    await tick(300);
    expect(turnOns().at(-1)?.data).toEqual({});
  });

  it.each([
    ["c", 0, ["onOff", level, color]],
    ["d", 0, [level, color, "onOff"]],
    ["e", 0, [color, level, "onOff"]],
    ["f", 2000, ["onOff", level, color]],
    ["g", 2000, [level, color, "onOff"]],
  ])("turns an off light on with level and color (%s, %i ms)", async (id, transition, order) => {
    const endpoint = await mount(rgbwLight(`light.scene_${id}`, false));

    fakeClock();
    await recall(endpoint, true, transition, order);
    await tick(transition + 300);

    expect(turnOns()).toHaveLength(1);
    const { hs_color, brightness } = turnOns()[0].data;
    expect(brightness).toBe(100);
    expect(hs_color).toEqual([0, 100]);
    expect(endpoint.stateOf(OnOffServer).onOff).toBe(true);
  });

  it.each([
    ["j", (e: Endpoint) => levelWithOnOff(e, 200)],
    ["k", (e: Endpoint) => step(e, "stepWithOnOff", LevelControl.StepMode.Up)],
  ])("keeps the level when HA cannot take another one (%s)", async (id, next) => {
    const endpoint = await mount(rgbwLight(`light.scene_${id}`, false));

    fakeClock();
    await recall(endpoint, false, 0, [level]);
    haRunning = false;
    await expect((async () => next(endpoint))()).rejects.toThrow(
      "not reachable",
    );
    haRunning = true;
    await on(endpoint);
    await tick(300);

    expect(turnOns().map((c) => c.data)).toEqual([{ brightness: 100 }]);
  });

  it("is gone when the light was removed and added again", async () => {
    const entity = rgbwLight("light.scene_l", false);
    const endpoint = await mount(entity);
    await recall(endpoint, false, 0, [level]);
    const { owner } = endpoint;
    await endpoint.close();
    const again = new Endpoint(LightDevice({ entity } as never), {
      id: "again",
    });
    await owner?.add(again);
    await on(again);
    await settle();

    expect(turnOns()).toEqual([{ service: "light.turn_on", data: {} }]);
  });

  it("ends a running color move", async () => {
    const endpoint = await mount(redLight("light.scene_m"));

    fakeClock();
    await endpoint.act((a: Agent) =>
      a.colorControl.moveHue({ moveMode: 1, rate: 20, ...options }),
    );
    await tick(500);
    await recall(endpoint, true, 0, [color]);
    await tick(3000);

    expect(turnOns().map((c) => c.data)).toEqual([
      { hs_color: [28, 100], transition: 1 },
      { hs_color: [0, 100], transition: 0 },
    ]);
  });

  it("dims a light that is on", async () => {
    const endpoint = await mount(rgbwLight("light.scene_h", true));

    fakeClock();
    await recall(endpoint, true, 0, ["onOff", level]);
    await tick(300);

    expect(turnOns().map((c) => c.data)).toEqual([{ brightness: 100 }]);
  });

  it("is over once another level or HA turned the light on", async () => {
    const endpoint = await mount(rgbwLight("light.scene_i", false));

    fakeClock();
    await recall(endpoint, false, 0, [level]);
    await levelWithOnOff(endpoint, 200);
    await on(endpoint);
    await tick(300);
    expect(turnOns().some((c) => c.data.brightness === 100)).toBe(false);

    await off(endpoint);
    await report(endpoint, rgbwLight("light.scene_i", false));
    await tick(4000);
    await recall(endpoint, false, 0, [level]);
    await report(endpoint, rgbwLight("light.scene_i", true));
    await tick(10);
    await report(
      endpoint,
      rgbwLight("light.scene_i", true, { brightness: 201 }),
    );
    await tick(10);
    await report(endpoint, rgbwLight("light.scene_i", false));
    await tick(10);
    sent.length = 0;
    await on(endpoint);
    await tick(300);
    expect(turnOns()).toEqual([{ service: "light.turn_on", data: {} }]);
  });
});
