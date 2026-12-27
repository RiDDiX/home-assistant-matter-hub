import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  EntityMappingConfig,
  HomeAssistantEntityInformation,
} from "@home-assistant-matter-hub/common";
import { Environment, Observable, VariableService } from "@matter/general";
import { Endpoint, type EndpointType, VendorId } from "@matter/main";
import { RvcOperationalState, ServiceArea } from "@matter/main/clusters";
import { ServerNode } from "@matter/main/node";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// endpoint.act() runs as a local actor, which never sees HA as unreachable
vi.mock("../../../../utils/transaction-is-offline.js", () => ({
  transactionIsOffline: () => false,
}));

import { BridgeDataProvider } from "../../../../services/bridges/bridge-data-provider.js";
import { EntityStateProvider } from "../../../../services/bridges/entity-state-provider.js";
import {
  type HomeAssistantAction,
  HomeAssistantActions,
} from "../../../../services/home-assistant/home-assistant-actions.js";
import { HomeAssistantConfig } from "../../../../services/home-assistant/home-assistant-config.js";
import { HomeAssistantEntityBehavior } from "../../../behaviors/home-assistant-entity-behavior.js";
import {
  getSession,
  RvcSupportedRunMode,
} from "../../../behaviors/rvc-run-mode-server.js";
import { AggregatorEndpoint } from "../../aggregator-endpoint.js";
import { createLegacyEndpointType } from "../create-legacy-endpoint-type.js";
import { ServerModeVacuumDevice } from "./server-mode-vacuum-device.js";

// #595: Siri sets the clean mode right before the start. The select change
// made HA push the vacuum again, still docked, and that took back the
// Cleaning and Running the controller had just been shown.

const { Idle, Cleaning } = RvcSupportedRunMode;
const {
  Running,
  Docked,
  Charging,
  SeekingCharger,
  Paused,
  Stopped,
  UpdatingMaps,
} = RvcOperationalState.OperationalState;
const OperationalError = RvcOperationalState.OperationalState.Error;
const { Operating, Completed, Pending, Skipped } =
  ServiceArea.OperationalStatus;

const CLEAN_MODE = "select.robot_cleaning_mode";
const READINESS = "sensor.robot_readiness";
const KITCHEN = 1;
const LIVING = 2;

let dir: string;
let env: Environment;
let calls: HomeAssistantAction[];
let actions: {
  available: boolean;
  call: (a: HomeAssistantAction) => void;
  failed: Observable<
    [entityId: string, action: string, target: string | undefined]
  >;
};
let readiness: string;
let counter = 0;
let server: ServerNode | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hamh-595-"));
  env = new Environment("test", Environment.default);
  env.get(VariableService).set("storage.path", dir);
  calls = [];
  readiness = "ready";
  actions = {
    available: true,
    call: (a) => calls.push(a),
    failed: Observable(),
  };
  // biome-ignore lint/suspicious/noExplicitAny: test stub
  env.set(HomeAssistantActions, actions as any);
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
  // biome-ignore lint/suspicious/noExplicitAny: test stub
  env.set(HomeAssistantConfig, { unitSystem: { temperature: "°C" } } as any);
  env.set(EntityStateProvider, {
    getState: (id: string) =>
      ({
        [CLEAN_MODE]: {
          entity_id: id,
          state: "sweeping_and_mopping",
          attributes: { options: ["sweeping", "sweeping_and_mopping"] },
        },
        [READINESS]: {
          entity_id: id,
          state: readiness,
          attributes: {},
          last_changed: "2026-01-01T00:00:00",
        },
      })[id],
    getNumericState: () => null,
    getBatteryPercent: () => null,
    // biome-ignore lint/suspicious/noExplicitAny: test stub
  } as any);
});

afterEach(async () => {
  vi.useRealTimers();
  await server?.close().catch(() => {});
  server = undefined;
  rmSync(dir, { recursive: true, force: true });
});

