import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type {
  EntityMappingConfig,
  HomeAssistantEntityInformation,
} from "@home-assistant-matter-hub/common";
import {
  Environment,
  Logger,
  Observable,
  VariableService,
} from "@matter/general";
import { Endpoint, VendorId } from "@matter/main";
import { DoorLock } from "@matter/main/clusters";
import { ServerNode } from "@matter/main/node";
import { OccurrenceManager } from "@matter/main/protocol";
import { Priority } from "@matter/main/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// endpoint.act() runs as a local actor, which never sees HA as unreachable.
vi.mock("../../../../utils/transaction-is-offline.js", () => ({
  transactionIsOffline: () => false,
}));

import { BridgeDataProvider } from "../../../../services/bridges/bridge-data-provider.js";
import {
  type HomeAssistantAction,
  HomeAssistantActions,
} from "../../../../services/home-assistant/home-assistant-actions.js";
import { HomeAssistantEntityBehavior } from "../../../behaviors/home-assistant-entity-behavior.js";
import { AggregatorEndpoint } from "../../aggregator-endpoint.js";
import { LockDevice } from "./index.js";

// #586: HA state changes have to reach controllers as LockOperation events,
// once per transition, Remote only for a call HAMH made itself.

const { Lock, Unlock, Unlatch } = DoorLock.LockOperationType;
const { Unspecified, Remote, Auto } = DoorLock.OperationSource;

let dir: string;
let calls: string[];
let servers: ServerNode[];
let failed: Observable<[string, string, string | undefined]>;
let blocked: boolean;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hamh-lock-op-"));
  calls = [];
  servers = [];
  failed = Observable<[string, string, string | undefined]>();
  blocked = false;
});

afterEach(async () => {
  vi.useRealTimers();
  for (const server of servers) {
    await server.close();
  }
  rmSync(dir, { recursive: true, force: true });
});

function makeEnv(): Environment {
  const env = new Environment("test", Environment.default);
  env.get(VariableService).set("storage.path", dir);
  env.set(HomeAssistantActions, {
    call(action: HomeAssistantAction) {
      calls.push(action.action);
    },
    isTargetBlocked: () => blocked,
    failed,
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
        // biome-ignore lint/suspicious/noExplicitAny: test fixture
      } as any,
      // biome-ignore lint/suspicious/noExplicitAny: test fixture
    } as any),
  );
  return env;
}

function lockEntity(
  state: string,
  supportedFeatures: number,
): HomeAssistantEntityInformation {
  const entity = {
    entity_id: "lock.front_door",
    state,
    attributes: {
      friendly_name: "Front Door",
      supported_features: supportedFeatures,
    },
    context: { id: "ctx" },
    last_changed: "2026-01-01T00:00:00",
    last_updated: new Date().toISOString(),
  };
  // biome-ignore lint/suspicious/noExplicitAny: test fixture
  return { entity_id: "lock.front_door", state: entity as any };
}

const noPin: EntityMappingConfig = {
  entityId: "lock.front_door",
  lockWithoutPin: true,
};

