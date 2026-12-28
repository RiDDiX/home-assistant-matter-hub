// requirePinForRemoteOperation was written only by update(), which runs on a
// Home Assistant state change. A PIN added through a controller or the web API
// therefore was not enforced, and unlockDoor kept letting a PIN-less command
// through until the entity happened to change.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  EntityMappingConfig,
  HomeAssistantEntityInformation,
} from "@home-assistant-matter-hub/common";
import { Environment, VariableService } from "@matter/general";
import { Endpoint, VendorId } from "@matter/main";
import { DoorLock } from "@matter/main/clusters";
import { ServerNode } from "@matter/main/node";
import { OccurrenceManager } from "@matter/main/protocol";
import { Priority } from "@matter/main/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BridgeDataProvider } from "../../../../services/bridges/bridge-data-provider.js";
import {
  type HomeAssistantAction,
  HomeAssistantActions,
} from "../../../../services/home-assistant/home-assistant-actions.js";
import type { AppStorage } from "../../../../services/storage/app-storage.js";
import { BridgeStorage } from "../../../../services/storage/bridge-storage.js";
import { EntityMappingStorage } from "../../../../services/storage/entity-mapping-storage.js";
import { LockCredentialStorage } from "../../../../services/storage/lock-credential-storage.js";
import { HomeAssistantEntityBehavior } from "../../../behaviors/home-assistant-entity-behavior.js";
import { AggregatorEndpoint } from "../../aggregator-endpoint.js";
import { LockDevice } from "./index.js";

let dir: string;
let env: Environment;
let calls: HomeAssistantAction[];
let storage: LockCredentialStorage;
let server: ServerNode | undefined;
let keypadCall: (service: string, data: object) => Promise<void>;

const memoryAppStorage = () =>
  ({
    createContext: () => ({
      get: async () => ({ version: 2, credentials: [] }),
      set: async () => {},
    }),
  }) as unknown as AppStorage;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "hamh-lock-pin-"));
  env = new Environment("test", Environment.default);
  env.get(VariableService).set("storage.path", dir);
  calls = [];
  keypadCall = async () => {};
  env.set(HomeAssistantActions, {
    call(action: HomeAssistantAction) {
      calls.push(action);
    },
    callAction: (_domain: string, service: string, data: object) =>
      keypadCall(service, data),
    // biome-ignore lint/suspicious/noExplicitAny: test stub
  } as any);
  storage = new LockCredentialStorage(memoryAppStorage());
  await storage.construction;
  env.set(LockCredentialStorage, storage);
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
});

afterEach(async () => {
  vi.useRealTimers();
  await server?.close().catch(() => {});
  server = undefined;
  rmSync(dir, { recursive: true, force: true });
});

function lockEntity(
  lockState: string,
  supportedFeatures: number,
): HomeAssistantEntityInformation {
  const state = {
    entity_id: "lock.front_door",
    state: lockState,
    attributes: {
      friendly_name: "Front Door",
      supported_features: supportedFeatures,
    },
    context: { id: "ctx" },
    last_changed: "2026-01-01T00:00:00",
    last_updated: "2026-01-01T00:00:00",
  };
  // biome-ignore lint/suspicious/noExplicitAny: test fixture
  return { entity_id: "lock.front_door", state: state as any };
}

async function mount(features = 0, mapping?: EntityMappingConfig) {
  server = await ServerNode.create({
    // biome-ignore lint/suspicious/noExplicitAny: env valid at runtime
    environment: env as any,
    id: "lock-pin-node",
    network: { port: 0 },
    commissioning: { passcode: 20202021, discriminator: 3840 },
    basicInformation: { vendorId: VendorId(0xfff1), productId: 0x8000 },
  });
  const aggregator = new AggregatorEndpoint("aggregator");
  await server.add(aggregator);
  const entity = lockEntity("locked", features);
  const endpoint = new Endpoint(LockDevice({ entity, mapping } as never), {
    id: "lock",
  });
  await aggregator.add(endpoint);
  // The first event ever waits for its number, take that one here.
  await server.env.get(OccurrenceManager).add({
    endpointId: 0,
    clusterId: 0,
    eventId: 0,
    priority: Priority.Debug,
    epochTimestamp: 0,
    payload: {},
  } as never);
  return endpoint;
}

// The store change lands through a reactor, give slow CI runners time.
const requirePin = (endpoint: Endpoint) =>
  expect.poll(
    // biome-ignore lint/suspicious/noExplicitAny: read cluster state
    () => (endpoint.state as any).doorLock.requirePinForRemoteOperation,
    { timeout: 3000 },
  );

