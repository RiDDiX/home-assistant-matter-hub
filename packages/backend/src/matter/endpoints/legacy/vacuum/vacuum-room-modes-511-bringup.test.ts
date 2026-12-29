import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  EntityMappingConfig,
  HomeAssistantEntityInformation,
} from "@home-assistant-matter-hub/common";
import { Environment, VariableService } from "@matter/general";
import {
  Endpoint,
  type EndpointType,
  FabricIndex,
  LocalActorContext,
  VendorId,
} from "@matter/main";
import { ModeBase, ServiceArea } from "@matter/main/clusters";
import { ServerNode } from "@matter/main/node";
import { FabricManager } from "@matter/main/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BridgeDataProvider } from "../../../../services/bridges/bridge-data-provider.js";
import { EntityStateProvider } from "../../../../services/bridges/entity-state-provider.js";
import {
  type HomeAssistantAction,
  HomeAssistantActions,
} from "../../../../services/home-assistant/home-assistant-actions.js";
import { HomeAssistantConfig } from "../../../../services/home-assistant/home-assistant-config.js";
import { HomeAssistantEntityBehavior } from "../../../behaviors/home-assistant-entity-behavior.js";
import { getSession } from "../../../behaviors/rvc-run-mode-server.js";
import { AggregatorEndpoint } from "../../aggregator-endpoint.js";
import { createLegacyEndpointType } from "../create-legacy-endpoint-type.js";
import { ServerModeVacuumDevice } from "./server-mode-vacuum-device.js";

// #511: Apple Home sends selectAreas([]) for "all rooms" and then starts with
// a room run mode, so HAMH cleaned that one room. disableCustomAreaRoomModes
// only removed the room modes for custom areas, not for CLEAN_AREA rooms or
// rooms from the vacuum attributes.

const VACUUM = "vacuum.roborock_q5";
const AREAS = [
  "Wohnzimmer",
  "Bad",
  "Diele OG",
  "Kueche",
  "Buero",
  "Schlafzimmer",
];
const cleanAreaRooms = AREAS.map((name, i) => ({
  areaId: i + 1,
  haAreaId: name.toLowerCase().replace(" ", "_"),
  name,
}));
const { Operating, Completed, Pending } = ServiceArea.OperationalStatus;
const DIELE = 3;
const BAD = 2;

// fabric index per controller, the last one is not known to the node
enum Sender {
  Apple = 1,
  Alexa = 2,
  Unknown = 3,
}
const rootVendorIds: Record<number, number> = {
  [Sender.Apple]: 4937,
  [Sender.Alexa]: 4631,
};

let dir: string;
let env: Environment;
let calls: HomeAssistantAction[];
let counter = 0;
let server: ServerNode | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hamh-511-"));
  env = new Environment("test", Environment.default);
  env.get(VariableService).set("storage.path", dir);
  calls = [];
  env.set(HomeAssistantActions, {
    call: (a: HomeAssistantAction) => calls.push(a),
    // biome-ignore lint/suspicious/noExplicitAny: test stub
  } as any);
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
      },
      // biome-ignore lint/suspicious/noExplicitAny: test fixture
    } as any),
  );
  // biome-ignore lint/suspicious/noExplicitAny: test stub
  env.set(HomeAssistantConfig, { unitSystem: { temperature: "°C" } } as any);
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

function vacuum(
  state: string,
  attributes: Record<string, unknown> = {},
): HomeAssistantEntityInformation {
  const s = {
    entity_id: VACUUM,
    state,
    attributes: { friendly_name: "Robo", supported_features: 0, ...attributes },
    context: { id: "c" },
    last_changed: "2026-01-01T00:00:00",
    last_updated: new Date().toISOString(),
  };
  // biome-ignore lint/suspicious/noExplicitAny: test fixture
  return { entity_id: VACUUM, state: s as any };
}

