import { afterEach, describe, expect, it, vi } from "vitest";
import type { HomeAssistantClient } from "../home-assistant/home-assistant-client.js";
import type { HomeAssistantRegistry } from "../home-assistant/home-assistant-registry.js";
import type { BridgeDataProvider } from "./bridge-data-provider.js";
import { BridgeRegistry } from "./bridge-registry.js";

// get_maps runs inside the bridge refresh, a hung call must not park it.

describe("BridgeRegistry.resolveRoborockRooms", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("gives up on a hung get_maps call after the configured timeout", async () => {
    vi.useFakeTimers();
    const client = {
      connection: { sendMessagePromise: () => new Promise(() => {}) },
      messageTimeoutMs: 5_000,
    } as unknown as HomeAssistantClient;
    const registry = new BridgeRegistry(
      {
        areas: new Map(),
        devices: {},
        entities: {},
        labels: [],
        states: {},
      } as unknown as HomeAssistantRegistry,
      {
        featureFlags: {},
        filter: { include: [], exclude: [], includeMode: "any" },
      } as unknown as BridgeDataProvider,
      client,
    );

    const rooms = registry.resolveRoborockRooms("vacuum.roborock");
    await vi.advanceTimersByTimeAsync(5_000);

    await expect(rooms).resolves.toEqual([]);
  });
});