function unlock(endpoint: Endpoint, pinCode?: Uint8Array) {
  return endpoint.act(async (agent) => {
    // biome-ignore lint/suspicious/noExplicitAny: invoke the door lock command
    await (agent as any).doorLock.unlockDoor({ pinCode: pinCode ?? null });
  });
}

// biome-ignore lint/suspicious/noExplicitAny: requests as a controller sends them
function invoke(endpoint: Endpoint, command: string, request: any) {
  return endpoint.act((agent) =>
    // biome-ignore lint/suspicious/noExplicitAny: invoke the door lock command
    (agent as any).doorLock[command](request),
  );
}

// The event store a controller's read and subscription are served from.
async function stored(name: keyof typeof DoorLock.events) {
  const payloads: unknown[] = [];
  const store = server?.env.get(OccurrenceManager);
  for await (const { clusterId, eventId, payload } of store?.get() ?? []) {
    if (clusterId === DoorLock.id && eventId === DoorLock.events[name].id) {
      payloads.push(payload);
    }
  }
  return payloads;
}

const bytes = (pin: string) => new TextEncoder().encode(pin);
const entityId = "lock.front_door";
const remote = {
  operationSource: DoorLock.OperationSource.Remote,
  fabricIndex: null,
  sourceNode: null,
};

describe("PIN enforcement follows the credential store (#464 follow-up)", () => {
  it("enforces a PIN added without any Home Assistant state change", async () => {
    const endpoint = await mount();
    // biome-ignore lint/suspicious/noExplicitAny: read cluster state
    expect((endpoint.state as any).doorLock.requirePinForRemoteOperation).toBe(
      false,
    );
    await unlock(endpoint);
    expect(calls.length).toBe(1);

    await storage.setCredential({
      entityId: "lock.front_door",
      pinCode: "4321",
    });
    await requirePin(endpoint).toBe(true);
    calls.length = 0;
    await expect(unlock(endpoint)).rejects.toThrow();
    expect(calls.length).toBe(0);

    await unlock(endpoint, new TextEncoder().encode("4321"));
    expect(calls.length).toBe(1);
  });

  it("stops requiring a PIN once the credential is gone", async () => {
    const endpoint = await mount();
    await storage.setCredential({
      entityId: "lock.front_door",
      pinCode: "4321",
    });
    await requirePin(endpoint).toBe(true);
    await storage.deleteCredential("lock.front_door");
    await requirePin(endpoint).toBe(false);
    calls.length = 0;
    await unlock(endpoint);
    expect(calls.length).toBe(1);
  });

  it("locks out after the advertised number of wrong PINs", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const endpoint = await mount();
    await storage.setCredential({
      entityId: "lock.front_door",
      pinCode: "4321",
    });
    await requirePin(endpoint).toBe(true);
    const alarms: unknown[] = [];
    // biome-ignore lint/suspicious/noExplicitAny: subscribe to the cluster event
    (endpoint.events as any).doorLock.doorLockAlarm.on((e: unknown) =>
      alarms.push(e),
    );
    const good = new TextEncoder().encode("4321");
    const bad = new TextEncoder().encode("0000");
    calls.length = 0;
    await expect(unlock(endpoint, bad)).rejects.toThrow("Invalid PIN");
    await expect(unlock(endpoint)).rejects.toThrow("PIN code required");
    expect(alarms).toHaveLength(0);
    await expect(unlock(endpoint, bad)).rejects.toThrow("Invalid PIN");
    expect(alarms).toEqual([
      { alarmCode: DoorLock.AlarmCode.WrongCodeEntryLimit },
    ]);

    // The right PIN is refused too until UserCodeTemporaryDisableTime is over.
    await expect(unlock(endpoint, good)).rejects.toThrow("lockout");
    vi.setSystemTime(Date.now() + 10_000);
    await unlock(endpoint, good);
    expect(calls.length).toBe(1);
  });

  // Every parallel attempt passed the lockout check before the first wrong
  // code was counted, so 20 guesses all got an answer.
  it("locks out parallel wrong PINs too", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const endpoint = await mount();
    await storage.setCredential({
      entityId: "lock.front_door",
      pinCode: "4321",
    });
    await requirePin(endpoint).toBe(true);
    calls.length = 0;
    const results = await Promise.allSettled(
      Array.from({ length: 12 }, (_, i) =>
        unlock(endpoint, new TextEncoder().encode(String(9000 + i))),
      ),
    );
    const messages = results.map((result) =>
      result.status === "rejected" ? String(result.reason) : "unlocked",
    );
    expect(messages.filter((m) => m.includes("Invalid PIN"))).toHaveLength(3);
    expect(messages.filter((m) => m.includes("lockout"))).toHaveLength(9);
    await expect(
      unlock(endpoint, new TextEncoder().encode("4321")),
    ).rejects.toThrow("lockout");
    expect(calls.length).toBe(0);
  });
});