function entity(
  entityId: string,
  state: string,
): HomeAssistantEntityInformation {
  const s = {
    entity_id: entityId,
    state,
    attributes: {
      friendly_name: "Robot",
      supported_features: 0,
      battery_level: 80,
    },
    context: { id: "c" },
    last_changed: "2026-01-01T00:00:00",
    last_updated: new Date().toISOString(),
  };
  // biome-ignore lint/suspicious/noExplicitAny: test fixture
  return { entity_id: entityId, state: s as any };
}

const mapping: EntityMappingConfig = {
  entityId: "vacuum.robot",
  cleaningModeEntity: CLEAN_MODE,
  disableCustomAreaRoomModes: true,
  // one call per room, sent one after the other
  customServiceAreas: ["Kitchen", "Living Room"].map((name) => ({
    name,
    service: "script.clean_room",
    data: { room: name },
  })),
};

async function mountType(type: EndpointType | undefined, bridged = false) {
  if (!type) throw new Error("no endpoint type");
  server = await ServerNode.create({
    // biome-ignore lint/suspicious/noExplicitAny: env valid at runtime
    environment: env as any,
    id: `n595-${counter++}`,
    network: { port: 0 },
    commissioning: { passcode: 20202021, discriminator: 3840 },
    basicInformation: { vendorId: VendorId(0xfff1), productId: 0x8000 },
  });
  const endpoint = new Endpoint(type, { id: "robot" });
  if (bridged) {
    const aggregator = new AggregatorEndpoint("aggregator");
    await server.add(aggregator);
    await aggregator.add(endpoint);
  } else {
    await server.add(endpoint);
  }
  return endpoint;
}

const mount = (extra?: Partial<EntityMappingConfig>) =>
  mountType(
    ServerModeVacuumDevice(
      {
        entity: entity("vacuum.robot", "docked"),
        mapping: { ...mapping, ...extra },
      },
      false,
      ["sweeping", "sweeping_and_mopping"],
    ),
  );

const mountBridged = () =>
  mountType(
    createLegacyEndpointType(entity("vacuum.robot", "docked"), mapping),
    true,
  );

const mountMower = () =>
  mountType(
    createLegacyEndpointType(entity("lawn_mower.robot", "docked"), {
      entityId: "lawn_mower.robot",
    }),
    true,
  );

// A push with the same state is what a mapped entity change causes. Resolves
// once every behavior has handled it.
async function haState(
  endpoint: Endpoint,
  state: string,
  entityId = "vacuum.robot",
) {
  await endpoint.setStateOf(HomeAssistantEntityBehavior, {
    entity: entity(entityId, state),
  });
}

// biome-ignore lint/suspicious/noExplicitAny: drive the controller commands
type Commands = any;

async function changeRunMode(endpoint: Endpoint, newMode: number) {
  await endpoint.act((agent) =>
    (agent as Commands).rvcRunMode.changeToMode({ newMode }),
  );
}

async function goHome(endpoint: Endpoint) {
  await endpoint.act((agent) =>
    (agent as Commands).rvcOperationalState.goHome(),
  );
}

async function selectAreas(endpoint: Endpoint, newAreas: number[]) {
  await endpoint.act((agent) =>
    (agent as Commands).serviceArea.selectAreas({ newAreas }),
  );
}

// the three invokes from the issue
async function siriStart(endpoint: Endpoint, areas: number[] = []) {
  await selectAreas(endpoint, areas);
  await endpoint.act((agent) =>
    (agent as Commands).rvcCleanMode.changeToMode({ newMode: 0 }),
  );
  await changeRunMode(endpoint, Cleaning);
}

// biome-ignore lint/suspicious/noExplicitAny: read cluster state
const stateOf = (endpoint: Endpoint) => endpoint.state as any;

const shown = (endpoint: Endpoint) => [
  stateOf(endpoint).rvcRunMode.currentMode,
  stateOf(endpoint).rvcOperationalState.operationalState,
];

// For a state HA is pushed again for. The limit is far below the 30 s hold,
// which would end a stuck one as well.
const becomes = (
  endpoint: Endpoint,
  expected: [mode: number, operationalState: number],
) =>
  vi.waitFor(() => expect(shown(endpoint)).toEqual(expected), {
    timeout: 10_000,
    interval: 10,
  });

