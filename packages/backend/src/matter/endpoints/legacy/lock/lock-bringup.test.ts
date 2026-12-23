import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  EntityMappingConfig,
  HomeAssistantEntityInformation,
  HomeAssistantEntityRegistry,
} from "@home-assistant-matter-hub/common";
import { Environment, Logger, VariableService } from "@matter/general";
import { type ClusterBehavior, Endpoint, VendorId } from "@matter/main";
import { DoorLock } from "@matter/main/clusters";
import { DataModelPath } from "@matter/main/model";
import { ServerNode } from "@matter/main/node";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BridgeDataProvider } from "../../../../services/bridges/bridge-data-provider.js";
import { BridgeRegistry } from "../../../../services/bridges/bridge-registry.js";
import { EntityStateProvider } from "../../../../services/bridges/entity-state-provider.js";
import { HomeAssistantActions } from "../../../../services/home-assistant/home-assistant-actions.js";
import type {
  HomeAssistantRegistry,
  HomeAssistantStates,
} from "../../../../services/home-assistant/home-assistant-registry.js";
import { LockCredentialStorage } from "../../../../services/storage/lock-credential-storage.js";
import { AggregatorEndpoint } from "../../aggregator-endpoint.js";
import { UserComposedEndpoint } from "../../composed/user-composed-endpoint.js";
import { LegacyEndpoint } from "../legacy-endpoint.js";
import { LockDevice } from "./index.js";

// A DoorLock must advertise supportedOperatingModes with the mandatory
// AlwaysSet bits (5-15) all set; matter.js rejects any other value.
// This brings the real lock endpoint online and checks the wire value (#spec).

let dir: string;
let env: Environment;
let server: ServerNode | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hamh-lock-"));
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
});

afterEach(async () => {
  vi.useRealTimers();
  await server?.close();
  vi.restoreAllMocks();
  server = undefined;
  rmSync(dir, { recursive: true, force: true });
});

function lockEntity(): HomeAssistantEntityInformation {
  const state = {
    entity_id: "lock.front_door",
    state: "locked",
    attributes: { friendly_name: "Front Door" },
    context: { id: "ctx" },
    last_changed: "2026-01-01T00:00:00",
    last_updated: "2026-01-01T00:00:00",
  };
  // biome-ignore lint/suspicious/noExplicitAny: test fixture
  return { entity_id: "lock.front_door", state: state as any };
}

async function mount(endpoint: Endpoint) {
  server = await ServerNode.create({
    // biome-ignore lint/suspicious/noExplicitAny: env valid at runtime
    environment: env as any,
    id: "lock-node",
    network: { port: 0 },
    commissioning: { passcode: 20202021, discriminator: 3840 },
    basicInformation: { vendorId: VendorId(0xfff1), productId: 0x8000 },
  });
  const aggregator = new AggregatorEndpoint("aggregator");
  await server.add(aggregator);
  await aggregator.add(endpoint);
  // biome-ignore lint/suspicious/noExplicitAny: inspect cluster state
  return () => (endpoint.state as any).doorLock;
}

const lockId = "lock.front_door";
const contactId = "binary_sensor.front_door";

