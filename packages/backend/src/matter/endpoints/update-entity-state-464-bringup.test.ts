import type { HomeAssistantEntityState } from "@home-assistant-matter-hub/common";
import { Logger } from "@matter/general";
import type { Endpoint } from "@matter/main";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  updateEntityState,
  warnOnFailedUpdate,
} from "./update-entity-state.js";

// #464: two covers moved in the same millisecond, the second setStateOf could
// not take the endpoint lock synchronously and matter.js dropped the position
// attributes with a warning. Writes are serialized per endpoint now.

function state(value: string): HomeAssistantEntityState {
  return {
    entity_id: "cover.test",
    state: value,
    attributes: {},
    context: { id: "ctx" },
    last_changed: "2026-01-01T00:00:00",
    last_updated: "2026-01-01T00:00:00",
  };
}

function fakeEndpoint(
  setState: (state: HomeAssistantEntityState) => Promise<void>,
): Endpoint {
  return {
    construction: { ready: Promise.resolve() },
    stateOf: () => ({ entity: { entity_id: "cover.test" } }),
    setStateOf: (_behavior: unknown, patch: { entity: { state: unknown } }) =>
      setState(patch.entity.state as HomeAssistantEntityState),
    // biome-ignore lint/suspicious/noExplicitAny: endpoint stub
  } as any;
}

describe("#464 serialized endpoint state writes", () => {
  it("never runs two writes on one endpoint at the same time", async () => {
    let running = 0;
    let overlapped = false;
    const seen: string[] = [];
    const endpoint = fakeEndpoint(async (s) => {
      running++;
      if (running > 1) overlapped = true;
      await new Promise((resolve) => setTimeout(resolve, 10));
      seen.push(s.state);
      running--;
    });

    const first = updateEntityState(endpoint, state("opening"));
    const second = updateEntityState(endpoint, state("open"));
    await Promise.all([first, second]);

    expect(overlapped).toBe(false);
    expect(seen).toEqual(["opening", "open"]);
  });

  it("keeps the order after a failed write", async () => {
    const seen: string[] = [];
    const endpoint = fakeEndpoint(async (s) => {
      if (s.state === "boom") throw new Error("write failed");
      seen.push(s.state);
    });

    const failing = updateEntityState(endpoint, state("boom"));
    const next = updateEntityState(endpoint, state("open"));
    await expect(failing).rejects.toThrow("write failed");
    await next;

    expect(seen).toEqual(["open"]);
  });

  it("drops a write against a detached endpoint", async () => {
    const endpoint = fakeEndpoint(async () => {
      throw new Error(
        'Behavior "homeAssistantEntity" is not present on this endpoint',
      );
    });

    await expect(
      updateEntityState(endpoint, state("open")),
    ).resolves.toBeUndefined();
  });
});

describe("pushing the last state again", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("differs from a state written in the same millisecond (#595)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    let current = {
      ...state("docked"),
      last_updated: new Date().toISOString(),
    };
    const seen = [current.last_updated];
    const endpoint = {
      construction: { ready: Promise.resolve() },
      stateOf: () => ({ entity: { state: current } }),
      setStateOf: async (
        _: unknown,
        patch: { entity: { state: typeof current } },
      ) => {
        current = patch.entity.state;
        seen.push(current.last_updated);
      },
      // biome-ignore lint/suspicious/noExplicitAny: endpoint stub
    } as any;

    await updateEntityState(endpoint);
    await updateEntityState(endpoint);

    // setStateOf drops a value equal to the one before
    expect(seen[1]).not.toBe(seen[0]);
    expect(seen[2]).not.toBe(seen[1]);
  });
});

describe("an entity Home Assistant removed", () => {
  it("goes unavailable and keeps its last attributes", async () => {
    const last = { ...state("open"), attributes: { friendly_name: "Blind" } };
    const seen: HomeAssistantEntityState[] = [];
    const endpoint = {
      construction: { ready: Promise.resolve() },
      stateOf: () => ({ entity: { state: last } }),
      setStateOf: async (
        _: unknown,
        patch: { entity: { state: HomeAssistantEntityState } },
      ) => {
        seen.push(patch.entity.state);
      },
      // biome-ignore lint/suspicious/noExplicitAny: endpoint stub
    } as any;

    await updateEntityState(endpoint, {} as HomeAssistantEntityState);

    expect(seen).toEqual([
      {
        ...last,
        state: "unavailable",
        last_updated: expect.not.stringMatching(last.last_updated),
      },
    ]);
  });
});

describe("warnOnFailedUpdate", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("warns once with the entity id and rejects with the same error", async () => {
    const warn = vi.spyOn(Logger.prototype, "warn");
    const error = new Error("write failed");

    const result = warnOnFailedUpdate("fan.test", Promise.reject(error));
    await expect(result).rejects.toBe(error);

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      "State update failed for fan.test:",
      error,
    );
  });

  it("logs nothing when the update resolves", async () => {
    const warn = vi.spyOn(Logger.prototype, "warn");

    await expect(
      warnOnFailedUpdate("fan.test", Promise.resolve()),
    ).resolves.toBeUndefined();

    expect(warn).not.toHaveBeenCalled();
  });
});