async function newServer() {
  server = await ServerNode.create({
    // biome-ignore lint/suspicious/noExplicitAny: env valid at runtime
    environment: env as any,
    id: `n511-${counter++}`,
    network: { port: 0 },
    commissioning: { passcode: 20202021, discriminator: 3840 },
    basicInformation: { vendorId: VendorId(0xfff1), productId: 0x8000 },
  });
  vi.spyOn(server.env.get(FabricManager), "maybeFor").mockImplementation(
    (index) => {
      const rootVendorId = rootVendorIds[index as number];
      return rootVendorId ? ({ rootVendorId } as never) : undefined;
    },
  );
  return server;
}

async function mountServerMode(
  mapping: EntityMappingConfig,
  attributes: Record<string, unknown> = {},
) {
  const type = ServerModeVacuumDevice({
    entity: vacuum("docked", attributes),
    mapping,
  } as HomeAssistantEntityBehavior.State);
  if (!type) throw new Error("no endpoint type");
  const endpoint = new Endpoint(type as EndpointType, { id: "vacuum" });
  await (await newServer()).add(endpoint);
  return endpoint;
}

async function mountBridged(
  mapping: EntityMappingConfig,
  attributes: Record<string, unknown> = {},
) {
  const type = createLegacyEndpointType(vacuum("docked", attributes), mapping);
  if (!type) throw new Error("no endpoint type");
  const aggregator = new AggregatorEndpoint("aggregator");
  await (await newServer()).add(aggregator);
  const endpoint = new Endpoint(type, { id: "vacuum" });
  await aggregator.add(endpoint);
  return endpoint;
}

function modeLabels(endpoint: Endpoint): string[] {
  // biome-ignore lint/suspicious/noExplicitAny: behavior state
  return (endpoint.state as any).rvcRunMode.supportedModes.map(
    (m: { label: string }) => m.label,
  );
}

function currentMode(endpoint: Endpoint): number {
  // biome-ignore lint/suspicious/noExplicitAny: behavior state
  return (endpoint.state as any).rvcRunMode.currentMode;
}

async function haState(
  endpoint: Endpoint,
  state: string,
  attributes: Record<string, unknown> = {},
) {
  await endpoint.setStateOf(HomeAssistantEntityBehavior, {
    entity: vacuum(state, attributes),
  });
}

async function selectAreas(endpoint: Endpoint, newAreas: number[]) {
  await endpoint.act(async (agent) => {
    // biome-ignore lint/suspicious/noExplicitAny: drive the controller command
    await (agent as any).serviceArea.selectAreas({ newAreas });
  });
}

async function changeToMode(
  endpoint: Endpoint,
  newMode: number,
  sender?: Sender,
) {
  const res = await LocalActorContext.act(
    "changeToMode",
    (context) =>
      // biome-ignore lint/suspicious/noExplicitAny: drive the controller command
      (endpoint.agentFor(context) as any).rvcRunMode.changeToMode({ newMode }),
    // a controller command carries its fabric
    (sender ? { fabric: FabricIndex(sender) } : {}) as never,
  );
  return res.status as number;
}

const sorted = [...AREAS].sort((a, b) => a.localeCompare(b));