function completions(endpoint: Endpoint): number[] {
  const seen: number[] = [];
  (endpoint.events as Commands).rvcOperationalState.operationCompletion.on(
    (p: { completionErrorCode: number }) => seen.push(p.completionErrorCode),
  );
  return seen;
}

const statuses = (endpoint: Endpoint) =>
  stateOf(endpoint).serviceArea.progress.map(
    (p: ServiceArea.Progress) => p.status,
  );

// What HomeAssistantActions does once a call failed after its retries (#446)
const haCallFails = (action: string, entityId = "vacuum.robot") =>
  actions.failed.emit(entityId, action, entityId);

// only the timers the hold needs, the node keeps its own I/O
const fakeTimers = () =>
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "Date"],
    shouldAdvanceTime: true,
  });

const pass = (seconds: number) => vi.advanceTimersByTimeAsync(seconds * 1000);

vi.setConfig({ testTimeout: 30_000 });

describe("#595 controller start HA has not confirmed", () => {
  it("stays Cleaning and Running while HA still says docked", async () => {
    const endpoint = await mount();
    expect(shown(endpoint)).toEqual([Idle, Charging]);

    await siriStart(endpoint);
    expect(calls.map((c) => c.action)).toEqual([
      "select.select_option",
      "vacuum.start",
    ]);
    const reports: unknown[] = [];
    const events = endpoint.events as Commands;
    events.rvcRunMode.currentMode$Changed.on((v: number) => {
      reports.push(v);
    });
    events.rvcOperationalState.operationalState$Changed.on((v: number) => {
      reports.push(v);
    });

    await haState(endpoint, "docked");
    await haState(endpoint, "idle");
    expect(shown(endpoint)).toEqual([Cleaning, Running]);
    expect(statuses(endpoint)).toEqual([Operating, Pending]);

    await haState(endpoint, "cleaning");
    expect(shown(endpoint)).toEqual([Cleaning, Running]);
    expect(reports).toEqual([]);

    // confirmed, HA decides again
    await haState(endpoint, "docked");
    expect(shown(endpoint)).toEqual([Idle, Charging]);
  });

  it("drops both after 30 s without another HA update", async () => {
    const endpoint = await mount();
    const seen = completions(endpoint);
    fakeTimers();
    await siriStart(endpoint);

    await pass(29);
    expect(shown(endpoint)).toEqual([Cleaning, Running]);
    await pass(2);
    await becomes(endpoint, [Idle, Charging]);
    expect(seen).toEqual([]);

    // the mop is washed, HA reports the same job late
    expect(getSession(endpoint).wholeHome).toBe(true);
    await haState(endpoint, "cleaning");
    expect(shown(endpoint)).toEqual([Cleaning, Running]);
    expect(stateOf(endpoint).serviceArea.currentArea).toBe(KITCHEN);
    expect(statuses(endpoint)).toEqual([Operating, Pending]);
  });

  it("a second start gets its own 30 s", async () => {
    const endpoint = await mount();
    fakeTimers();
    await siriStart(endpoint);
    await pass(20);
    await siriStart(endpoint);

    await pass(20);
    await haState(endpoint, "docked");
    expect(shown(endpoint)).toEqual([Cleaning, Running]);
    await pass(11);
    await becomes(endpoint, [Idle, Charging]);
  });

  it("drops both at once when the start call fails", async () => {
    const endpoint = await mount();
    await siriStart(endpoint);
    await haState(endpoint, "docked");
    expect(shown(endpoint)).toEqual([Cleaning, Running]);

    haCallFails("vacuum.start");
    await becomes(endpoint, [Idle, Charging]);
    expect(statuses(endpoint)).toEqual([]);
  });

  // The drop of the start and the HA state pushed after it both wait for the
  // run mode lock, the drop has to come first on every device
  it.each([
    ["server mode vacuum", mount, "vacuum.robot", "vacuum.start", Charging],
    ["vacuum", mountBridged, "vacuum.robot", "vacuum.start", Charging],
    [
      "lawn mower",
      mountMower,
      "lawn_mower.robot",
      "lawn_mower.start_mowing",
      Docked,
    ],
  ])("drops a failed start while the %s is locked", async (...args) => {
    const [, mountDevice, entityId, action, atBase] = args;
    const endpoint = await mountDevice();
    await changeRunMode(endpoint, Cleaning);
    await haState(endpoint, "docked", entityId);
    expect(shown(endpoint)).toEqual([Cleaning, Running]);

    // a write locks the run mode until its transaction ends
    let unlock = () => {};
    const locked = endpoint.act(async (agent) => {
      const { state } = (agent as Commands).rvcRunMode;
      state.supportedModes = [...state.supportedModes];
      await new Promise<void>((resolve) => {
        unlock = resolve;
      });
    });
    haCallFails(action, entityId);
    // long enough for both to queue up for the lock
    await new Promise((r) => setTimeout(r, 40));
    expect(shown(endpoint)).toEqual([Cleaning, Running]);
    unlock();
    await locked;

    await becomes(endpoint, [Idle, atBase]);
  });

  it("is not held when the robot was driving home at the start", async () => {
    const endpoint = await mount();
    await haState(endpoint, "returning");
    await siriStart(endpoint);
    expect(shown(endpoint)).toEqual([Cleaning, SeekingCharger]);
    const pairs: unknown[] = [];
    (
      endpoint.events as Commands
    ).rvcOperationalState.operationalState$Changed.on(() => {
      pairs.push(shown(endpoint));
    });

    await haState(endpoint, "docked");
    await becomes(endpoint, [Idle, Charging]);
    // not Cleaning at the dock in between either
    expect(pairs).toEqual([[Idle, Charging]]);
  });

  it.each([
    ["bin_full", OperationalError],
    ["saving_map", UpdatingMaps],
  ])("ends when the robot reports %s at the dock", async (state, shows) => {
    const endpoint = await mount({ readinessEntity: READINESS });
    await siriStart(endpoint);
    await haState(endpoint, "docked");
    expect(shown(endpoint)).toEqual([Cleaning, Running]);

    // a stopped clock: the state pushed again must not equal this one
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 1000 });
    readiness = state;
    await haState(endpoint, "docked");
    await becomes(endpoint, [Idle, shows]);
    vi.useRealTimers();

    readiness = "ready";
    await haState(endpoint, "docked");
    await becomes(endpoint, [Idle, Charging]);
  });

  it("does not hold a start during a job HA already confirmed", async () => {
    const endpoint = await mount();
    await siriStart(endpoint);
    await haState(endpoint, "cleaning");
    await siriStart(endpoint);
    expect(shown(endpoint)).toEqual([Cleaning, Running]);

    await haState(endpoint, "docked");
    await becomes(endpoint, [Idle, Charging]);
  });

  it("calls the robot back when the controller sends GoHome", async () => {
    const endpoint = await mount();
    await siriStart(endpoint);
    calls = [];

    await goHome(endpoint);
    expect(calls).toEqual([{ action: "vacuum.return_to_base" }]);
    expect(getSession(endpoint).activeAreas).toEqual([]);

    await haState(endpoint, "docked");
    expect(shown(endpoint)).toEqual([Idle, Charging]);
  });

  it("ends on a controller stop", async () => {
    const endpoint = await mount();
    await siriStart(endpoint);
    await changeRunMode(endpoint, Idle);

    await haState(endpoint, "docked");
    expect(shown(endpoint)).toEqual([Idle, Charging]);
  });

  it("shows an error at once and does not come back from it", async () => {
    const endpoint = await mount();
    await siriStart(endpoint);

    await haState(endpoint, "error");
    expect(shown(endpoint)).toEqual([Idle, OperationalError]);
    expect(getSession(endpoint).activeAreas).toEqual([]);

    await haState(endpoint, "docked");
    expect(shown(endpoint)).toEqual([Idle, Charging]);
  });

  it.each([
    ["returning", Idle, SeekingCharger],
    ["paused", Cleaning, Paused],
    ["unavailable", Idle, Stopped],
    ["unknown", Idle, Stopped],
  ])("never hides %s", async (state, mode, operationalState) => {
    const endpoint = await mount();
    await siriStart(endpoint);

    await haState(endpoint, state);
    expect(shown(endpoint)).toEqual([mode, operationalState]);
  });

  it("holds a lawn mower start too", async () => {
    const endpoint = await mountMower();
    fakeTimers();
    await changeRunMode(endpoint, Cleaning);
    await haState(endpoint, "docked", "lawn_mower.robot");
    expect(shown(endpoint)).toEqual([Cleaning, Running]);

    await pass(31);
    await becomes(endpoint, [Idle, Docked]);

    await haState(endpoint, "mowing", "lawn_mower.robot");
    expect(shown(endpoint)).toEqual([Cleaning, Running]);
    await haState(endpoint, "docked", "lawn_mower.robot");
    expect(shown(endpoint)).toEqual([Idle, Docked]);
  });
});

