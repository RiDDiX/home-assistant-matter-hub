import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type {
  EntityMappingConfig,
  HomeAssistantEntityInformation,
} from "@home-assistant-matter-hub/common";
import { Environment, Observable, VariableService } from "@matter/general";
import { Endpoint, VendorId } from "@matter/main";
import { DoorLock } from "@matter/main/clusters";
import { ServerNode } from "@matter/main/node";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hamh-lock-op-"));
  calls = [];
  servers = [];
  failed = Observable<[string, string, string | undefined]>();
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
  const events: DoorLock.LockOperationEvent[] = [];
  // Subscribed before the endpoint starts, so a startup event would show up.
  // biome-ignore lint/suspicious/noExplicitAny: door lock events
  (endpoint.events as any).doorLock.lockOperation.on(
    (event: DoorLock.LockOperationEvent) => events.push(event),
  );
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
  return { events, push, command, summary };
}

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
    await push("locked");
    expect(summary()).toEqual([
      [Unlock, Remote, null],
      [Lock, Auto, null],
    ]);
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
});