describe("CLEAN_AREA room modes (#511)", () => {
  it("cleans one room on Apple's all rooms start while room modes are on", async () => {
    const endpoint = await mountServerMode({
      entityId: VACUUM,
      cleanAreaRooms,
    });
    expect(modeLabels(endpoint)).toEqual(["Idle", "Cleaning", ...sorted]);
    expect(sorted[2]).toBe("Diele OG");

    // The reporter's log: selectAreas([]) then changeToMode(103)
    await selectAreas(endpoint, []);
    calls = [];
    await changeToMode(endpoint, 103);
    expect(calls).toEqual([
      { action: "vacuum.clean_area", data: { cleaning_area_id: ["diele_og"] } },
    ]);
  });

  it("keeps the mode number of a room when an area before it is left out", async () => {
    // "Bad" was deleted on the robot (#262)
    const left = sorted
      .map((name, i) => ({
        ...cleanAreaRooms.find((room) => room.name === name)!,
        modePosition: i + 1,
      }))
      .filter(({ name }) => name !== "Bad");
    const endpoint = await mountServerMode({
      entityId: VACUUM,
      cleanAreaRooms: left,
    });
    expect(modeLabels(endpoint)).not.toContain("Bad");
    calls = [];
    await changeToMode(endpoint, 103);
    expect(calls).toEqual([
      { action: "vacuum.clean_area", data: { cleaning_area_id: ["diele_og"] } },
    ]);
    expect(
      // biome-ignore lint/suspicious/noExplicitAny: behavior state
      (endpoint.state as any).serviceArea.currentArea,
    ).toBe(DIELE);
    calls = [];
    expect(await changeToMode(endpoint, 101)).not.toBe(0);
    expect(calls).toEqual([]);
  });

  for (const [name, mount] of [
    ["server mode", mountServerMode],
    ["bridge mode", mountBridged],
  ] as const) {
    it(`drops the room modes with the opt-in in ${name}`, async () => {
      const endpoint = await mount({
        entityId: VACUUM,
        cleanAreaRooms,
        disableCustomAreaRoomModes: true,
      });
      expect(modeLabels(endpoint)).toEqual(["Idle", "Cleaning"]);

      // update() ran: it set currentMode from the HA state
      await haState(endpoint, "cleaning");
      expect(currentMode(endpoint)).toBe(1);
      expect(modeLabels(endpoint)).toEqual(["Idle", "Cleaning"]);
      await haState(endpoint, "docked");
      expect(currentMode(endpoint)).toBe(0);
      expect(modeLabels(endpoint)).toEqual(["Idle", "Cleaning"]);

      // ServiceArea still lists every room
      expect(
        // biome-ignore lint/suspicious/noExplicitAny: behavior state
        (endpoint.state as any).serviceArea.supportedAreas.length,
      ).toBe(AREAS.length);
    });

    it(`starts a full clean for all rooms and clean_area for a subset in ${name}`, async () => {
      const endpoint = await mount({
        entityId: VACUUM,
        cleanAreaRooms,
        disableCustomAreaRoomModes: true,
      });

      // A room mode is no longer accepted
      calls = [];
      expect(await changeToMode(endpoint, 103)).toBe(
        ModeBase.ModeChangeStatus.UnsupportedMode,
      );
      expect(calls).toEqual([]);

      await selectAreas(endpoint, []);
      calls = [];
      expect(await changeToMode(endpoint, 1)).toBe(0);
      expect(calls).toEqual([{ action: "vacuum.start" }]);

      await changeToMode(endpoint, 0);
      await selectAreas(endpoint, [DIELE, BAD]);
      calls = [];
      expect(await changeToMode(endpoint, 1)).toBe(0);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ action: "vacuum.clean_area" });
      expect(
        [
          ...(calls[0].data as { cleaning_area_id: string[] }).cleaning_area_id,
        ].sort(),
      ).toEqual(["bad", "diele_og"]);
    });
  }
});

describe("attribute room modes (#511)", () => {
  const rooms = { "16": "Kitchen", "17": "Living Room", "18": "Hallway" };

  it("keeps them by default and drops them with the opt-in", async () => {
    const on = await mountServerMode({ entityId: VACUUM }, { rooms });
    expect(modeLabels(on)).toEqual([
      "Idle",
      "Cleaning",
      "Hallway",
      "Kitchen",
      "Living Room",
    ]);
    await server?.close();

    const off = await mountServerMode(
      { entityId: VACUUM, disableCustomAreaRoomModes: true },
      { rooms },
    );
    expect(modeLabels(off)).toEqual(["Idle", "Cleaning"]);
    await haState(off, "cleaning", { rooms });
    expect(currentMode(off)).toBe(1);
    expect(modeLabels(off)).toEqual(["Idle", "Cleaning"]);
  });
});