async function mount(
  initial: string,
  mapping?: EntityMappingConfig,
  supportedFeatures = 0,
) {
  const server = await ServerNode.create({
    // biome-ignore lint/suspicious/noExplicitAny: env valid at runtime
    environment: makeEnv() as any,
    id: "lock-op-node",
    network: { port: 0 },
    commissioning: { passcode: 20202021, discriminator: 3840 },
    basicInformation: { vendorId: VendorId(0xfff1), productId: 0x8000 },
  });
  servers.push(server);
  const aggregator = new AggregatorEndpoint("aggregator");
  await server.add(aggregator);
  const endpoint = new Endpoint(
    LockDevice({
      entity: lockEntity(initial, supportedFeatures),
      mapping,
    } as never),
    { id: "lock" },
  );
  // What a controller can read. Touching endpoint.events before the add would
  // keep matter.js from storing them at all.
  const store = server.env.get(OccurrenceManager);
  // The first event ever waits for its number, take that one here.
  await store.add({
    endpointId: 0,
    clusterId: 0,
    eventId: 0,
    priority: Priority.Debug,
    epochTimestamp: 0,
    payload: {},
  } as never);
  const events: DoorLock.LockOperationEvent[] = [];
  store.added.on(({ clusterId, eventId, payload }) => {
    if (
      clusterId === DoorLock.id &&
      eventId === DoorLock.events.lockOperation.id
    ) {
      events.push(payload as DoorLock.LockOperationEvent);
    }
  });
  await aggregator.add(endpoint);
  const push = (state: string) =>
    endpoint.setStateOf(HomeAssistantEntityBehavior, {
      entity: lockEntity(state, supportedFeatures),
    });
  const command = (name: string, request: object = {}) =>
    endpoint.act(async (agent) => {
      // biome-ignore lint/suspicious/noExplicitAny: invoke the door lock command
      await (agent as any).doorLock[name](request);
    });
  const summary = () =>
    events.map((e) => [e.lockOperationType, e.operationSource, e.fabricIndex]);
  // biome-ignore lint/suspicious/noExplicitAny: inspect cluster state
  const lockState = () => (endpoint.state as any).doorLock.lockState;
  // The event store a controller's read and subscription are served from.
  const stored = async (name: keyof typeof DoorLock.events) => {
    const payloads: unknown[] = [];
    for await (const { clusterId, eventId, payload } of store.get()) {
      if (clusterId === DoorLock.id && eventId === DoorLock.events[name].id) {
        payloads.push(payload);
      }
    }
    return payloads;
  };
  return { events, push, command, summary, lockState, stored };
}

const variants = [
  ["PIN", undefined, 0],
  ["PIN and unbolting", undefined, 1],
  ["no PIN", noPin, 0],
  ["no PIN and unbolting", noPin, 1],
] as const;

