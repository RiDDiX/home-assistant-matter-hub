import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  EntityMappingConfig,
  HomeAssistantEntityInformation,
} from "@home-assistant-matter-hub/common";
import { Environment, VariableService } from "@matter/general";
import { ControllerBehavior, Endpoint, VendorId } from "@matter/main";
import { FanControl, OnOff } from "@matter/main/clusters";
import { ServerNode } from "@matter/main/node";
import { Invoke, Write } from "@matter/main/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BridgeDataProvider } from "../../../../services/bridges/bridge-data-provider.js";
import {
  type HomeAssistantAction,
  HomeAssistantActions,
} from "../../../../services/home-assistant/home-assistant-actions.js";
import { HomeAssistantConfig } from "../../../../services/home-assistant/home-assistant-config.js";
import { AggregatorEndpoint } from "../../aggregator-endpoint.js";
import { updateEntityState } from "../../update-entity-state.js";
import { FanDevice } from "./index.js";

// #572: matter.js drops a controller write that repeats the current value
// before $Changed fires. A fan HA still shows off (IR fan switched on by its
// remote) never got the Off.

let dir: string;
let env: Environment;
let counter = 0;
let server: ServerNode | undefined;
let controller: ServerNode | undefined;
let calls: HomeAssistantAction[] = [];

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hamh-572fan-"));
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

function fanEntity(
  entityId: string,
  value: string,
  percentage: number,
  extra: Record<string, unknown> = {},
): HomeAssistantEntityInformation {
  return {
    entity_id: entityId,
    state: {
      entity_id: entityId,
      state: value,
      attributes: {
        friendly_name: "IR Fan",
        // SET_SPEED | TURN_OFF | TURN_ON
        supported_features: 49,
        percentage,
        ...extra,
      },
      context: { id: "ctx" },
      last_changed: "2026-01-01T00:00:00",
      last_updated: "2026-01-01T00:00:00",
      // biome-ignore lint/suspicious/noExplicitAny: test fixture
    } as any,
  };
}

