import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  EntityMappingConfig,
  HomeAssistantEntityRegistry,
  HomeAssistantEntityState,
} from "@home-assistant-matter-hub/common";
import { Environment, VariableService } from "@matter/general";
import { VendorId } from "@matter/main";
import { ServerNode } from "@matter/main/node";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BridgeDataProvider } from "../../../../services/bridges/bridge-data-provider.js";
import { BridgeRegistry } from "../../../../services/bridges/bridge-registry.js";
import { EntityStateProvider } from "../../../../services/bridges/entity-state-provider.js";
import {
  type HomeAssistantAction,
  HomeAssistantActions,
} from "../../../../services/home-assistant/home-assistant-actions.js";
import type {
  HomeAssistantRegistry,
  HomeAssistantStates,
} from "../../../../services/home-assistant/home-assistant-registry.js";
import { AggregatorEndpoint } from "../../aggregator-endpoint.js";
import { updateEntityRegistry } from "../../update-entity-state.js";
import { createLegacyEndpointType } from "../create-legacy-endpoint-type.js";
import { LegacyEndpoint } from "../legacy-endpoint.js";

// Doorbell (0x148) is opt-in per entity. The default event mapping stays
// GenericSwitch so existing pairings keep their composition.

const DOORBELL = 0x148;
const GENERIC_SWITCH = 0x000f;
const BRIDGED_NODE = 0x0013;

const DEVICE = "dev1";
const ENTITY = "event.front_door";

let dir: string;
let env: Environment;
let counter = 0;
let server: ServerNode | undefined;
let firedEvents: Array<{ type: string; data?: Record<string, unknown> }>;
let eventTypes: string[];

function registryEntity(entityId: string): HomeAssistantEntityRegistry {
  return {
    area_id: null,
    categories: {},
    device_id: DEVICE,
    disabled_by: null,
    entity_category: null,
    entity_id: entityId,
    has_entity_name: false,
    hidden_by: null,
    id: entityId,
    labels: [],
    name: null,
    original_name: entityId,
    platform: "test",
    translation_key: null,
    unique_id: entityId,
  } as unknown as HomeAssistantEntityRegistry;
}