async function mountContactLock(
  mapping: Partial<EntityMappingConfig> = {},
  supportedFeatures = 0,
  contactState = "off",
) {
  const lockState = lockEntity().state;
  lockState.attributes.supported_features = supportedFeatures;
  const contact = {
    ...lockState,
    entity_id: contactId,
    state: contactState,
    attributes: { device_class: "door" },
  };
  const states: HomeAssistantStates = {
    [lockId]: lockState,
    [contactId]: contact,
  };
  const registry = {
    areas: new Map(),
    devices: {},
    entities: {
      [lockId]: { entity_id: lockId } as HomeAssistantEntityRegistry,
      [contactId]: { entity_id: contactId } as HomeAssistantEntityRegistry,
    },
    labels: [],
    states,
  } as unknown as HomeAssistantRegistry;
  const call = vi.fn();
  const actions = { call, available: true, isTargetBlocked: () => false };
  env.set(HomeAssistantActions, actions as unknown as HomeAssistantActions);
  env.set(EntityStateProvider, new EntityStateProvider(registry));
  const bridgeRegistry = new BridgeRegistry(
    registry,
    env.get(BridgeDataProvider),
  );
  const endpoint = await LegacyEndpoint.create(bridgeRegistry, lockId, {
    entityId: lockId,
    doorPositionEntity: contactId,
    ...mapping,
  });
  if (!endpoint) throw new Error("Expected a lock endpoint");
  const doorLock = await mount(endpoint);
  const setState = (entityId: string, state: string) => {
    states[entityId] = { ...states[entityId], state };
  };
  return {
    endpoint,
    bridgeRegistry,
    doorLock,
    states,
    setState,
    call,
    actions,
  };
}

describe("door lock supportedOperatingModes (matter spec)", () => {
  it("brings the lock online with the mandatory alwaysSet bits set", async () => {
    const endpoint = new Endpoint(
      LockDevice({ entity: lockEntity() } as never),
      { id: "lock" },
    );
    const doorLock = await mount(endpoint);
    expect(doorLock().supportedOperatingModes.alwaysSet).toBe(2047);
    expect(doorLock().numberOfTotalUsersSupported).toBe(10);
    expect(doorLock().numberOfPinUsersSupported).toBe(10);
    expect(doorLock().featureMap.doorPositionSensor).toBe(false);
    expect(doorLock().doorState).toBeUndefined();
    expect(doorLock().attributeList).not.toContain(0x23);
  });
});