describe("LockOperation events (#586)", () => {
  it("emits nothing at startup", async () => {
    const { events } = await mount("unlocked", noPin);
    expect(events).toEqual([]);
  });

  it("reports HA transitions as Unspecified", async () => {
    const { events, push, summary } = await mount("unlocked", noPin);
    await push("locked");
    await push("locking");
    await push("unlocked");
    expect(summary()).toEqual([
      [Lock, Unspecified, null],
      [Unlock, Unspecified, null],
    ]);
    expect(events[0]).toMatchObject({ userIndex: null, sourceNode: null });
    expect(events[0]).not.toHaveProperty("credentials");
  });

  it("reports a command once, as Remote, when HA echoes it", async () => {
    const { push, command, summary } = await mount("locked", noPin);
    await command("unlockDoor");
    expect(calls).toEqual(["lock.unlock"]);
    expect(summary()).toEqual([]);
    await push("unlocking");
    await push("unlocked");
    expect(summary()).toEqual([[Unlock, Remote, null]]);
    await push("locked");
    expect(summary()).toEqual([
      [Unlock, Remote, null],
      [Lock, Unspecified, null],
    ]);
  });

  it("ignores unavailable in between", async () => {
    const { push, summary } = await mount("locked", noPin);
    await push("unavailable");
    await push("locked");
    await push("jammed");
    await push("locked");
    expect(summary()).toEqual([]);
  });

  it("reports the lock that succeeds after a jam", async () => {
    const { push, command, summary } = await mount("unlocked", noPin);
    await command("lockDoor");
    for (const state of ["locking", "jammed", "locking", "locked"]) {
      await push(state);
    }
    expect(summary()).toEqual([[Lock, Remote, null]]);
    // back where it was before the jam
    await push("jammed");
    await push("locked");
    expect(summary()).toHaveLength(1);
    for (const state of ["jammed", "unavailable", "unlocked"]) {
      await push(state);
    }
    expect(summary().slice(1)).toEqual([[Unlock, Unspecified, null]]);
  });

  it("keeps the controller as the source of a slow lock", async () => {
    const { push, command, summary } = await mount("unlocked", noPin);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    const wait = (s: number) => vi.setSystemTime(Date.now() + s * 1000);
    await command("lockDoor");
    await push("locking");
    wait(45);
    await push("locked");
    expect(summary()).toEqual([[Lock, Remote, null]]);

    // a retry after a late jam still belongs to the command
    await push("unlocked");
    await command("lockDoor");
    await push("locking");
    wait(45);
    await push("jammed");
    wait(5);
    await push("locking");
    await push("locked");
    expect(summary().slice(2)).toEqual([[Lock, Remote, null]]);

    // HA gave up on this one, the later lock is somebody else's
    await push("unlocked");
    await command("lockDoor");
    await push("locking");
    wait(45);
    await push("unlocked");
    wait(5);
    await push("locking");
    await push("locked");
    expect(summary().slice(3)).toEqual([
      [Unlock, Unspecified, null],
      [Lock, Unspecified, null],
    ]);
  });

  it("drops a command HA never echoed within 30 s", async () => {
    const { push, command, summary } = await mount("locked", noPin);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    await command("unlockDoor");
    vi.setSystemTime(Date.now() + 31_000);
    await push("unlocked");
    expect(summary()).toEqual([[Unlock, Unspecified, null]]);
  });

  it("drops a command of the other direction", async () => {
    const { push, command, summary } = await mount("locked", noPin);
    await command("lockDoor");
    await push("unlocked");
    await push("locked");
    expect(summary()).toEqual([
      [Unlock, Unspecified, null],
      [Lock, Unspecified, null],
    ]);
  });

  it("drops a command whose HA call failed", async () => {
    const { push, command, summary } = await mount("locked", noPin);
    await command("unlockDoor");
    failed.emit("lock.front_door", "lock.unlock", "lock.front_door");
    // let the #446 rollback re-push the current state first
    await delay(40);
    await push("unlocked");
    expect(summary()).toEqual([[Unlock, Unspecified, null]]);
  });

  it("reports the UnlockWithTimeout relock as Auto", async () => {
    const { push, command, summary } = await mount("locked", noPin);
    await command("unlockWithTimeout", { timeout: 1 });
    await push("unlocked");
    await expect
      .poll(() => calls, { timeout: 3000 })
      .toEqual(["lock.unlock", "lock.lock"]);
    await push("locking");
    await push("locked");
    expect(summary()).toEqual([
      [Unlock, Remote, null],
      [Lock, Auto, null],
    ]);
  });

  it.each([
    "locking",
    "unlocking",
  ])("starts unlocked while %s", async (state) => {
    for (const mapping of [undefined, noPin]) {
      const { events, lockState } = await mount(state, mapping);
      expect(lockState()).toBe(DoorLock.LockState.Unlocked);
      expect(events).toEqual([]);
      await servers.pop()?.close();
    }
  });

  it("reports the lock that finishes after a start while locking", async () => {
    const { push, summary, lockState } = await mount("locking", noPin);
    await push("locked");
    expect(lockState()).toBe(DoorLock.LockState.Locked);
    expect(summary()).toEqual([[Lock, Unspecified, null]]);
  });

  it.each(
    variants,
  )("does not report a jam while locking as locked (%s)", async (_, mapping, features) => {
    const { push, command, summary, lockState } = await mount(
      "unlocked",
      mapping,
      features,
    );
    await command("lockDoor");
    await push("locking");
    expect(lockState()).toBe(DoorLock.LockState.Unlocked);
    await push("jammed");
    expect(lockState()).toBe(DoorLock.LockState.NotFullyLocked);
    expect(summary()).toEqual([]);
  });

  it("reports an unlock at unlocking and a lock once HA confirms it", async () => {
    const { push, command, summary, lockState } = await mount("locked", noPin);
    await push("unlocking");
    expect(lockState()).toBe(DoorLock.LockState.Unlocked);
    expect(summary()).toEqual([[Unlock, Unspecified, null]]);
    await push("unlocked");
    expect(summary()).toHaveLength(1);
    await command("lockDoor");
    await push("locking");
    expect(summary()).toHaveLength(1);
    await push("locked");
    expect(lockState()).toBe(DoorLock.LockState.Locked);
    expect(summary()).toEqual([
      [Unlock, Unspecified, null],
      [Lock, Remote, null],
    ]);
  });

  it.each([
    ["locked", DoorLock.LockState.Locked],
    ["open", DoorLock.LockState.Unlatched],
    ["unavailable", DoorLock.LockState.NotFullyLocked],
  ])("keeps %s while HA reports locking, not unlocking", async (state, expected) => {
    const { push, summary, lockState } = await mount(state, noPin, 1);
    await push("locking");
    expect(lockState()).toBe(expected);
    expect(summary()).toEqual([]);
    await push("unlocking");
    expect(lockState()).toBe(DoorLock.LockState.Unlocked);
  });

  it("reports opening as Unlatch without waiting for open", async () => {
    const { push, summary, lockState } = await mount("locked", noPin, 1);
    await push("opening");
    expect(lockState()).toBe(DoorLock.LockState.Unlatched);
    await push("unlocked");
    expect(summary()).toEqual([[Unlatch, Unspecified, null]]);
  });

  it("reports HA transitions on a PIN lock with null credentials", async () => {
    const { events, push, summary } = await mount("unlocked");
    await push("locked");
    await push("unlocked");
    expect(summary()).toEqual([
      [Lock, Unspecified, null],
      [Unlock, Unspecified, null],
    ]);
    expect(events[0]).toMatchObject({ userIndex: null, credentials: null });
  });

  it("reports an unlatch command on an unbolt lock as Unlatch", async () => {
    const { push, command, summary } = await mount("locked", noPin, 1);
    await command("unlockDoor");
    expect(calls).toEqual(["lock.open"]);
    await push("open");
    expect(summary()).toEqual([[Unlatch, Remote, null]]);
    // the latch falls back, no second event
    await push("unlocked");
    expect(summary()).toEqual([[Unlatch, Remote, null]]);
    await push("locked");
    await push("open");
    expect(summary()).toEqual([
      [Unlatch, Remote, null],
      [Lock, Unspecified, null],
      [Unlatch, Unspecified, null],
    ]);
  });

  it("matches an unlatch command HA answers with unlocked", async () => {
    const { push, command, summary } = await mount("locked", noPin, 1);
    await command("unlockDoor");
    expect(calls).toEqual(["lock.open"]);
    await push("unlocked");
    expect(summary()).toEqual([[Unlock, Remote, null]]);
  });

  describe.each(
    variants,
  )("stored for controllers (%s)", (_, mapping, features) => {
    const types = async (stored: Awaited<ReturnType<typeof mount>>["stored"]) =>
      ((await stored("lockOperation")) as DoorLock.LockOperationEvent[]).map(
        (e) => e.lockOperationType,
      );

    it("keeps a plain change", async () => {
      const { push, stored } = await mount("locked", mapping, features);
      expect(await stored("lockOperation")).toEqual([]);
      await push("unlocked");
      await push("locked");
      expect(await types(stored)).toEqual([Unlock, Lock]);
    });

    it.each([
      "unavailable",
      "unknown",
    ])("keeps a change that happened while the lock was %s", async (gap) => {
      const { push, stored } = await mount("locked", mapping, features);
      for (const state of [gap, gap, "unlocked", "unlocked"]) {
        await push(state);
      }
      expect(await types(stored)).toEqual([Unlock]);
      for (const state of [gap, "locked", gap, "locked"]) {
        await push(state);
      }
      expect(await types(stored)).toEqual([Unlock, Lock]);
    });
  });

  it("stays silent when the lock starts unavailable or only its latch fell back", async () => {
    const { push, summary } = await mount("unavailable", noPin, 1);
    await push("unlocked");
    await push("unavailable");
    await push("unlocked");
    expect(summary()).toEqual([]);
    await push("open");
    await push("unavailable");
    await push("unlocked");
    expect(summary()).toEqual([[Unlatch, Unspecified, null]]);
  });

  it("names the controller across a gap only within 30 s", async () => {
    const { push, command, summary } = await mount("locked", noPin);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    for (const seconds of [5, 31]) {
      await command("unlockDoor");
      await push("unavailable");
      vi.setSystemTime(Date.now() + seconds * 1000);
      await push("unlocked");
      await push("locked");
    }
    expect(summary()).toEqual([
      [Unlock, Remote, null],
      [Lock, Unspecified, null],
      [Unlock, Unspecified, null],
      [Lock, Unspecified, null],
    ]);
  });

  it("keeps the source of two commands sent before HA answers", async () => {
    const { push, command, summary } = await mount("locked", noPin);
    await command("unlockDoor");
    await command("lockDoor");
    for (const state of ["unlocking", "unlocked", "locking", "locked"]) {
      await push(state);
    }
    expect(summary()).toEqual([
      [Unlock, Remote, null],
      [Lock, Remote, null],
    ]);
    await push("unlocked");
    expect(summary().slice(2)).toEqual([[Unlock, Unspecified, null]]);
  });

  it("names the controller for the latch after the unlock, and for the lock after that", async () => {
    const { push, command, summary, stored } = await mount("locked", noPin, 1);
    await command("unlockDoor");
    await push("unlocking");
    // too late to be an error, the unlock was reported
    failed.emit("lock.front_door", "lock.open", "lock.front_door");
    expect(await stored("lockOperationError")).toEqual([]);
    await push("locked");

    await command("unlockDoor");
    await push("unlocking");
    await command("lockDoor");
    for (const state of ["open", "unlocked", "locking", "locked", "open"]) {
      await push(state);
    }
    expect(summary().slice(2)).toEqual([
      [Unlock, Remote, null],
      [Unlatch, Remote, null],
      [Lock, Remote, null],
      [Unlatch, Unspecified, null],
    ]);
  });

  it("does not credit a latch opened by hand to an unbolt command", async () => {
    const { push, command, summary } = await mount("locked", noPin, 1);
    await command("unboltDoor");
    await push("unlocked");
    await push("open");
    expect(summary()).toEqual([
      [Unlock, Remote, null],
      [Unlatch, Unspecified, null],
    ]);
  });

  it("raises one LockJammed alarm per jam", async () => {
    const { push, stored } = await mount("unlocked", noPin);
    const alarm = { alarmCode: DoorLock.AlarmCode.LockJammed };
    for (const state of ["locking", "jammed", "jammed", "unavailable"]) {
      await push(state);
    }
    await push("jammed");
    expect(await stored("doorLockAlarm")).toEqual([alarm]);
    await push("unlocked");
    await push("jammed");
    expect(await stored("doorLockAlarm")).toEqual([alarm, alarm]);
  });

  it.each([
    [["jammed", "jammed"]],
    [["unavailable", "jammed"]],
  ])("raises no alarm for a lock that starts as %j", async ([first, then]) => {
    const { push, stored } = await mount(first, noPin);
    await push(then);
    expect(await stored("doorLockAlarm")).toEqual([]);
  });

  it("reports a HA call that failed as LockOperationError", async () => {
    const { command, stored } = await mount("locked");
    const fail = (action: string) =>
      failed.emit("lock.front_door", action, "lock.front_door");
    await command("unlockDoor", { pinCode: null });
    // the identify button of the same lock
    fail("button.press");
    // another bridge's call for this lock
    fail("lock.lock");
    expect(await stored("lockOperationError")).toEqual([]);
    fail("lock.unlock");
    fail("lock.unlock");
    expect(await stored("lockOperationError")).toEqual([
      {
        lockOperationType: Unlock,
        operationSource: Remote,
        operationError: DoorLock.OperationError.Unspecified,
        userIndex: null,
        fabricIndex: null,
        sourceNode: null,
        credentials: null,
      },
    ]);
  });

  it("reports a command HA cannot take as LockOperationError", async () => {
    const { push, command, stored, summary } = await mount("unlocked", noPin);
    blocked = true;
    await expect(command("lockDoor")).rejects.toThrow("not reachable");
    expect(await stored("lockOperationError")).toEqual([
      {
        lockOperationType: Lock,
        operationSource: Remote,
        operationError: DoorLock.OperationError.Unspecified,
        userIndex: null,
        fabricIndex: null,
        sourceNode: null,
      },
    ]);
    await push("locked");
    expect(summary()).toEqual([[Lock, Unspecified, null]]);
  });

  it("logs each event with its lock, type and source", async () => {
    const info = vi.spyOn(Logger.prototype, "info");
    const { push } = await mount("locked", noPin);
    await push("unlocked");
    expect(info.mock.calls.flat()).toContain(
      "LockOperation event for lock.front_door: Unlock, source Unspecified",
    );
    info.mockRestore();
  });
});