describe.each([
  ["PIN", 0],
  ["PIN and unbolting", 1],
])("lock events of PIN commands (%s)", (_, features) => {
  const { Add, Modify, Clear } = DoorLock.DataOperationType;
  const { UserIndex, Pin } = DoorLock.LockDataType;
  const pin = (credentialIndex: number) => ({
    credentialType: DoorLock.CredentialType.Pin,
    credentialIndex,
  });
  const change = (
    lockDataType: DoorLock.LockDataType,
    dataOperationType: DoorLock.DataOperationType,
    userIndex: number,
    dataIndex = userIndex,
  ) => ({ lockDataType, dataOperationType, ...remote, userIndex, dataIndex });

  it("stores the error and the alarm of a refused command", async () => {
    const endpoint = await mount(features);
    await storage.setCredential({ entityId, pinCode: "4321" });
    const refused = {
      lockOperationType: DoorLock.LockOperationType.Unlock,
      operationError: DoorLock.OperationError.InvalidCredential,
      ...remote,
      userIndex: null,
      credentials: null,
    };
    await expect(unlock(endpoint)).rejects.toThrow("PIN code required");
    await expect(unlock(endpoint, bytes("1"))).rejects.toThrow("Invalid PIN");
    expect(await stored("lockOperationError")).toEqual([refused, refused]);
    expect(await stored("doorLockAlarm")).toEqual([]);
    await expect(unlock(endpoint, bytes("2"))).rejects.toThrow("Invalid PIN");
    await expect(unlock(endpoint, bytes("4321"))).rejects.toThrow("lockout");
    expect(await stored("lockOperationError")).toHaveLength(4);
    expect(await stored("doorLockAlarm")).toEqual([
      { alarmCode: DoorLock.AlarmCode.WrongCodeEntryLimit },
    ]);
    expect(calls).toEqual([]);
  });

  it("names the user whose PIN unlocked", async () => {
    const endpoint = await mount(features);
    await storage.setCredential({ entityId, pinCode: "4321" });
    await storage.setCredential(
      { entityId, pinCode: "8765", credentialIndex: 7 },
      2,
    );
    await unlock(endpoint, bytes("8765"));
    await endpoint.setStateOf(HomeAssistantEntityBehavior, {
      entity: lockEntity("unlocked", features),
    });
    const events = await stored("lockOperation");
    expect(events).toEqual([
      {
        lockOperationType: DoorLock.LockOperationType.Unlock,
        ...remote,
        userIndex: 2,
        credentials: [pin(7)],
      },
    ]);
  });

  it("reports user and PIN changes once they are stored", async () => {
    const endpoint = await mount(features);
    const setCredential = (
      operationType: DoorLock.DataOperationType,
      index: number,
      code: string,
      userIndex: number | null,
    ) =>
      invoke(endpoint, "setCredential", {
        operationType,
        credential: pin(index),
        credentialData: bytes(code),
        userIndex,
        userStatus: null,
        userType: null,
      });
    const setUser = (operationType: DoorLock.DataOperationType) =>
      invoke(endpoint, "setUser", {
        operationType,
        userIndex: 3,
        userName: "Ann",
        userUniqueId: null,
        userStatus: null,
        userType: null,
        credentialRule: null,
      });
    const seen: unknown[] = [];
    const news = async () => {
      const added = (await stored("lockUserChange")).slice(seen.length);
      seen.push(...added);
      return added;
    };

    await setUser(Add);
    await setUser(Modify);
    expect(await news()).toEqual([
      change(UserIndex, Add, 3),
      change(UserIndex, Modify, 3),
    ]);
    await expect(setUser(Add)).rejects.toThrow("occupied");
    // too short, refused
    await setCredential(Add, 5, "1", 3);
    expect(await news()).toEqual([]);

    await setCredential(Add, 5, "1111", 3);
    await setCredential(Modify, 5, "2222", null);
    // the lock picks index and user
    await setCredential(Add, 0, "3333", null);
    expect(await news()).toEqual([
      change(Pin, Add, 3, 5),
      change(Pin, Modify, 3, 5),
      change(UserIndex, Add, 1),
      change(Pin, Add, 1),
    ]);

    // the user goes with its only PIN
    await invoke(endpoint, "clearCredential", { credential: pin(5) });
    await invoke(endpoint, "clearCredential", { credential: pin(5) });
    await invoke(endpoint, "clearUser", { userIndex: 1 });
    await invoke(endpoint, "clearUser", { userIndex: 1 });
    expect(await news()).toEqual([
      change(Pin, Clear, 3, 5),
      change(UserIndex, Clear, 3),
      change(UserIndex, Clear, 1),
    ]);

    await setCredential(Add, 1, "1111", null);
    await invoke(endpoint, "clearCredential", { credential: null });
    await setCredential(Add, 1, "1111", null);
    await invoke(endpoint, "clearUser", { userIndex: 0xfffe });
    expect((await news()).slice(2)).toEqual([
      change(Pin, Clear, 0xfffe),
      change(UserIndex, Clear, 1),
      change(UserIndex, Add, 1),
      change(Pin, Add, 1),
      change(UserIndex, Clear, 0xfffe),
    ]);
    expect(JSON.stringify(seen)).not.toMatch(/1111|2222|3333/);
  });
});