describe("door position sensor", () => {
  it.each([
    true,
    false,
  ])("relocks a composed lock when only the contact changes (primary on parent: %s)", async (primaryOnParent) => {
    const lockState = { ...lockEntity().state, state: "unlocked" };
    const latchId = "lock.latch";
    const contact = {
      ...lockState,
      entity_id: contactId,
      state: "off",
      attributes: { device_class: "door" },
    };
    const states: HomeAssistantStates = {
      [lockId]: lockState,
      [latchId]: { ...lockState, entity_id: latchId },
      [contactId]: contact,
    };
    const registry = {
      areas: new Map(),
      devices: {},
      entities: Object.fromEntries(
        Object.keys(states).map((id) => [id, { entity_id: id }]),
      ),
      labels: [],
      states,
    } as unknown as HomeAssistantRegistry;
    const dataProvider = env.get(BridgeDataProvider);
    vi.spyOn(
      BridgeRegistry.prototype,
      "isComposedPrimaryOnParentEnabled",
    ).mockReturnValue(primaryOnParent);
    const call = vi.fn();
    env.set(HomeAssistantActions, { call } as unknown as HomeAssistantActions);
    env.set(EntityStateProvider, new EntityStateProvider(registry));
    try {
      const endpoint = await UserComposedEndpoint.create({
        registry: new BridgeRegistry(registry, dataProvider),
        primaryEntityId: lockId,
        mapping: {
          entityId: lockId,
          doorPositionEntity: contactId,
          lockWithoutPin: true,
        },
        composedEntities: [{ entityId: latchId }],
      });
      if (!endpoint) throw new Error("Expected a composed lock");
      await mount(endpoint);
      const primary = primaryOnParent ? endpoint : [...endpoint.parts][0];
      const doorState = () => primary.stateOf("doorLock").doorState;
      expect(doorState()).toBe(DoorLock.DoorState.DoorClosed);
      await primary.setStateOf("doorLock", { autoRelockTime: 1 });

      vi.useFakeTimers();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(call).not.toHaveBeenCalled();

      states[contactId] = { ...contact, state: "on" };
      await endpoint.updateStates(states);
      await vi.advanceTimersByTimeAsync(100);
      expect(doorState()).toBe(DoorLock.DoorState.DoorOpen);

      states[contactId] = contact;
      await endpoint.updateStates(states);
      await vi.advanceTimersByTimeAsync(100);
      expect(doorState()).toBe(DoorLock.DoorState.DoorClosed);
      expect(call).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(call).toHaveBeenCalledExactlyOnceWith(
        { action: "lock.lock" },
        lockId,
      );
      expect(endpoint.mappedEntityIds).toContain(contactId);
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });

  it.each([
    { withPin: true, withUnbolt: true },
    { withPin: true, withUnbolt: false },
    { withPin: false, withUnbolt: true },
    { withPin: false, withUnbolt: false },
  ])("reports the contact independently (PIN: $withPin, unbolting: $withUnbolt)", async ({
    withPin,
    withUnbolt,
  }) => {
    const { endpoint, bridgeRegistry, doorLock, states, call } =
      await mountContactLock({ lockWithoutPin: !withPin }, withUnbolt ? 1 : 0);
    const lockState = states[lockId];
    const contactState = states[contactId];
    expect(endpoint.mappedEntityIds).toContain(contactId);
    expect(doorLock().featureMap).toMatchObject({
      doorPositionSensor: true,
      pinCredential: withPin,
      unbolting: withUnbolt,
    });
    expect(doorLock().doorState).toBe(DoorLock.DoorState.DoorClosed);
    expect(doorLock().lockState).toBe(DoorLock.LockState.Locked);
    expect(doorLock().attributeList).toContain(0x23);
    expect(doorLock().autoRelockTime).toBe(0);
    const changes: DoorLock.DoorState[] = [];
    // biome-ignore lint/suspicious/noExplicitAny: observe the Matter event
    (endpoint.events as any).doorLock.doorStateChange.on(
      ({ doorState }: DoorLock.DoorStateChangeEvent) => {
        changes.push(doorState);
      },
    );

    states[contactId] = { ...contactState, state: "on" };
    await endpoint.updateStates(states);
    await expect
      .poll(() => doorLock().doorState)
      .toBe(DoorLock.DoorState.DoorOpen);
    expect(doorLock().lockState).toBe(DoorLock.LockState.Locked);

    const remaining = { ...states };
    delete remaining[contactId];
    bridgeRegistry.mergeExternalStates(remaining, new Set([contactId]));
    await endpoint.updateStates(remaining);
    await expect.poll(() => doorLock().doorState).toBeNull();

    states[contactId] = contactState;
    await endpoint.updateStates(states);
    await expect
      .poll(() => doorLock().doorState)
      .toBe(DoorLock.DoorState.DoorClosed);
    expect(changes).toEqual([
      DoorLock.DoorState.DoorOpen,
      DoorLock.DoorState.DoorClosed,
    ]);
    expect(call).not.toHaveBeenCalled();

    vi.useFakeTimers();
    try {
      const reportContact = async (state: string) => {
        states[contactId] = { ...contactState, state };
        await endpoint.updateStates(states);
        await vi.advanceTimersByTimeAsync(100);
      };
      states[lockId] = { ...lockState, state: "unlocked" };
      await reportContact("on");
      await reportContact("off");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(call).not.toHaveBeenCalled();

      await endpoint.setStateOf("doorLock", { autoRelockTime: 1 });
      await reportContact("on");
      await reportContact("off");
      await reportContact("unavailable");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(call).not.toHaveBeenCalled();

      await reportContact("on");
      await reportContact("off");
      await reportContact("on");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(call).not.toHaveBeenCalled();

      await reportContact("off");
      await endpoint.setStateOf("doorLock", { autoRelockTime: 0 });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(call).not.toHaveBeenCalled();

      await endpoint.setStateOf("doorLock", { autoRelockTime: 1 });
      await reportContact("on");
      await reportContact("off");
      expect(call).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(call).toHaveBeenCalledExactlyOnceWith(
        { action: "lock.lock" },
        lockId,
      );
      expect(doorLock().lockState).toBe(DoorLock.LockState.Unlocked);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("lock after closing", () => {
  const DELAY = 2;
  type Step = { lock?: string; contact?: string; wait?: number };

  async function setup(
    steps: Step[],
    ...args: Parameters<typeof mountContactLock>
  ) {
    const lock = await mountContactLock(...args);
    const { endpoint, states, setState, call } = lock;
    await endpoint.setStateOf("doorLock", { autoRelockTime: DELAY });
    vi.useFakeTimers();
    const wait = (seconds: number) =>
      vi.advanceTimersByTimeAsync(seconds * 1_000);
    const report = async (...reports: Step[]) => {
      for (const step of reports) {
        if (step.lock) setState(lockId, step.lock);
        if (step.contact) setState(contactId, step.contact);
        await endpoint.updateStates(states);
        await wait(step.wait ?? 0.1);
      }
    };
    const command = (name: string, request: object = {}) =>
      endpoint.act(async (agent) => {
        // biome-ignore lint/suspicious/noExplicitAny: invoke the door lock command
        await (agent as any).doorLock[name](request);
      });
    const actionCalls = () => call.mock.calls.map(([{ action }]) => action);
    await report(...steps);
    return { ...lock, wait, report, command, actionCalls };
  }

  const openAndClose = [
    { lock: "unlocked" },
    { contact: "on" },
    { contact: "off" },
  ];
  // 1.5 s of the 2 s are over, a countdown that is not restarted shows up.
  const nearlyOver = [
    { lock: "unlocked" },
    { contact: "on" },
    { contact: "off", wait: 1.5 },
  ];

  it.each<[string, Step[], string?]>([
    ["the door closes", openAndClose],
    ["the door reopens in between", [...nearlyOver, ...openAndClose.slice(1)]],
    [
      "the contact closes before the lock reports unlocked",
      [{ contact: "on" }, { contact: "off", wait: 1.5 }, { lock: "unlocked" }],
    ],
    [
      "the latch falls back after the door closed",
      [
        { lock: "open" },
        { contact: "on" },
        { contact: "off", wait: 1.5 },
        { lock: "unlocked" },
      ],
    ],
    [
      "the lock is unavailable in between",
      [...nearlyOver, { lock: "unavailable" }, { lock: "unlocked" }],
    ],
    [
      "the lock is jammed in between",
      [...nearlyOver, { lock: "jammed" }, { lock: "unlocked" }],
    ],
    [
      "the contact is lost while open",
      [
        { lock: "unlocked" },
        { contact: "on" },
        { contact: "unavailable", wait: 3 },
        { contact: "off" },
      ],
    ],
    [
      "the contact is lost while closed",
      [...nearlyOver, { contact: "unavailable" }, { contact: "off" }],
    ],
    [
      "the bolt moved out and in while open",
      [
        { lock: "unlocked" },
        { contact: "on" },
        { lock: "locked" },
        { lock: "unlocked" },
        { contact: "off" },
      ],
    ],
    [
      "the door was open at startup",
      [{ lock: "unlocked" }, { contact: "off" }],
      "on",
    ],
  ])("relocks once after the delay when %s", async (_, steps, contactState) => {
    const { wait, call } = await setup(steps, {}, 0, contactState);
    await wait(DELAY - 0.2);
    expect(call).not.toHaveBeenCalled();
    await wait(0.2);
    expect(call).toHaveBeenCalledExactlyOnceWith(
      { action: "lock.lock" },
      lockId,
    );
    await wait(10);
    expect(call).toHaveBeenCalledOnce();
  });

  it.each<[string, Step[]]>([
    ["the door was never opened", [{ lock: "unlocked" }]],
    [
      "the door was last opened before the lock",
      [...openAndClose, { lock: "locked" }, { lock: "unlocked" }],
    ],
    [
      "the door was opened past the locked bolt long before",
      [{ contact: "on" }, { contact: "off", wait: 31 }, { lock: "unlocked" }],
    ],
    ["the door stays open", [...nearlyOver, { contact: "on" }]],
    ["the contact stays lost", [...nearlyOver, { contact: "unavailable" }]],
    ["the lock is locked by hand", [...nearlyOver, { lock: "locked" }]],
  ])("does not relock when %s", async (_, steps) => {
    const { wait, call } = await setup(steps);
    await wait(10);
    expect(call).not.toHaveBeenCalled();
  });

  it("restarts the countdown with a changed delay", async () => {
    const { endpoint, wait, call } = await setup(nearlyOver);
    await endpoint.setStateOf("doorLock", { autoRelockTime: 4 });
    await wait(3.9);
    expect(call).not.toHaveBeenCalled();
    await wait(0.1);
    expect(call).toHaveBeenCalledOnce();
  });

  type Lock = Awaited<ReturnType<typeof mountContactLock>>;
  it.each<[string, "warn" | "debug", RegExp, (lock: Lock) => void]>([
    [
      "the contact reopened",
      "debug",
      /not needed, contact on/,
      ({ setState }) => setState(contactId, "on"),
    ],
    [
      "the lock is locked",
      "debug",
      /not needed, contact off, lock locked/,
      ({ setState }) => setState(lockId, "locked"),
    ],
    [
      "the lock is locking",
      "debug",
      /not needed, contact off, lock locking/,
      ({ setState }) => setState(lockId, "locking"),
    ],
    [
      "Home Assistant is unavailable",
      "warn",
      /Could not relock lock\.front_door .*not reachable/,
      ({ actions }) => {
        actions.available = false;
      },
    ],
    [
      "the lock is blocked",
      "warn",
      /Could not relock lock\.front_door .*calls failed/,
      ({ actions }) => {
        actions.isTargetBlocked = () => true;
      },
    ],
  ])("skips the relock with a log line when %s as it is due", async (_, level, message, change) => {
    const lock = await setup(nearlyOver);
    const log = vi.spyOn(Logger.prototype, level);
    // only the registry knows, the endpoint did not report it yet
    change(lock);
    await lock.wait(1);
    expect(lock.call).not.toHaveBeenCalled();
    expect(
      log.mock.calls.filter(([m]) => message.test(String(m))),
    ).toHaveLength(1);
  });

  it("still relocks while Home Assistant reports unlocking", async () => {
    const { setState, wait, call } = await setup(nearlyOver);
    setState(lockId, "unlocking");
    await wait(1);
    expect(call).toHaveBeenCalledOnce();
  });

  it("drops the countdown on a Matter lock command", async () => {
    const { command, wait, actionCalls } = await setup(nearlyOver);
    await command("lockDoor");
    await wait(10);
    expect(actionCalls()).toEqual(["lock.lock"]);
  });

  it.each([
    { name: "unlockDoor", withPin: true, features: 0, action: "lock.unlock" },
    { name: "unlockDoor", withPin: true, features: 1, action: "lock.open" },
    { name: "unboltDoor", withPin: true, features: 1, action: "lock.unlock" },
    { name: "unlockDoor", withPin: false, features: 0, action: "lock.unlock" },
    { name: "unlockDoor", withPin: false, features: 1, action: "lock.open" },
    { name: "unboltDoor", withPin: false, features: 1, action: "lock.unlock" },
    {
      name: "unlockWithTimeout",
      withPin: true,
      features: 0,
      action: "lock.unlock",
    },
    {
      name: "unlockWithTimeout",
      withPin: true,
      features: 1,
      action: "lock.open",
    },
    {
      name: "unlockWithTimeout",
      withPin: false,
      features: 0,
      action: "lock.unlock",
    },
    {
      name: "unlockWithTimeout",
      withPin: false,
      features: 1,
      action: "lock.open",
    },
  ])("restarts the countdown on a Matter $name (PIN: $withPin, features: $features)", async ({
    name,
    withPin,
    features,
    action,
  }) => {
    const { command, wait, actionCalls } = await setup(
      nearlyOver,
      { lockWithoutPin: !withPin },
      features,
    );
    await command(name, { timeout: 0 });
    await wait(DELAY - 0.1);
    expect(actionCalls()).toEqual([action]);
    await wait(0.1);
    expect(actionCalls()).toEqual([action, "lock.lock"]);
  });

  it("leaves a running UnlockWithTimeout alone", async () => {
    const { command, report, wait, actionCalls } = await setup([]);
    await command("unlockWithTimeout", { timeout: 10 });
    await report(...openAndClose);
    await wait(9.6);
    expect(actionCalls()).toEqual(["lock.unlock"]);
    await wait(0.1);
    expect(actionCalls()).toEqual(["lock.unlock", "lock.lock"]);
  });

  it("reports the relock as an Auto LockOperation", async () => {
    const { endpoint, report, wait } = await setup(openAndClose);
    const events: DoorLock.LockOperationEvent[] = [];
    // biome-ignore lint/suspicious/noExplicitAny: door lock events
    (endpoint.events as any).doorLock.lockOperation.on(
      (event: DoorLock.LockOperationEvent) => events.push(event),
    );
    await wait(DELAY);
    await report({ lock: "locked" });
    expect(events).toMatchObject([
      {
        lockOperationType: DoorLock.LockOperationType.Lock,
        operationSource: DoorLock.OperationSource.Auto,
      },
    ]);
  });

  it("warns when the endpoint closes during the countdown", async () => {
    const { endpoint, call } = await setup(openAndClose);
    const warn = vi.spyOn(Logger.prototype, "warn");
    vi.useRealTimers();
    await endpoint.close();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("pending relock of lock.front_door"),
    );
    expect(call).not.toHaveBeenCalled();
  });

  it("closes without that warning when the lock is already locked", async () => {
    const { endpoint, command, report } = await setup([]);
    await command("unlockWithTimeout", { timeout: 10 });
    await report({ lock: "unlocked" }, { lock: "locked" });
    const warn = vi.spyOn(Logger.prototype, "warn");
    vi.useRealTimers();
    await endpoint.close();
    expect(warn).not.toHaveBeenCalledWith(
      expect.stringContaining("pending relock"),
    );
  });
});

describe("door position sensor on a PIN lock", () => {
  it.each([
    0, 1,
  ])("answers SetCredential on an occupied slot with Occupied (features: %i)", async (features) => {
    const credential = { entityId: lockId, pinCodeHash: "hash", enabled: true };
    env.set(LockCredentialStorage, {
      hasCredential: () => true,
      getSlots: () => [1],
      getCredential: () => credential,
      matchingSlots: async () => [],
      exclusive: (_: string, fn: () => Promise<unknown>) => fn(),
    } as unknown as LockCredentialStorage);
    const { endpoint } = await mountContactLock({}, features);
    const response = await endpoint.act((agent) =>
      // biome-ignore lint/suspicious/noExplicitAny: invoke the door lock command
      (agent as any).doorLock.setCredential({
        operationType: DoorLock.DataOperationType.Add,
        credential: {
          credentialType: DoorLock.CredentialType.Pin,
          credentialIndex: 1,
        },
        credentialData: new TextEncoder().encode("4321"),
        userIndex: 1,
        userStatus: null,
        userType: null,
      }),
    );
    expect(response.status).toBe(DoorLock.StatusCode.Occupied);

    // Occupied is no global status, matter.js rejects it without the patch.
    const { schema, supervisor } = endpoint.behaviors.supported
      .doorLock as unknown as ClusterBehavior.Type;
    const model = schema.commands.find(
      (command) => command.name === "SetCredentialResponse",
    )!;
    expect(() =>
      supervisor.get(model).validate!(response, {} as never, {
        path: new DataModelPath(model.path),
      }),
    ).not.toThrow();
  });
});
