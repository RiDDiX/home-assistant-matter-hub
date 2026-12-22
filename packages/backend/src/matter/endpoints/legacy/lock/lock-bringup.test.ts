import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  HomeAssistantEntityInformation,
  HomeAssistantEntityRegistry,
} from "@home-assistant-matter-hub/common";
import { Environment, VariableService } from "@matter/general";
import { Endpoint, VendorId } from "@matter/main";
import { DoorLock } from "@matter/main/clusters";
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
  await server?.close();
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
    const lockId = lockState.entity_id;
    const latchId = "lock.latch";
    const contactId = "binary_sensor.front_door";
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
    const lockId = "lock.front_door";
    const contactId = "binary_sensor.front_door";
    const lockState = lockEntity().state;
    lockState.attributes.supported_features = withUnbolt ? 1 : 0;
    const contactState = {
      ...lockState,
      entity_id: contactId,
      state: "off",
      attributes: { device_class: "door" },
    };
    const states: HomeAssistantStates = {
      [lockId]: lockState,
      [contactId]: contactState,
    };
    const entities = {
      [lockId]: { entity_id: lockId } as HomeAssistantEntityRegistry,
      [contactId]: { entity_id: contactId } as HomeAssistantEntityRegistry,
    };
    const registry = {
      areas: new Map(),
      devices: {},
      entities,
      labels: [],
      states,
    } as unknown as HomeAssistantRegistry;
    const call = vi.fn();
    env.set(HomeAssistantActions, { call } as unknown as HomeAssistantActions);
    env.set(EntityStateProvider, new EntityStateProvider(registry));
    const endpoint = await LegacyEndpoint.create(
      new BridgeRegistry(registry, env.get(BridgeDataProvider)),
      lockId,
      {
        entityId: lockId,
        doorPositionEntity: contactId,
        lockWithoutPin: !withPin,
      },
    );
    if (!endpoint) throw new Error("Expected a lock endpoint");
    expect(endpoint.mappedEntityIds).toContain(contactId);

    const doorLock = await mount(endpoint);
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

    delete states[contactId];
    await endpoint.updateStates(states);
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
      await reportContact("off");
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