// The keypad holds one PIN, a lock that got its keypad later can have more.
it("asks for the PIN of user 2 on a keypad lock too", async () => {
  const lockUsercodeService = "zwave_js.set_lock_usercode";
  const endpoint = await mount(0, { entityId, lockUsercodeService });
  await storage.setCredential({ entityId, pinCode: "8765" }, 2);
  // biome-ignore lint/suspicious/noExplicitAny: inspect cluster state
  const state = () => (endpoint.state as any).doorLock;
  await expect.poll(() => state().requirePinForRemoteOperation).toBe(true);
  await expect(unlock(endpoint)).rejects.toThrow("PIN code required");
  await expect(unlock(endpoint, bytes("1111"))).rejects.toThrow("Invalid PIN");
  expect(calls).toEqual([]);
  await unlock(endpoint, bytes("8765"));
  expect(calls).toEqual([{ action: "lock.unlock", data: { code: "8765" } }]);

  await storage.toggleEnabled(entityId, false, 2);
  await unlock(endpoint);
  expect(calls).toHaveLength(2);
});

describe("a keypad that only another bridge maps", () => {
  const otherBridge: EntityMappingConfig = {
    entityId,
    lockUsercodeService: "zwave_js.set_lock_usercode",
    lockUsercodeSlot: 4,
  };
  let keypadCalls: unknown[];

  beforeEach(() => {
    env.set(BridgeStorage, {
      bridges: [{ id: "a" }, { id: "b" }],
    } as unknown as BridgeStorage);
    env.set(EntityMappingStorage, {
      getMapping: (bridgeId: string) =>
        bridgeId === "b" ? otherBridge : undefined,
    } as unknown as EntityMappingStorage);
    keypadCalls = [];
    keypadCall = async (service, data) => {
      keypadCalls.push([service, data]);
    };
  });

  it.each([
    ["clearUser", { userIndex: 1 }],
    ["clearUser", { userIndex: 0xfffe }],
    ["clearCredential", { credential: null }],
  ])("%s with %j clears it, or keeps the PIN", async (command, request) => {
    const endpoint = await mount();
    await storage.setCredential({ entityId, pinCode: "4321" });
    const works = keypadCall;
    keypadCall = async () => {
      throw new Error("lock said no");
    };
    await expect(invoke(endpoint, command, request)).rejects.toThrow(
      "Could not clear the PIN on the lock",
    );
    expect(storage.getSlots(entityId)).toEqual([1]);
    expect(await stored("lockUserChange")).toEqual([]);

    keypadCall = works;
    await invoke(endpoint, command, request);
    expect(keypadCalls).toEqual([["clear_lock_usercode", { code_slot: 4 }]]);
    expect(storage.getSlots(entityId)).toEqual([]);
  });

  it("gets a new PIN of user 1, and only that one", async () => {
    const endpoint = await mount();
    const add = (slot: number, pinCode: string) =>
      invoke(endpoint, "setCredential", {
        operationType: DoorLock.DataOperationType.Add,
        credential: {
          credentialType: DoorLock.CredentialType.Pin,
          credentialIndex: slot,
        },
        credentialData: bytes(pinCode),
        userIndex: slot,
        userStatus: null,
        userType: null,
      });
    await add(1, "4321");
    await add(2, "8765");
    expect(storage.getSlots(entityId)).toEqual([1, 2]);
    await invoke(endpoint, "clearUser", { userIndex: 2 });
    expect(keypadCalls).toEqual([
      ["set_lock_usercode", { code_slot: 4, usercode: "4321" }],
    ]);
    // a keypad code cannot be switched off
    await expect(
      invoke(endpoint, "setUser", {
        operationType: DoorLock.DataOperationType.Modify,
        userIndex: 1,
        userName: null,
        userUniqueId: null,
        userStatus: DoorLock.UserStatus.OccupiedDisabled,
        userType: null,
        credentialRule: null,
      }),
    ).rejects.toThrow("cannot be disabled");
  });
});