function state(
  value: string,
  eventType: string | null,
): HomeAssistantEntityState {
  return {
    entity_id: ENTITY,
    state: value,
    attributes: {
      device_class: "doorbell",
      event_types: eventTypes,
      event_type: eventType,
      // biome-ignore lint/suspicious/noExplicitAny: test fixture
    } as any,
    context: { id: "ctx" },
    last_changed: value,
    last_updated: value,
  };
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

function registry(mountedEventType: string | null = null): BridgeRegistry {
  const states: Record<string, HomeAssistantEntityState> = {
    [ENTITY]: state("2026-01-01T00:00:00", mountedEventType),
  };
  const haRegistry = {
    areas: new Map(),
    devices: { [DEVICE]: { id: DEVICE, name: "Doorbell" } },
    entities: { [ENTITY]: registryEntity(ENTITY) },
    labels: [],
    states,
  } as unknown as HomeAssistantRegistry;
  return new BridgeRegistry(haRegistry, dataProvider());
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hamh-doorbell-"));
  env = new Environment("test", Environment.default);
  env.get(VariableService).set("storage.path", dir);
  env.set(BridgeDataProvider, dataProvider());
  firedEvents = [];
  eventTypes = ["pressed"];
  env.set(HomeAssistantActions, {
    call(_action: HomeAssistantAction) {},
    fireEvent(type: string, data?: Record<string, unknown>) {
      firedEvents.push({ type, data });
    },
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
  await server?.close().catch(() => {});
  server = undefined;
  rmSync(dir, { recursive: true, force: true });
});

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function mount(
  mapping: EntityMappingConfig,
  mountedEventType: string | null = null,
) {
  const endpoint = await LegacyEndpoint.create(
    registry(mountedEventType),
    ENTITY,
    mapping,
  );
  expect(endpoint).toBeDefined();
  server = await ServerNode.create({
    // biome-ignore lint/suspicious/noExplicitAny: env valid at runtime
    environment: env as any,
    id: `doorbell-node-${counter++}`,
    network: { port: 0 },
    commissioning: { passcode: 20202021, discriminator: 3840 },
    basicInformation: { vendorId: VendorId(0xfff1), productId: 0x8000 },
  });
  const aggregator = new AggregatorEndpoint("aggregator");
  await server.add(aggregator);
  await aggregator.add(endpoint!);
  await delay(50);
  return endpoint!;
}

describe("doorbell override bring-up (#419)", () => {
  it("mounts 0x148 with the momentary switch cluster and relays a press", async () => {
    const endpoint = await mount({
      entityId: ENTITY,
      matterDeviceType: "doorbell",
    });

    // biome-ignore lint/suspicious/noExplicitAny: read runtime state
    const st = endpoint.state as any;
    const entries = (
      st.descriptor.deviceTypeList as Array<{
        deviceType: number;
        revision: number;
      }>
    ).map((d) => ({
      deviceType: Number(d.deviceType),
      revision: Number(d.revision),
    }));
    expect(entries).toContainEqual({ deviceType: DOORBELL, revision: 2 });
    expect(entries.map((e) => e.deviceType)).toContain(BRIDGED_NODE);

    // Mandatory Switch attributes with the MomentarySwitch feature.
    expect(st.switch.numberOfPositions).toBe(2);
    expect(st.switch.currentPosition).toBe(0);
    expect(st.switch.featureMap.momentarySwitch).toBe(true);

    // An HA doorbell event must drive the switch behavior.
    const presses: number[] = [];
    // biome-ignore lint/suspicious/noExplicitAny: runtime event access
    (endpoint.events as any).switch.initialPress.on(
      (e: { newPosition: number }) => presses.push(e.newPosition),
    );
    const states: HomeAssistantStates = {
      [ENTITY]: state("2026-01-01T00:00:01", "pressed"),
    };
    await endpoint.updateStates(states);
    await delay(200);

    expect(presses).toEqual([1]);
    const actions = firedEvents.filter((e) => e.type === "hamh_action");
    expect(actions).toHaveLength(1);
    expect(actions[0].data).toMatchObject({
      action: "press",
      event_type: "pressed",
      entity_id: ENTITY,
    });
  });

  // #467: refreshing the registry snapshot on a live endpoint writes the
  // behavior state, which fires the same entity change a real press does. A
  // device renamed in Home Assistant must not reach the controller as a button
  // press, so the press is keyed on the event itself.
  it("a registry refresh does not fire a press", async () => {
    const endpoint = await mount({
      entityId: ENTITY,
      matterDeviceType: "doorbell",
    });

    const presses: number[] = [];
    // biome-ignore lint/suspicious/noExplicitAny: runtime event access
    (endpoint.events as any).switch.initialPress.on(
      (e: { newPosition: number }) => presses.push(e.newPosition),
    );

    await endpoint.updateStates({
      [ENTITY]: state("2026-01-01T00:00:01", "pressed"),
    });
    await delay(200);
    expect(presses).toEqual([1]);
    expect(firedEvents.filter((e) => e.type === "hamh_action")).toHaveLength(1);

    // the device was renamed in HA, nothing about the event changed
    await updateEntityRegistry(
      endpoint,
      { ...registryEntity(ENTITY), name: "Renamed" },
      { id: DEVICE, name: "Renamed Doorbell" },
    );
    await delay(200);

    expect(presses).toEqual([1]);
    expect(firedEvents.filter((e) => e.type === "hamh_action")).toHaveLength(1);
  });

  // The endpoint is usually built from an entity that already carries the last
  // event Home Assistant saw, so the dedup key has to be claimed at mount. This
  // is the case the press-first test above cannot see.
  it("a registry refresh does not replay the event the endpoint mounted with", async () => {
    // mounted from an entity that already carries a past event
    const endpoint = await mount(
      { entityId: ENTITY, matterDeviceType: "doorbell" },
      "pressed",
    );

    const presses: number[] = [];
    // biome-ignore lint/suspicious/noExplicitAny: runtime event access
    (endpoint.events as any).switch.initialPress.on(
      (e: { newPosition: number }) => presses.push(e.newPosition),
    );

    await updateEntityRegistry(
      endpoint,
      { ...registryEntity(ENTITY), name: "Renamed" },
      { id: DEVICE, name: "Renamed Doorbell" },
    );
    await delay(200);

    expect(presses).toEqual([]);
    expect(firedEvents.filter((e) => e.type === "hamh_action")).toHaveLength(0);
  });

  // A removed entity goes unavailable with its last event still in the
  // attributes, that used to count as a new press, and so did its return.
  it("neither the removal nor the return of the entity is a press", async () => {
    const endpoint = await mount({ entityId: ENTITY });
    const presses: number[] = [];
    // biome-ignore lint/suspicious/noExplicitAny: runtime event access
    (endpoint.events as any).switch.initialPress.on(
      (e: { newPosition: number }) => presses.push(e.newPosition),
    );
    const send = async (states: HomeAssistantStates) => {
      await endpoint.updateStates(states);
      await delay(200);
      return [
        presses.length,
        firedEvents.filter((e) => e.type === "hamh_action").length,
      ];
    };
    const reachable = () =>
      // biome-ignore lint/suspicious/noExplicitAny: read runtime state
      (endpoint.state as any).bridgedDeviceBasicInformation.reachable;
    const pressed = { [ENTITY]: state("2026-01-01T00:00:01", "pressed") };
    expect(await send(pressed)).toEqual([1, 1]);

    expect(await send({})).toEqual([1, 1]);
    expect(reachable()).toBe(false);
    expect(await send(pressed)).toEqual([1, 1]);
    expect(reachable()).toBe(true);

    expect(
      await send({ [ENTITY]: state("2026-01-01T00:00:02", "pressed") }),
    ).toEqual([2, 2]);
  });

  it("keeps the generic switch default without an override", async () => {
    const type = createLegacyEndpointType({
      entity_id: ENTITY,
      registry: registryEntity(ENTITY),
      state: state("2026-01-01T00:00:00", null),
    });
    expect(type).toBeDefined();
    expect(type!.deviceType).toBe(GENERIC_SWITCH);
  });
});

describe("generic switch long press", () => {
  const SWITCH_EVENTS = [
    "initialPress",
    "shortRelease",
    "longPress",
    "longRelease",
    "multiPressOngoing",
    "multiPressComplete",
  ];

  async function mountRecording(types: string[]) {
    eventTypes = types;
    const endpoint = await mount({ entityId: ENTITY });
    const log: string[] = [];
    const payloads: object[] = [];
    for (const name of SWITCH_EVENTS) {
      // biome-ignore lint/suspicious/noExplicitAny: runtime event access
      (endpoint.events as any).switch[name]?.on((payload: object) => {
        log.push(name);
        payloads.push(payload);
      });
    }
    let second = 1;
    const send = async (eventType: string) => {
      await endpoint.updateStates({
        [ENTITY]: state(`2026-01-01T00:00:0${second++}`, eventType),
      });
      await delay(200);
    };
    // biome-ignore lint/suspicious/noExplicitAny: read runtime state
    const position = () => (endpoint.state as any).switch.currentPosition;
    return { log, payloads, send, position };
  }

  // HA reports a long press after the fact and often never sends a release.
  // Leaving the switch held let SwitchServer's position reactor emit a second
  // InitialPress and LongPress and kept CurrentPosition at 1.
  it.each([
    ["simple", ["press", "long_press", "long_release"]],
    ["multi", ["press", "double_press", "long_press", "long_release"]],
  ])("long_press ends released (%s)", async (_variant, types) => {
    const { log, send, position } = await mountRecording(types);

    await send("long_press");
    expect(log).toEqual(["initialPress", "longPress", "longRelease"]);
    expect(position()).toBe(0);

    // the release that follows is already covered
    await send("long_release");
    expect(log).toEqual(["initialPress", "longPress", "longRelease"]);
    expect(position()).toBe(0);
  });

  it("a long_release without its long_press still sends the sequence", async () => {
    const { log, send, position } = await mountRecording([
      "press",
      "long_press",
      "long_release",
    ]);

    await send("long_release");
    expect(log).toEqual(["initialPress", "longPress", "longRelease"]);
    expect(position()).toBe(0);
  });

  const HUE = [
    "initial_press",
    "repeat",
    "short_release",
    "long_press",
    "long_release",
  ];
  const actions = () =>
    firedEvents
      .filter((e) => e.type === "hamh_action")
      .map((e) => e.data?.event_type);

  // Hue reports one tap as initial_press then short_release, and a hold as
  // initial_press, long_press, repeat... and long_release. Each phase used to
  // fire its own press, so a toggle on single press toggled twice.
  it("a Hue tap is one press and a Hue hold one long press", async () => {
    const { log, send } = await mountRecording(HUE);

    await send("initial_press");
    await send("short_release");
    expect(log).toEqual(["initialPress", "shortRelease"]);
    expect(actions()).toEqual(["short_release"]);

    log.length = 0;
    await send("initial_press");
    await send("long_press");
    await send("repeat");
    await send("repeat");
    await send("long_release");
    expect(log).toEqual(["initialPress", "longPress", "longRelease"]);
    expect(actions()).toEqual(["short_release", "long_press", "long_release"]);
  });

  it("the Hue Tap switch, which only sends initial_press, still presses", async () => {
    const { log, send } = await mountRecording(["initial_press"]);

    await send("initial_press");
    expect(log).toEqual(["initialPress", "shortRelease"]);
    expect(actions()).toEqual(["initial_press"]);
  });

  it("a double press on the multi variant reports its count", async () => {
    const { log, send } = await mountRecording(["press", "double_press"]);

    await send("double_press");
    expect(log).toEqual([
      "initialPress",
      "shortRelease",
      "initialPress",
      "multiPressOngoing",
      "shortRelease",
      "multiPressComplete",
    ]);
    expect(
      firedEvents.find((e) => e.type === "hamh_action")?.data,
    ).toMatchObject({ event_type: "double_press", press_count: 2 });
  });

  // HA reports the finished sequence, the controller still gets what a real
  // switch sends press by press. previousPosition is the pressed one.
  it("a triple press sends every press with its count", async () => {
    const { log, payloads, send, position } = await mountRecording([
      "press",
      "triple_press",
    ]);

    await send("press");
    expect(log).toEqual(["initialPress", "shortRelease", "multiPressComplete"]);
    expect(payloads.at(-1)).toEqual({
      previousPosition: 1,
      totalNumberOfPressesCounted: 1,
    });

    log.length = payloads.length = 0;
    await send("triple_press");
    expect(payloads).toEqual([
      { newPosition: 1 },
      { previousPosition: 1 },
      { newPosition: 1 },
      { newPosition: 1, currentNumberOfPressesCounted: 2 },
      { previousPosition: 1 },
      { newPosition: 1 },
      { newPosition: 1, currentNumberOfPressesCounted: 3 },
      { previousPosition: 1 },
      { previousPosition: 1, totalNumberOfPressesCounted: 3 },
    ]);
    expect(position()).toBe(0);
  });

  it("numbered multi_press types report their own count", async () => {
    const { send } = await mountRecording([
      "multi_press_1",
      "multi_press_2",
      "multi_press_3",
    ]);

    await send("multi_press_1");
    await send("multi_press_3");
    expect(
      firedEvents
        .filter((e) => e.type === "hamh_action")
        .map((e) => e.data?.press_count),
    ).toEqual([1, 3]);
  });
});

// Some integrations list null among event_types, the entity was skipped with
// "Cannot read properties of null (reading 'toLowerCase')".
describe("event_types with non-string entries", () => {
  it.each([
    [[null, "single_press"]],
    [[null]],
  ])("mounts the event entity for %j", async (types) => {
    eventTypes = types as string[];
    await mount({ entityId: ENTITY });
    await server?.close();
    await mount({ entityId: ENTITY, matterDeviceType: "doorbell" });
  });
});