// Alexa has no Service Area support (#497): it neither sees nor sets the
// selection Apple left behind, so its start must not clean those rooms.
describe("a start from Alexa with an old Apple selection (#595)", () => {
  const clean = (room: string) => ({
    action: "vacuum.clean_area",
    data: { cleaning_area_id: [room] },
  });
  const serviceArea = (endpoint: Endpoint) => {
    // biome-ignore lint/suspicious/noExplicitAny: behavior state
    const { selectedAreas, progress } = (endpoint.state as any).serviceArea;
    return { selectedAreas, progress };
  };

  // Apple cleaned the bathroom, its selection stays (#317)
  async function afterAppleJob() {
    const endpoint = await mountServerMode({
      entityId: VACUUM,
      cleanAreaRooms,
    });
    await selectAreas(endpoint, [BAD]);
    await changeToMode(endpoint, 1, Sender.Apple);
    await job(endpoint);
    expect(serviceArea(endpoint).selectedAreas).toEqual([BAD]);
    calls = [];
    return endpoint;
  }

  async function job(endpoint: Endpoint) {
    await haState(endpoint, "cleaning");
    await haState(endpoint, "docked");
  }

  it("cleans the room of the mode", async () => {
    const endpoint = await afterAppleJob();

    expect(await changeToMode(endpoint, 103, Sender.Alexa)).toBe(0);
    expect(calls).toEqual([clean("diele_og")]);
    expect(serviceArea(endpoint).selectedAreas).toEqual([]);
    expect(getSession(endpoint).activeAreas).toEqual([DIELE]);
  });

  it("cleans the whole home on a plain start", async () => {
    const endpoint = await afterAppleJob();

    expect(await changeToMode(endpoint, 1, Sender.Alexa)).toBe(0);
    expect(calls).toEqual([{ action: "vacuum.start" }]);
  });

  it("gives Apple its selection back after the job", async () => {
    const endpoint = await afterAppleJob();

    await changeToMode(endpoint, 103, Sender.Alexa);
    await job(endpoint);
    expect(serviceArea(endpoint).selectedAreas).toEqual([BAD]);

    // Apple's room mode is random, its selection wins (#367)
    await changeToMode(endpoint, 104, Sender.Apple);
    expect(calls).toEqual([clean("diele_og"), clean("bad")]);
  });

  it("keeps the selection over a second start and a stop", async () => {
    const endpoint = await afterAppleJob();

    await changeToMode(endpoint, 103, Sender.Alexa);
    await changeToMode(endpoint, 102, Sender.Alexa);
    expect(calls).toEqual([clean("diele_og"), clean("buero")]);
    await changeToMode(endpoint, 0, Sender.Alexa);
    expect(serviceArea(endpoint).selectedAreas).toEqual([BAD]);
  });

  describe("while a job runs", () => {
    const room = (name: string) => ({
      action: "script.clean_room",
      data: { room: name },
    });
    const statuses = (endpoint: Endpoint) =>
      serviceArea(endpoint).progress.map((p: ServiceArea.Progress) => p.status);

    // Apple starts both rooms, sent one after the other unless batched
    async function appleStart(batchDispatch = false) {
      const endpoint = await mountServerMode({
        entityId: VACUUM,
        customServiceAreas: ["Kitchen", "Living Room"].map((name) => ({
          name,
          service: "script.clean_room",
          data: { room: name },
          batchDispatch,
        })),
      });
      await selectAreas(endpoint, [1, 2]);
      await changeToMode(endpoint, 1, Sender.Apple);
      return endpoint;
    }

    it.each([
      ["before HA confirms it", []],
      ["in the first room", ["cleaning"]],
      ["while it is paused", ["cleaning", "paused"]],
      ["between two rooms", ["cleaning", "docked"]],
    ])("a plain start keeps the rooms, %s", async (_, states) => {
      const endpoint = await appleStart();
      for (const state of states) await haState(endpoint, state);
      calls = [];

      expect(await changeToMode(endpoint, 1, Sender.Alexa)).toBe(0);
      expect(calls).toEqual([room("Kitchen")]);
      expect(serviceArea(endpoint).selectedAreas).toEqual([1, 2]);
      expect(statuses(endpoint)).toEqual([Operating, Pending]);

      await job(endpoint);
      expect(calls).toEqual([room("Kitchen"), room("Living Room")]);
      expect(statuses(endpoint)).toEqual([Completed, Operating]);
    });

    it("a room mode still cleans that room only", async () => {
      const endpoint = await appleStart();
      await haState(endpoint, "cleaning");
      calls = [];

      await changeToMode(endpoint, 102, Sender.Alexa);
      expect(serviceArea(endpoint)).toEqual({
        selectedAreas: [],
        progress: [{ areaId: 2, status: Operating }],
      });
      await job(endpoint);
      expect(calls).toEqual([room("Living Room")]);
      expect(serviceArea(endpoint).selectedAreas).toEqual([1, 2]);
    });

    it("a plain start does not bring parked rooms back", async () => {
      const endpoint = await afterAppleJob();
      // started in HA
      await haState(endpoint, "cleaning");
      expect(serviceArea(endpoint).selectedAreas).toEqual([]);

      await changeToMode(endpoint, 1, Sender.Alexa);
      expect(calls).toEqual([{ action: "vacuum.start" }]);
      expect(serviceArea(endpoint).selectedAreas).toEqual([]);
      await haState(endpoint, "docked");
      expect(serviceArea(endpoint).selectedAreas).toEqual([BAD]);
    });

    it.each([
      ["finished without a room sensor", job],
      [
        "stopped while it was paused",
        async (endpoint: Endpoint) => {
          await haState(endpoint, "cleaning");
          await haState(endpoint, "paused");
          await changeToMode(endpoint, 0, Sender.Alexa);
        },
      ],
    ])("a job that %s is over", async (_, end) => {
      const endpoint = await appleStart(true);
      await end(endpoint);
      expect(serviceArea(endpoint).selectedAreas).toEqual([1, 2]);
      calls = [];

      await changeToMode(endpoint, 1, Sender.Alexa);
      expect(calls).toEqual([{ action: "vacuum.start" }]);
    });
  });

  it("leaves everything as it was when the start is refused", async () => {
    // Dreame with two maps and no select to switch them
    const rooms = {
      Ground: [{ id: 1, name: "Kitchen" }],
      Upper: [{ id: 1, name: "Bedroom" }],
    };
    const endpoint = await mountServerMode({ entityId: VACUUM }, { rooms });
    await selectAreas(endpoint, [1]);
    const before = serviceArea(endpoint);
    expect(before.progress).toHaveLength(1);
    const { mode } =
      // biome-ignore lint/suspicious/noExplicitAny: behavior state
      (endpoint.state as any).rvcRunMode.supportedModes.find(
        (m: { label: string }) => m.label === "Bedroom",
      );

    expect(await changeToMode(endpoint, mode, Sender.Alexa)).toBe(
      ModeBase.ModeChangeStatus.GenericFailure,
    );
    expect(calls).toEqual([]);
    expect(serviceArea(endpoint)).toEqual(before);
    expect(getSession(endpoint).parkedAreas).toEqual([]);
  });

  it.each([
    ["Apple", Sender.Apple],
    ["an unknown fabric", Sender.Unknown],
    ["a local write", undefined],
  ])("still cleans the selection for %s", async (_, sender) => {
    const endpoint = await afterAppleJob();

    await changeToMode(endpoint, 103, sender);
    expect(calls).toEqual([clean("bad")]);
    expect(serviceArea(endpoint).selectedAreas).toEqual([BAD]);
  });
});