describe("queued rooms", () => {
  async function dockAfterKitchen() {
    const endpoint = await mount();
    await siriStart(endpoint, [KITCHEN, LIVING]);
    await haState(endpoint, "cleaning");
    calls = [];
    await haState(endpoint, "docked");
    expect(calls).toEqual([
      { action: "script.clean_room", data: { room: "Living Room" } },
    ]);
    expect(statuses(endpoint)).toEqual([Completed, Operating]);
    return endpoint;
  }

  it("shows the dock between two rooms and ends after the last one", async () => {
    const endpoint = await dockAfterKitchen();
    expect(shown(endpoint)).toEqual([Idle, Charging]);
    await haState(endpoint, "docked");
    expect(shown(endpoint)).toEqual([Idle, Charging]);
    expect(statuses(endpoint)).toEqual([Completed, Operating]);

    await haState(endpoint, "cleaning");
    expect(shown(endpoint)).toEqual([Cleaning, Running]);
    await haState(endpoint, "docked");
    expect(calls).toHaveLength(1);
    expect(statuses(endpoint)).toEqual([Completed, Completed]);
    expect(stateOf(endpoint).serviceArea.currentArea).toBeNull();
    expect(getSession(endpoint).activeAreas).toEqual([]);
  });

  it.each([
    ["its call fails", async (_: Endpoint) => haCallFails("script.clean_room")],
    ["HA reports an error", async (e: Endpoint) => haState(e, "error")],
  ])("keeps the cleaned room and skips the next when %s", async (_, fail) => {
    const endpoint = await dockAfterKitchen();
    await fail(endpoint);

    await vi.waitFor(() =>
      expect(statuses(endpoint)).toEqual([Completed, Skipped]),
    );
    expect(stateOf(endpoint).serviceArea.currentArea).toBeNull();
    expect(getSession(endpoint).activeAreas).toEqual([]);
    expect(getSession(endpoint).pendingDispatches).toEqual([]);
  });
});

describe("stop while Home Assistant is unreachable", () => {
  it.each([
    ["Stop", (e: Endpoint) => changeRunMode(e, Idle)],
    ["GoHome", goHome],
  ])("%s fails and keeps the job", async (_, command) => {
    const endpoint = await mount();
    await siriStart(endpoint, [KITCHEN, LIVING]);
    await haState(endpoint, "cleaning");
    calls = [];

    actions.available = false;
    await expect((async () => command(endpoint))()).rejects.toThrow(
      "Home Assistant is not reachable",
    );
    expect(calls).toEqual([]);
    expect(getSession(endpoint).activeAreas).toEqual([KITCHEN, LIVING]);
    expect(getSession(endpoint).pendingDispatches).toHaveLength(1);
    expect(statuses(endpoint)).toEqual([Operating, Pending]);
    expect(shown(endpoint)).toEqual([Cleaning, Running]);

    // the robot never got the stop, its next room still follows
    actions.available = true;
    await haState(endpoint, "docked");
    expect(calls).toEqual([
      { action: "script.clean_room", data: { room: "Living Room" } },
    ]);
    expect(statuses(endpoint)).toEqual([Completed, Operating]);
  });
});
