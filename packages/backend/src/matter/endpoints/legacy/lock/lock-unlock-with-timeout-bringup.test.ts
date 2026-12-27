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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BridgeDataProvider } from "../../../../services/bridges/bridge-data-provider.js";
import {
  type HomeAssistantAction,
  HomeAssistantActions,
} from "../../../../services/home-assistant/home-assistant-actions.js";
import { HomeAssistantEntityBehavior } from "../../../behaviors/home-assistant-entity-behavior.js";
import { AggregatorEndpoint } from "../../aggregator-endpoint.js";
import { LockDevice } from "./index.js";

// UnlockWithTimeout used to be left to matter.js, which flipped lockState to
// Unlocked without calling HA. It now unlocks like UnlockDoor and relocks
// through HA once the timeout is up.

let dir: string;
let calls: string[];
const servers: ServerNode[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hamh-lock-uwt-"));
  calls = [];
});

afterEach(async () => {
  vi.useRealTimers();
  for (const server of servers.splice(0)) {
    await server.close().catch(() => {});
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
  supportedFeatures: number,
  haState = "locked",
): HomeAssistantEntityInformation {
  const state = {
    entity_id: "lock.front_door",
    state: haState,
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

const noPin: EntityMappingConfig = {
  entityId: "lock.front_door",
  lockWithoutPin: true,
};

async function mount(mapping?: EntityMappingConfig, supportedFeatures = 0) {
  const server = await ServerNode.create({
    // biome-ignore lint/suspicious/noExplicitAny: env valid at runtime
    environment: makeEnv() as any,
    id: "lock-uwt-node",
    network: { port: 0 },
    commissioning: { passcode: 20202021, discriminator: 3840 },
    basicInformation: { vendorId: VendorId(0xfff1), productId: 0x8000 },
  });
  servers.push(server);
  const aggregator = new AggregatorEndpoint("aggregator");
  await server.add(aggregator);
  const endpoint = new Endpoint(
    LockDevice({
      entity: lockEntity(supportedFeatures),
      mapping,
    } as never),
    { id: "lock" },
  );
  await aggregator.add(endpoint);
  const command = (name: string, request: object = {}) =>
    endpoint.act(async (agent) => {
      // biome-ignore lint/suspicious/noExplicitAny: invoke the door lock command
      await (agent as any).doorLock[name](request);
    });
  // biome-ignore lint/suspicious/noExplicitAny: inspect cluster state
  const lockState = () => (endpoint.state as any).doorLock.lockState;
  const push = (state: string) =>
    endpoint.setStateOf(HomeAssistantEntityBehavior, {
      entity: lockEntity(supportedFeatures, state),
    });
  return { server, command, lockState, push };
}

const withContact: EntityMappingConfig = {
  ...noPin,
  doorPositionEntity: "binary_sensor.front_door",
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("UnlockWithTimeout", () => {
  it("unlocks through HA and relocks after the timeout", async () => {
    for (const [mapping, features, unlock] of [
      [undefined, 0, "lock.unlock"],
      [undefined, 1, "lock.open"],
      [noPin, 0, "lock.unlock"],
      [noPin, 1, "lock.open"],
    ] as const) {
      calls = [];
      const { server, command, lockState } = await mount(mapping, features);
      await command("unlockWithTimeout", { timeout: 1 });
      expect(calls).toEqual([unlock]);
      // Only HA moves the state, it has not reported anything yet.
      expect(lockState()).toBe(DoorLock.LockState.Locked);
      await expect
        .poll(() => calls, { timeout: 3000 })
        .toEqual([unlock, "lock.lock"]);
      await server.close();
    }
  }, 30_000);

  it("drops the relock on a later command and on close", async () => {
    const first = await mount();
    await first.command("unlockWithTimeout", { timeout: 1 });
    await first.command("unlockDoor");
    await sleep(1500);
    expect(calls).toEqual(["lock.unlock", "lock.unlock"]);
    await first.server.close();

    calls = [];
    const second = await mount();
    await second.command("unlockWithTimeout", { timeout: 1 });
    await second.server.close();
    await sleep(1500);
    expect(calls).toEqual(["lock.unlock"]);
  }, 30_000);

  // Every step is [seconds since the last one, HA state].
  async function relocksAfter(
    steps: [number, string][],
    mapping?: EntityMappingConfig,
    supportedFeatures = 0,
  ) {
    const timeout = 600;
    const { command, push } = await mount(mapping, supportedFeatures);
    vi.useFakeTimers();
    await command("unlockWithTimeout", { timeout });
    let left = timeout;
    for (const [seconds, state] of steps) {
      await vi.advanceTimersByTimeAsync(seconds * 1000);
      left -= seconds;
      await push(state);
    }
    await vi.advanceTimersByTimeAsync((left - 1) * 1000);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2000);
    return calls.slice(1);
  }

  it.each([
    ["PIN", undefined, 0, "unlocked"],
    ["PIN and unbolting", undefined, 1, "open"],
    ["no PIN", noPin, 0, "unlocked"],
    ["no PIN and unbolting", noPin, 1, "open"],
    ["door contact", withContact, 0, "unlocked"],
  ] as const)("drops the relock once the lock was locked again (%s)", async (_, mapping, features, unlocked) => {
    const calls = await relocksAfter(
      [
        [1, unlocked],
        [40, "locking"],
        [1, "locked"],
        [120, "unlocked"],
      ],
      mapping,
      features,
    );
    expect(calls).toEqual([]);
  });

  it.each<[string, [number, string][], string[]?]>([
    [
      "still relocks after a late locked report right after the unlock",
      [
        [1, "unlocked"],
        [28, "locked"],
        [1, "unlocked"],
      ],
    ],
    [
      "still relocks after unavailable then locked right after the unlock",
      [
        [1, "unlocked"],
        [27, "unavailable"],
        [1, "locked"],
        [1, "unlocked"],
      ],
    ],
    [
      "drops the relock after unavailable then locked",
      [
        [1, "unlocked"],
        [40, "unavailable"],
        [1, "locked"],
        [1, "unlocked"],
      ],
      [],
    ],
    [
      "drops the relock after a jam then locked",
      [
        [1, "unlocked"],
        [40, "jammed"],
        [1, "locked"],
        [1, "unlocked"],
      ],
      [],
    ],
    [
      "still relocks after a jam while locking",
      [
        [1, "unlocked"],
        [40, "locking"],
        [1, "jammed"],
        [1, "unlocked"],
      ],
    ],
  ])("%s", async (_, steps, expected = ["lock.lock"]) => {
    for (const mapping of [noPin, withContact]) {
      calls = [];
      expect(await relocksAfter(steps, mapping)).toEqual(expected);
      vi.useRealTimers();
      await servers.pop()?.close();
    }
  });
});
