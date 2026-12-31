import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type HomeAssistantEntityInformation,
  LightDeviceColorMode,
} from "@home-assistant-matter-hub/common";
import { Environment, VariableService } from "@matter/general";
import { Endpoint, VendorId } from "@matter/main";
import { OnOffServer } from "@matter/main/behaviors";
import { LevelControl } from "@matter/main/clusters/level-control";
import { ServerNode } from "@matter/main/node";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LoggerService } from "../../../../core/app/logger.js";
import { BridgeDataProvider } from "../../../../services/bridges/bridge-data-provider.js";
import { HomeAssistantActions } from "../../../../services/home-assistant/home-assistant-actions.js";
import type { HomeAssistantClient } from "../../../../services/home-assistant/home-assistant-client.js";
import { HomeAssistantConfig } from "../../../../services/home-assistant/home-assistant-config.js";
import { HomeAssistantEntityBehavior } from "../../../behaviors/home-assistant-entity-behavior.js";
import { AggregatorEndpoint } from "../../aggregator-endpoint.js";
import { LightDevice } from "./index.js";

// #542: Google sends the color with a transition, then On. HA got the color
// and a bare turn_on right after it, and the bare one cut the transition short
// on a Shelly RGBW, so the light kept its old color.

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
  dir = mkdtempSync(join(tmpdir(), "hamh-542-"));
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

async function mount(entity: HomeAssistantEntityInformation) {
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
  const endpoint = new Endpoint(LightDevice({ entity } as never), {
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
const off = (e: Endpoint) => e.act((a: Agent) => a.onOff.off());

const turnOns = () => sent.filter((c) => c.service === "light.turn_on");

// Let the 100 ms debounce flush everything.
const settle = () => wait(250);

// A slow storage commit in act() must not eat the debounce window, so call
// this after mount and move the clock with tick().
const fakeClock = () =>
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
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

  // Matter still shows the light off then, so blue is only staged
  it.each([
    ["a plain level", "h", (e: Endpoint) => level(e, 75)],
    ["the lowest level", "i", (e: Endpoint) => levelWithOnOff(e, 1)],
  ])("does not send the color with %s", async (_name, id, next) => {
    const endpoint = await mount(rgbwLight(`light.lcl_${id}`, false));

    await red(endpoint);
    await next(endpoint);
    await wait(150);
    await blue(endpoint);
    await on(endpoint);
    await settle();

    const colors = turnOns().flatMap((c) => c.data.hs_color ?? []);
    expect(colors).toEqual([240, 100]);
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

  // the xy conversion is lossy, HA would get a slightly different color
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
    // the xy conversion shifts pure red a little
    const [hue] = turnOns()[0].data.hs_color as number[];
    expect(hue).toBeLessThan(20);
  });
});