async function mount(
  value: string,
  percentage: number,
  mapping: Partial<EntityMappingConfig> = {},
  extra: Record<string, unknown> = {},
) {
  const entityId = `fan.ir_fan${counter}`;
  server = await ServerNode.create({
    // biome-ignore lint/suspicious/noExplicitAny: env valid at runtime
    environment: env as any,
    id: `572fan-node-${counter}`,
    network: { port: 0 },
    commissioning: { passcode: 20202021, discriminator: 3840 },
    basicInformation: { vendorId: VendorId(0xfff1), productId: 0x8000 },
  });
  const aggregator = new AggregatorEndpoint("aggregator");
  await server.add(aggregator);
  const endpoint = new Endpoint(
    FanDevice({
      entity: fanEntity(entityId, value, percentage, extra),
      mapping: { entityId, ...mapping },
    } as never),
    { id: "fan" },
  );
  await aggregator.add(endpoint);
  await server.start();
  // biome-ignore lint/suspicious/noExplicitAny: runtime state
  const port = (server.state as any).network.operationalPort as number;

  controller = await ServerNode.create(
    ServerNode.RootEndpoint.with(ControllerBehavior),
    {
      // biome-ignore lint/suspicious/noExplicitAny: env valid at runtime
      environment: env as any,
      id: `572fan-controller-${counter++}`,
      network: { port: 0 },
      basicInformation: { vendorId: VendorId(0xfff1), productId: 0x8001 },
    },
  );
  await controller.start();
  const client = await controller.peers.forDescriptor({
    addresses: [{ type: "udp", ip: "127.0.0.1", port }],
    deviceIdentifier: `572fan-${counter}`,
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
  const write = async (...attributes: [string, number][]) => {
    // biome-ignore lint/suspicious/noExplicitAny: matter.js client API is loosely typed
    await (client as any).interaction.write(
      Write(
        ...attributes.map(([name, value]) =>
          Write.Attribute({
            endpoint: endpoint.number,
            cluster: FanControl,
            attributes: name,
            value,
            // biome-ignore lint/suspicious/noExplicitAny: matter.js client API is loosely typed
          } as any),
        ),
      ),
    );
    await delay(100);
  };
  // One request, several commands are a batched invoke
  const invoke = async (
    ...commands: [cluster: unknown, command: string, fields?: object][]
  ) => {
    // biome-ignore lint/suspicious/noExplicitAny: matter.js client API is loosely typed
    const response = (client as any).interaction.invoke(
      Invoke({
        commands: commands.map(([cluster, command, fields], i) => ({
          endpoint: endpoint.number,
          cluster,
          command,
          fields,
          ...(commands.length > 1 ? { commandRef: i + 1 } : {}),
          // biome-ignore lint/suspicious/noExplicitAny: matter.js client API is loosely typed
        })) as any,
      }),
    );
    for await (const _chunk of response) {
      // drain
    }
    await delay(100);
  };
  // biome-ignore lint/suspicious/noExplicitAny: read cluster state
  const fan = () => (endpoint.state as any).fanControl;
  return { endpoint, entityId, fan, write, invoke };
}

const offCalls = () => calls.filter((c) => c.action === "fan.turn_off");

describe("repeated fan Off writes (#572)", { timeout: 30_000 }, () => {
  for (const attribute of ["fanMode", "percentSetting", "speedSetting"]) {
    it(`passes a repeated ${attribute} Off on while HA already shows off`, async () => {
      const { fan, write } = await mount("off", 0);
      expect(fan()[attribute]).toBe(0);

      await write([attribute, 0]);
      expect(calls).toEqual([{ action: "fan.turn_off" }]);

      // A later write is a new interaction and goes out again.
      await write([attribute, 0]);
      expect(offCalls()).toHaveLength(2);
    });
  }

  it("sends one Off for a write that repeats all three", async () => {
    const { write } = await mount("off", 0);

    await write(["fanMode", 0], ["percentSetting", 0], ["speedSetting", 0]);
    expect(calls).toEqual([{ action: "fan.turn_off" }]);
  });

  it("drops a repeated speed", async () => {
    const { fan, write } = await mount("on", 50);
    const { fanMode, percentSetting, speedSetting } = fan();
    expect(percentSetting).toBe(50);

    await write(
      ["fanMode", fanMode],
      ["percentSetting", percentSetting],
      ["speedSetting", speedSetting],
    );
    expect(calls).toEqual([]);
  });

  it("sends a real change to Off exactly once", async () => {
    const { write } = await mount("on", 50);

    await write(["fanMode", FanControl.FanMode.Off]);
    expect(calls).toEqual([{ action: "fan.turn_off" }]);
  });

  it("adds no Off when the same write already changed to off", async () => {
    const { write } = await mount("on", 50);

    await write(["percentSetting", 0], ["percentSetting", 0]);
    expect(calls).toEqual([{ action: "fan.turn_off" }]);
  });

  it("keeps the #275 guard for a speed of 0 next to a set percentage", async () => {
    const { fan, write } = await mount("on", 50);

    await write(["speedSetting", 0]);
    expect(fan().speedSetting).toBe(0);
    expect(fan().percentSetting).toBe(50);
    await write(["speedSetting", 0]);
    expect(calls).toEqual([]);
  });

  it("is not overtaken by an older debounced speed", async () => {
    const { endpoint, entityId, fan, write } = await mount("on", 50, {
      fanSliderDebounceMs: 1000,
    });

    await write(["percentSetting", 40]);
    // HA reports off while the speed still waits in the window.
    await updateEntityState(endpoint, fanEntity(entityId, "off", 0).state);
    expect(fan().fanMode).toBe(FanControl.FanMode.Off);
    await write(["fanMode", FanControl.FanMode.Off]);
    await delay(1300);
    expect(calls).toEqual([{ action: "fan.turn_off" }]);
  });
});

// matter.js reports what the fan changed itself with the controller's context.
// A speed write's OnOff sync came back as an On or Off command, and a restored
// speed as another speed write.
describe(
  "own OnOff and speed changes on real writes",
  { timeout: 30_000 },
  () => {
    const auto = {
      // SET_SPEED | PRESET_MODE | TURN_OFF | TURN_ON
      supported_features: 57,
      preset_modes: ["Auto"],
      preset_mode: "Auto",
    };
    const speeds = () =>
      calls.map(
        (c) => (c.data as { percentage?: number } | undefined)?.percentage,
      );

    // Mount on, then HA turns the fan off, so the speed or auto is remembered.
    async function mountOff(
      mapping: Partial<EntityMappingConfig> = {},
      extra: Record<string, unknown> = {},
    ) {
      const mounted = await mount("on", 50, mapping, extra);
      await updateEntityState(
        mounted.endpoint,
        fanEntity(mounted.entityId, "off", 0, { ...extra, preset_mode: null })
          .state,
      );
      calls = [];
      return mounted;
    }

    it("sends one speed for a write on an off fan without memory", async () => {
      const { write } = await mount("off", 0);
      await write(["percentSetting", 40]);
      expect(calls).toEqual([
        { action: "fan.set_percentage", data: { percentage: 40 } },
      ]);
    });

    for (const [label, extra] of [
      ["a remembered speed", {}],
      ["a remembered auto", auto],
    ] as const) {
      it(`sends one speed for a write on an off fan with ${label}`, async () => {
        const { write } = await mountOff({}, extra);
        await write(["percentSetting", 40]);
        expect(calls).toEqual([
          { action: "fan.set_percentage", data: { percentage: 40 } },
        ]);
      });
    }

    for (const attribute of ["percentSetting", "fanMode"]) {
      it(`sends a debounced ${attribute} off once after the window`, async () => {
        const { write } = await mount("on", 50, { fanSliderDebounceMs: 1000 });
        await write([attribute, 0]);
        expect(calls).toEqual([]);
        await delay(1300);
        expect(calls).toEqual([{ action: "fan.turn_off" }]);
      });
    }

    it("lets a real OnOff.off cancel a pending speed", async () => {
      const { write, invoke } = await mount("on", 50, {
        fanSliderDebounceMs: 1000,
      });
      await write(["percentSetting", 40]);
      await invoke([OnOff, "off"]);
      await delay(1300);
      expect(calls).toEqual([{ action: "fan.turn_off" }]);
    });

    it("lets an OnOff.off batched after a step cancel the step's speed", async () => {
      const { invoke } = await mount("on", 50, { fanSliderDebounceMs: 1000 });
      await invoke(
        [
          FanControl,
          "step",
          {
            direction: FanControl.StepDirection.Increase,
            wrap: false,
            lowestOff: false,
          },
        ],
        [OnOff, "off"],
      );
      await delay(1300);
      expect(calls).toEqual([{ action: "fan.turn_off" }]);
    });

    it("holds a speed write on an off fan for the window", async () => {
      const { write } = await mount("off", 0, { fanSliderDebounceMs: 1000 });
      await write(["percentSetting", 40]);
      expect(calls).toEqual([]);
      await delay(1300);
      expect(speeds()).toEqual([40]);
    });

    it("sends one off for a write setting all three to off", async () => {
      const { write } = await mount("on", 50);
      await write(["fanMode", 0], ["percentSetting", 0], ["speedSetting", 0]);
      expect(calls).toEqual([{ action: "fan.turn_off" }]);
    });

    it("keeps an off that follows a speed in the same write", async () => {
      const { write } = await mount("on", 50);
      await write(
        ["percentSetting", 0],
        ["percentSetting", 70],
        ["fanMode", 0],
      );
      expect(calls).toEqual([
        { action: "fan.turn_off" },
        { action: "fan.set_percentage", data: { percentage: 70 } },
        { action: "fan.turn_off" },
      ]);
    });

    it("restores the remembered speed once on OnOff.on (#225)", async () => {
      const { fan, invoke } = await mountOff();
      await invoke([OnOff, "on"]);
      expect(calls).toEqual([
        { action: "fan.turn_on" },
        { action: "fan.set_percentage", data: { percentage: 50 } },
      ]);
      expect(fan().percentSetting).toBe(50);
    });

    it("keeps a remembered auto on OnOff.on (#219)", async () => {
      const { invoke } = await mountOff({}, auto);
      await invoke([OnOff, "on"]);
      expect(calls).toEqual([
        { action: "fan.turn_on" },
        { action: "fan.turn_on", data: { preset_mode: "Auto" } },
      ]);
    });

    it("replaces an injected 100 with the remembered speed once (#387)", async () => {
      const { write } = await mountOff({ fanRestoreSpeedOnPowerOn: true });
      await write(["percentSetting", 100]);
      expect(calls).toEqual([
        { action: "fan.set_percentage", data: { percentage: 50 } },
      ]);
    });
  },
);
