import {
  type BridgeData,
  type HomeAssistantEntityState,
  HomeAssistantMatcherType,
} from "@home-assistant-matter-hub/common";
import { Logger } from "@matter/general";
import { Connection, ERR_CONNECTION_LOST } from "home-assistant-js-websocket";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BridgeDataProvider } from "../bridges/bridge-data-provider.js";
import { BridgeRegistry } from "../bridges/bridge-registry.js";
import type { HomeAssistantClient } from "./home-assistant-client.js";
import {
  type HomeAssistantEntities,
  HomeAssistantRegistry,
} from "./home-assistant-registry.js";

type Listener = () => void;

function makeConnection(opts?: { initiallyConnected?: boolean }) {
  const listeners: Listener[] = [];
  let connected = opts?.initiallyConnected ?? true;
  const conn = {
    get connected() {
      return connected;
    },
    addEventListener: vi.fn((_: string, cb: Listener) => {
      listeners.push(cb);
    }),
    removeEventListener: vi.fn((_: string, cb: Listener) => {
      const idx = listeners.indexOf(cb);
      if (idx >= 0) listeners.splice(idx, 1);
    }),
    sendMessagePromise: vi.fn(),
  };
  return {
    connection: conn as unknown as Connection,
    fireReady: () => {
      connected = true;
      for (const cb of listeners.slice()) cb();
    },
    setConnected: (v: boolean) => {
      connected = v;
    },
  };
}

const lostError = () => ({
  type: "result",
  success: false,
  error: { code: 3, message: "Connection lost" },
});

const defaultOptions = {
  url: "http://x",
  accessToken: "t",
  refreshInterval: 60,
  messageTimeoutMs: 60_000,
};

describe("HomeAssistantRegistry", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe("group sensor startup", () => {
    function makeGroupRegistry(
      state: string | undefined,
      attributes: Record<string, string> = {},
      entityOverrides: Record<string, string> = {},
    ) {
      const fake = makeConnection();
      const entity = {
        entity_id: "sensor.bathroom_temperature",
        platform: "group",
        ...entityOverrides,
      };
      const snapshot = {
        states:
          state === undefined
            ? []
            : [{ entity_id: entity.entity_id, state, attributes }],
      };
      fake.connection.sendMessagePromise = vi.fn((message: { type: string }) =>
        Promise.resolve(
          message.type === "config/entity_registry/list"
            ? [entity]
            : message.type === "get_states"
              ? snapshot.states
              : [],
        ),
      ) as unknown as Connection["sendMessagePromise"];
      const registry = new HomeAssistantRegistry(
        { connection: fake.connection, haRunning: true } as HomeAssistantClient,
        defaultOptions,
      );
      return { registry, snapshot, connection: fake.connection };
    }

    it.each([
      undefined,
      "unknown",
      "unavailable",
    ])("waits for a %s group sensor before allowing bridges to initialize", async (state) => {
      const { registry, snapshot } = makeGroupRegistry(state);
      const initialized = vi.fn();
      void registry.construction.then(initialized);
      await vi.advanceTimersByTimeAsync(1);
      expect(initialized).not.toHaveBeenCalled();

      snapshot.states = [
        {
          entity_id: "sensor.bathroom_temperature",
          state: "23.7",
          attributes: {
            device_class: "temperature",
            unit_of_measurement: "°C",
          },
        },
      ];
      await vi.advanceTimersByTimeAsync(2998);
      expect(initialized).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await registry.construction;
      expect(initialized).toHaveBeenCalledOnce();
      expect(
        registry.states["sensor.bathroom_temperature"].attributes,
      ).toMatchObject({ device_class: "temperature" });
    });

    it.each<[string, Record<string, string>, Record<string, string>]>([
      ["unavailable", { device_class: "temperature" }, {}],
      ["42", {}, {}],
      ["unavailable", {}, { disabled_by: "user" }],
      ["unavailable", {}, { platform: "mqtt" }],
      ["unavailable", {}, { entity_id: "light.group" }],
    ])("does not delay a usable or unrelated entity (%j)", async (state, attributes, overrides) => {
      const { registry } = makeGroupRegistry(state, attributes, overrides);
      const initialized = vi.fn();
      void registry.construction.then(initialized);
      await vi.advanceTimersByTimeAsync(1);
      expect(initialized).toHaveBeenCalledOnce();
    });

    it("bounds the wait for a group whose members stay offline", async () => {
      const { registry, connection } = makeGroupRegistry("unavailable");
      const initialized = vi.fn();
      void registry.construction.then(initialized);
      await vi.advanceTimersByTimeAsync(59_999);
      expect(initialized).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(initialized).toHaveBeenCalledOnce();
      expect(
        vi
          .mocked(connection.sendMessagePromise)
          .mock.calls.filter(([message]) => message.type === "get_states"),
      ).toHaveLength(21);
    });
  });

  it("initialize survives a registry fetch that never recovers", async () => {
    const fake = makeConnection();
    fake.connection.sendMessagePromise = vi.fn().mockRejectedValue(lostError());
    const client = { connection: fake.connection } as HomeAssistantClient;
    const registry = new HomeAssistantRegistry(client, defaultOptions);

    const initPromise = registry.construction;
    await vi.runAllTimersAsync();
    await expect(initPromise).resolves.toBeUndefined();
    expect(Object.keys(registry.entities)).toHaveLength(0);
    expect(Object.keys(registry.devices)).toHaveLength(0);
  });

  describe("trusted snapshot startup (#543)", () => {
    function makeStartingRegistry(haRunning: boolean) {
      const fake = makeConnection();
      fake.connection.sendMessagePromise = vi.fn((message: { type: string }) =>
        Promise.resolve(
          message.type === "config/entity_registry/list"
            ? [{ entity_id: "light.a" }]
            : [],
        ),
      ) as unknown as Connection["sendMessagePromise"];
      const client = {
        connection: fake.connection,
        haRunning,
      } as unknown as HomeAssistantClient & { haRunning: boolean };
      const registry = new HomeAssistantRegistry(client, defaultOptions);
      const initialized = vi.fn();
      void registry.construction.then(initialized);
      return { registry, client, initialized };
    }

    it("waits for a trusted snapshot when the first fetch was untrusted", async () => {
      const { registry, client, initialized } = makeStartingRegistry(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(initialized).not.toHaveBeenCalled();
      expect(Object.keys(registry.entities)).toHaveLength(0);

      client.haRunning = true;
      await vi.advanceTimersByTimeAsync(3000);
      await registry.construction;
      expect(initialized).toHaveBeenCalledOnce();
      expect(registry.snapshotGeneration).toBe(1);
      expect(Object.keys(registry.entities)).toEqual(["light.a"]);
    });

    it("gives up on a snapshot that never becomes trusted after the startup wait", async () => {
      const warn = vi
        .spyOn(Logger.prototype, "warn")
        .mockImplementation(() => {});
      const { registry, initialized } = makeStartingRegistry(false);
      await vi.advanceTimersByTimeAsync(59_999);
      expect(initialized).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await registry.construction;
      expect(initialized).toHaveBeenCalledOnce();
      expect(registry.snapshotGeneration).toBe(0);
      expect(
        warn.mock.calls.filter((c) =>
          String(c[0]).includes("still starting after the startup wait"),
        ),
      ).toHaveLength(1);
      warn.mockRestore();
    });

    it("keeps waiting after a startup reload that threw", async () => {
      const warn = vi
        .spyOn(Logger.prototype, "warn")
        .mockImplementation(() => {});
      const { registry, client, initialized } = makeStartingRegistry(false);
      await vi.advanceTimersByTimeAsync(1);
      const reload = vi
        .spyOn(registry, "reload")
        .mockRejectedValueOnce(new Error("boom"));
      await vi.advanceTimersByTimeAsync(2999);
      expect(reload).toHaveBeenCalledOnce();
      expect(initialized).not.toHaveBeenCalled();

      client.haRunning = true;
      await vi.advanceTimersByTimeAsync(3000);
      await registry.construction;
      expect(initialized).toHaveBeenCalledOnce();
      expect(registry.snapshotGeneration).toBe(1);
      expect(Object.keys(registry.entities)).toEqual(["light.a"]);
      expect(warn).not.toHaveBeenCalled();
      warn.mockRestore();
    });

    it("does not wait after a trusted first fetch", async () => {
      const { registry, initialized } = makeStartingRegistry(true);
      await vi.advanceTimersByTimeAsync(1);
      expect(initialized).toHaveBeenCalledOnce();
      expect(registry.snapshotGeneration).toBe(1);
    });
  });

  it("recovers within a single attempt when a mid-flight drop is followed by success", async () => {
    const fake = makeConnection();
    let phase = 0;
    fake.connection.sendMessagePromise = vi.fn(() => {
      if (phase === 0) {
        phase = 1;
        return Promise.reject(lostError());
      }
      return Promise.resolve([]);
    }) as unknown as Connection["sendMessagePromise"];
    const client = { connection: fake.connection } as HomeAssistantClient;
    const registry = new HomeAssistantRegistry(client, defaultOptions);

    const initPromise = registry.construction;
    await vi.advanceTimersByTimeAsync(50);
    fake.setConnected(false);
    fake.fireReady();
    await vi.runAllTimersAsync();
    await expect(initPromise).resolves.toBeUndefined();
  });

  it("waits for the reconnect when it had to send while offline", async () => {
    const fake = makeConnection({ initiallyConnected: false });
    fake.connection.sendMessagePromise = vi.fn(() =>
      fake.connection.connected
        ? Promise.resolve([])
        : Promise.reject(ERR_CONNECTION_LOST),
    ) as unknown as Connection["sendMessagePromise"];
    const client = { connection: fake.connection } as HomeAssistantClient;
    const registry = new HomeAssistantRegistry(client, defaultOptions);

    // the first wait runs out, the queries go out offline
    await vi.advanceTimersByTimeAsync(31_000);
    expect(fake.connection.sendMessagePromise).toHaveBeenCalled();
    vi.mocked(fake.connection.sendMessagePromise).mockClear();

    fake.fireReady();
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.connection.sendMessagePromise).toHaveBeenCalled();
    await vi.runAllTimersAsync();
    await registry.construction;
  });

  it("does not make the library skip the next ready listener", async () => {
    const socket = Object.assign(new EventTarget(), {
      OPEN: 1,
      readyState: 3,
      haVersion: "2026.12.0",
    });
    const connection = new Connection(socket as never, {
      setupRetry: 0,
      createSocket: async () => socket as never,
    });
    connection.sendMessagePromise = async () => [] as never;
    const registry = new HomeAssistantRegistry(
      { connection } as HomeAssistantClient,
      defaultOptions,
    );
    await vi.advanceTimersByTimeAsync(0);
    const onReady = vi.fn();
    connection.addEventListener("ready", onReady);

    socket.readyState = 1;
    connection.fireEvent("ready");
    expect(onReady).toHaveBeenCalledTimes(1);
    await vi.runAllTimersAsync();
    await registry.construction;
    expect(connection.eventListeners.get("ready")).toEqual([onReady]);
  });

  it("propagates non-connection errors to withRetry", async () => {
    const fake = makeConnection();
    fake.connection.sendMessagePromise = vi
      .fn()
      .mockRejectedValue(new Error("bad request"));
    const client = { connection: fake.connection } as HomeAssistantClient;
    const registry = new HomeAssistantRegistry(client, defaultOptions);

    const initPromise = registry.construction;
    await vi.runAllTimersAsync();
    await expect(initPromise).resolves.toBeUndefined();
    expect(fake.connection.sendMessagePromise).toHaveBeenCalled();
  });

  it("holds the trusted fingerprint and generation through a starting-HA window (#438)", async () => {
    const fake = makeConnection();
    let entityList: unknown[] = [];
    fake.connection.sendMessagePromise = vi.fn((message: { type: string }) =>
      Promise.resolve(
        message.type === "config/entity_registry/list" ? entityList : [],
      ),
    ) as unknown as Connection["sendMessagePromise"];
    const client = {
      connection: fake.connection,
      haRunning: true,
    } as unknown as HomeAssistantClient & { haRunning: boolean };
    const registry = new HomeAssistantRegistry(client, defaultOptions);
    const initPromise = registry.construction;
    await vi.runAllTimersAsync();
    await initPromise;
    const g0 = registry.snapshotGeneration;
    expect(g0).toBeGreaterThan(0);

    // HA restarts, a partial snapshot arrives while it is still STARTING.
    // Neither the generation nor the fingerprint may move.
    client.haRunning = false;
    entityList = [{ entity_id: "light.a" }];
    await registry.reload();
    expect(registry.snapshotGeneration).toBe(g0);

    // The first RUNNING reload with the very same data must still read as
    // changed, so the managers reconcile what the partial snapshots skipped.
    client.haRunning = true;
    await expect(registry.reload()).resolves.toBe(true);
    expect(registry.snapshotGeneration).toBe(g0 + 1);
  });

  it("keeps the last labels when the label query fails (#500)", async () => {
    const fake = makeConnection();
    let labelsFail = false;
    let devices: unknown[] = [];
    fake.connection.sendMessagePromise = vi.fn((message: { type: string }) => {
      if (message.type === "config/device_registry/list") {
        return Promise.resolve(devices);
      }
      if (message.type !== "config/label_registry/list") {
        return Promise.resolve([]);
      }
      return labelsFail
        ? Promise.reject(new Error("timed out"))
        : Promise.resolve([{ label_id: "voice_2", name: "Voice" }]);
    }) as unknown as Connection["sendMessagePromise"];
    const client = {
      connection: fake.connection,
      haRunning: true,
    } as unknown as HomeAssistantClient & { haRunning: boolean };
    const registry = new HomeAssistantRegistry(client, defaultOptions);
    const initPromise = registry.construction;
    await vi.runAllTimersAsync();
    await initPromise;
    expect(registry.labels).toHaveLength(1);

    labelsFail = true;
    await expect(registry.reload()).resolves.toBe(false);
    expect(registry.labels).toEqual([{ label_id: "voice_2", name: "Voice" }]);

    // a rebuild for another reason must not empty them either
    devices = [{ id: "d1", name: "Oven" }];
    await expect(registry.reload()).resolves.toBe(true);
    expect(registry.labels).toEqual([{ label_id: "voice_2", name: "Voice" }]);
  });

  it.each([
    ["config/label_registry/list", { label_id: "voice_2", name: "Voice" }],
    ["config/area_registry/list", { area_id: "kitchen", name: "Kitchen" }],
  ])("retries a first load whose %s query fails", async (type, item) => {
    const fake = makeConnection();
    let failures = 2;
    fake.connection.sendMessagePromise = vi.fn((message: { type: string }) => {
      if (message.type !== type) return Promise.resolve([]);
      if (failures-- > 0) return Promise.reject(new Error("timed out"));
      return Promise.resolve([item]);
    }) as unknown as Connection["sendMessagePromise"];
    const client = {
      connection: fake.connection,
      haRunning: true,
    } as unknown as HomeAssistantClient & { haRunning: boolean };
    const registry = new HomeAssistantRegistry(client, defaultOptions);
    const initPromise = registry.construction;
    await vi.runAllTimersAsync();
    await initPromise;

    // one commit only, and it carries the list
    expect(registry.snapshotGeneration).toBe(1);
    expect(registry.labels.length + registry.areas.size).toBe(1);
  });

  // HA answers a failed command with { code, message }; a dropped socket
  // rejects with the result wrapper around code 3
  const listFailures: [string, () => unknown, number, number][] = [
    [
      "unknown_command",
      () => ({ code: "unknown_command", message: "x" }),
      1,
      0,
    ],
    ["unauthorized", () => ({ code: "unauthorized", message: "x" }), 1, 0],
    [
      "unknown_error",
      () => ({ code: "unknown_error", message: "x" }),
      4,
      14_000,
    ],
    ["timeout", () => new Error("timed out"), 4, 14_000],
    // fetchRegistries retries a drop once inside the attempt
    ["connection lost", lostError, 7, 14_000],
  ];
  describe.each([
    ["config/label_registry/list"],
    ["config/area_registry/list"],
  ])("first load with a failing %s", (type) => {
    it.each(listFailures)("%s", async (_, error, calls, elapsed) => {
      const fake = makeConnection();
      let listCalls = 0;
      fake.connection.sendMessagePromise = vi.fn(
        (message: { type: string }) => {
          if (message.type !== type) return Promise.resolve([]);
          listCalls++;
          return Promise.reject(error());
        },
      ) as unknown as Connection["sendMessagePromise"];
      const client = {
        connection: fake.connection,
        haRunning: true,
      } as unknown as HomeAssistantClient & { haRunning: boolean };
      const start = Date.now();
      const registry = new HomeAssistantRegistry(client, defaultOptions);
      let doneAt = 0;
      const initPromise = registry.construction.then(() => {
        doneAt = Date.now();
      });
      await vi.runAllTimersAsync();
      await initPromise;
      expect(listCalls).toBe(calls);
      expect(doneAt - start).toBe(elapsed);
      // loads without it after the last strict attempt, as before
      expect(registry.snapshotGeneration).toBe(1);
      expect(registry.labels.length + registry.areas.size).toBe(0);
    });
  });

  it("picks up a label rename with an unchanged id", async () => {
    const fake = makeConnection();
    let labelName = "Voice";
    fake.connection.sendMessagePromise = vi.fn((message: { type: string }) =>
      Promise.resolve(
        message.type === "config/label_registry/list"
          ? [{ label_id: "voice_2", name: labelName }]
          : [],
      ),
    ) as unknown as Connection["sendMessagePromise"];
    const client = {
      connection: fake.connection,
      haRunning: true,
    } as unknown as HomeAssistantClient & { haRunning: boolean };
    const registry = new HomeAssistantRegistry(client, defaultOptions);
    const initPromise = registry.construction;
    await vi.runAllTimersAsync();
    await initPromise;

    labelName = "Alexa";
    await expect(registry.reload()).resolves.toBe(true);
    expect(registry.labels).toEqual([{ label_id: "voice_2", name: "Alexa" }]);
  });

  // matchers fall back to default_* fields, so they must refresh too
  it("picks up a default_model change on its own", async () => {
    const fake = makeConnection();
    let defaultModel = "Old";
    fake.connection.sendMessagePromise = vi.fn((message: { type: string }) =>
      Promise.resolve(
        message.type === "config/device_registry/list"
          ? [{ id: "d1", name: "Oven", default_model: defaultModel }]
          : [],
      ),
    ) as unknown as Connection["sendMessagePromise"];
    const client = {
      connection: fake.connection,
      haRunning: true,
    } as unknown as HomeAssistantClient & { haRunning: boolean };
    const registry = new HomeAssistantRegistry(client, defaultOptions);
    const initPromise = registry.construction;
    await vi.runAllTimersAsync();
    await initPromise;

    await expect(registry.reload()).resolves.toBe(false);
    defaultModel = "New";
    await expect(registry.reload()).resolves.toBe(true);
    expect(registry.devices.d1?.default_model).toBe("New");
  });

  it("reconciles when a classless sensor first reports a measurement unit", async () => {
    const fake = makeConnection();
    const entity_id = "sensor.template_humidity";
    let value = "unavailable";
    let attributes: Record<string, string> = {};
    fake.connection.sendMessagePromise = vi.fn((message: { type: string }) =>
      Promise.resolve(
        message.type === "get_states"
          ? [{ entity_id, state: value, attributes }]
          : [],
      ),
    ) as unknown as Connection["sendMessagePromise"];
    const registry = new HomeAssistantRegistry(
      { connection: fake.connection, haRunning: true } as HomeAssistantClient,
      defaultOptions,
    );
    await vi.runAllTimersAsync();
    await registry.construction;

    value = "48";
    attributes = { unit_of_measurement: "%" };
    await expect(registry.reload()).resolves.toBe(true);
    value = "54";
    await expect(registry.reload()).resolves.toBe(false);
  });

  // identity-resolver keys endpoints on it
  it("picks up an entity unique_id change on its own", async () => {
    const fake = makeConnection();
    let uniqueId = "old";
    fake.connection.sendMessagePromise = vi.fn((message: { type: string }) =>
      Promise.resolve(
        message.type === "config/entity_registry/list"
          ? [{ entity_id: "light.a", unique_id: uniqueId }]
          : [],
      ),
    ) as unknown as Connection["sendMessagePromise"];
    const client = {
      connection: fake.connection,
      haRunning: true,
    } as unknown as HomeAssistantClient & { haRunning: boolean };
    const registry = new HomeAssistantRegistry(client, defaultOptions);
    const initPromise = registry.construction;
    await vi.runAllTimersAsync();
    await initPromise;

    await expect(registry.reload()).resolves.toBe(false);
    uniqueId = "new";
    await expect(registry.reload()).resolves.toBe(true);
    expect(registry.entities["light.a"]?.unique_id).toBe("new");
  });

  it("rebuilds on the retry after a rebuild that threw", async () => {
    const fake = makeConnection();
    let entities: object[] = [];
    fake.connection.sendMessagePromise = vi.fn((message: { type: string }) => {
      if (message.type !== "config/entity_registry/list") {
        return Promise.resolve([]);
      }
      const served = entities;
      entities = served.map((e) => ({ ...e }));
      return Promise.resolve(served);
    }) as unknown as Connection["sendMessagePromise"];
    const client = {
      connection: fake.connection,
      haRunning: true,
    } as unknown as HomeAssistantClient & { haRunning: boolean };
    const registry = new HomeAssistantRegistry(client, defaultOptions);
    const initPromise = registry.construction;
    await vi.runAllTimersAsync();
    await initPromise;

    // the rebuild writes device_id onto a frozen entity and throws once
    entities = [Object.freeze({ entity_id: "light.a" })];
    const reload = registry.reload();
    await vi.runAllTimersAsync();
    await expect(reload).resolves.toBe(true);
    expect(registry.entities["light.a"]).toBeDefined();
  });

  it("keeps the last areas when the area query fails", async () => {
    const fake = makeConnection();
    let areasFail = false;
    let devices: unknown[] = [];
    fake.connection.sendMessagePromise = vi.fn((message: { type: string }) => {
      if (message.type === "config/device_registry/list") {
        return Promise.resolve(devices);
      }
      if (message.type !== "config/area_registry/list") {
        return Promise.resolve([]);
      }
      return areasFail
        ? Promise.reject(new Error("timed out"))
        : Promise.resolve([{ area_id: "kitchen", name: "Kitchen" }]);
    }) as unknown as Connection["sendMessagePromise"];
    const client = {
      connection: fake.connection,
      haRunning: true,
    } as unknown as HomeAssistantClient & { haRunning: boolean };
    const registry = new HomeAssistantRegistry(client, defaultOptions);
    const initPromise = registry.construction;
    await vi.runAllTimersAsync();
    await initPromise;
    expect(registry.areas.get("kitchen")).toBe("Kitchen");

    // unchanged fingerprint, so no full rebuild
    areasFail = true;
    await expect(registry.reload()).resolves.toBe(false);
    expect(registry.areas.get("kitchen")).toBe("Kitchen");

    devices = [{ id: "d1", name: "Oven" }];
    await expect(registry.reload()).resolves.toBe(true);
    expect(registry.areas.get("kitchen")).toBe("Kitchen");
  });

  // #467: onRefresh only runs when the fingerprint moved, so a field missing
  // from the hash never reaches the endpoints at all.
  it("notices a device manufacturer, model_id or firmware change (#467)", async () => {
    const fake = makeConnection();
    let devices: unknown[] = [
      { id: "d1", name: "Oven", manufacturer: "OldMfr", sw_version: "1.0" },
    ];
    fake.connection.sendMessagePromise = vi.fn((message: { type: string }) =>
      Promise.resolve(
        message.type === "config/device_registry/list" ? devices : [],
      ),
    ) as unknown as Connection["sendMessagePromise"];
    const client = {
      connection: fake.connection,
      haRunning: true,
    } as unknown as HomeAssistantClient & { haRunning: boolean };
    const registry = new HomeAssistantRegistry(client, defaultOptions);
    const initPromise = registry.construction;
    await vi.runAllTimersAsync();
    await initPromise;

    // same data, nothing to do
    await expect(registry.reload()).resolves.toBe(false);

    devices = [
      { id: "d1", name: "Oven", manufacturer: "NewMfr", sw_version: "1.0" },
    ];
    await expect(registry.reload()).resolves.toBe(true);

    devices = [
      { id: "d1", name: "Oven", manufacturer: "NewMfr", sw_version: "2.0" },
    ];
    await expect(registry.reload()).resolves.toBe(true);

    devices = [
      {
        id: "d1",
        name: "Oven",
        manufacturer: "NewMfr",
        sw_version: "2.0",
        model_id: "M2",
      },
    ];
    await expect(registry.reload()).resolves.toBe(true);
  });

  it("does not trust a snapshot fetched while HA was still starting, even if it turns RUNNING mid-fetch (#438)", async () => {
    const fake = makeConnection();
    const client = {
      connection: fake.connection,
      haRunning: false,
    } as unknown as HomeAssistantClient & { haRunning: boolean };
    fake.connection.sendMessagePromise = vi.fn((message: { type: string }) => {
      // HA reaches RUNNING while this very fetch is in flight.
      client.haRunning = true;
      return Promise.resolve(
        message.type === "config/entity_registry/list"
          ? [{ entity_id: "light.partial" }]
          : [],
      );
    }) as unknown as Connection["sendMessagePromise"];
    const registry = new HomeAssistantRegistry(client, defaultOptions);
    const initPromise = registry.construction;
    // only the first fetch, initialize retries it 3 s later (#543)
    await vi.advanceTimersByTimeAsync(0);

    // The fetch started untrusted, so nothing it returned may confirm a
    // removal, and the next full RUNNING reload must still read as changed.
    expect(registry.snapshotGeneration).toBe(0);
    await expect(registry.reload()).resolves.toBe(true);
    expect(registry.snapshotGeneration).toBe(1);
    await vi.runAllTimersAsync();
    await initPromise;
  });

  it("discards a snapshot that started trusted but lost HA before it finished (#438)", async () => {
    const fake = makeConnection();
    const client = {
      connection: fake.connection,
      haRunning: true,
    } as unknown as HomeAssistantClient & { haRunning: boolean };
    let dropDuringFetch = false;
    fake.connection.sendMessagePromise = vi.fn((message: { type: string }) => {
      if (dropDuringFetch) client.haRunning = false;
      return Promise.resolve(
        message.type === "config/entity_registry/list"
          ? [{ entity_id: "light.a" }]
          : [],
      );
    }) as unknown as Connection["sendMessagePromise"];
    const registry = new HomeAssistantRegistry(client, defaultOptions);
    await vi.runAllTimersAsync();
    await registry.construction;
    const generation = registry.snapshotGeneration;

    // HA drops mid-fetch: whatever came back is a torn read.
    dropDuringFetch = true;
    await expect(registry.reload()).resolves.toBe(false);
    expect(registry.snapshotGeneration).toBe(generation);
  });

  it("reports changed after an HA-down window even when nothing in HA changed (#438)", async () => {
    const fake = makeConnection();
    fake.connection.sendMessagePromise = vi.fn((message: { type: string }) =>
      Promise.resolve(
        message.type === "config/entity_registry/list"
          ? [{ entity_id: "light.a" }]
          : [],
      ),
    ) as unknown as Connection["sendMessagePromise"];
    const client = {
      connection: fake.connection,
      haRunning: true,
    } as unknown as HomeAssistantClient & { haRunning: boolean };
    const registry = new HomeAssistantRegistry(client, defaultOptions);
    await vi.runAllTimersAsync();
    await registry.construction;
    await expect(registry.reload()).resolves.toBe(false);

    // Bridges skipped every reconcile while HA was down, so the first good
    // reload has to drive one even though the registry is identical.
    client.haRunning = false;
    await registry.reload();
    client.haRunning = true;
    await expect(registry.reload()).resolves.toBe(true);
  });

  it("refreshes bridges after an HA restart it never saw (#438)", async () => {
    const fake = makeConnection();
    fake.connection.sendMessagePromise = vi.fn((message: { type: string }) =>
      Promise.resolve(
        message.type === "config/entity_registry/list"
          ? [{ entity_id: "light.a" }]
          : [],
      ),
    ) as unknown as Connection["sendMessagePromise"];
    const client = {
      connection: fake.connection,
      haRunning: true,
      runningSince: 1_000,
    } as unknown as HomeAssistantClient & { runningSince: number };
    const registry = new HomeAssistantRegistry(client, defaultOptions);
    await vi.runAllTimersAsync();
    await registry.construction;

    const onRefresh = vi.fn();
    registry.enableAutoRefresh(onRefresh);
    await vi.advanceTimersByTimeAsync(defaultOptions.refreshInterval * 1000);
    onRefresh.mockClear();

    // HA restarted between two ticks, so the registry never saw it go down
    // and its content is unchanged. Bridges still need one reconcile.
    client.runningSince = 2_000;
    await vi.advanceTimersByTimeAsync(defaultOptions.refreshInterval * 1000);
    expect(onRefresh).toHaveBeenCalledTimes(1);

    // Steady state stays quiet.
    onRefresh.mockClear();
    await vi.advanceTimersByTimeAsync(defaultOptions.refreshInterval * 1000);
    expect(onRefresh).not.toHaveBeenCalled();
    registry.disableAutoRefresh();
  });

  it("a failed reload does not consume the pending restart (#438)", async () => {
    const fake = makeConnection();
    fake.connection.sendMessagePromise = vi.fn((message: { type: string }) =>
      Promise.resolve(
        message.type === "config/entity_registry/list"
          ? [{ entity_id: "light.a" }]
          : [],
      ),
    ) as unknown as Connection["sendMessagePromise"];
    const client = {
      connection: fake.connection,
      haRunning: true,
      runningSince: 1_000,
    } as unknown as HomeAssistantClient & { runningSince: number };
    const registry = new HomeAssistantRegistry(client, defaultOptions);
    await vi.runAllTimersAsync();
    await registry.construction;

    const onRefresh = vi.fn();
    registry.enableAutoRefresh(onRefresh);
    await vi.advanceTimersByTimeAsync(defaultOptions.refreshInterval * 1000);
    onRefresh.mockClear();

    // HA restarted, but the first reload after it fails outright.
    client.runningSince = 2_000;
    const reload = vi
      .spyOn(registry, "reload")
      .mockRejectedValueOnce(new Error("boom"));
    await vi.advanceTimersByTimeAsync(defaultOptions.refreshInterval * 1000);
    expect(onRefresh).not.toHaveBeenCalled();

    // The next good reload still owes the bridges their reconcile.
    reload.mockRestore();
    await vi.advanceTimersByTimeAsync(defaultOptions.refreshInterval * 1000);
    expect(onRefresh).toHaveBeenCalledTimes(1);
    registry.disableAutoRefresh();
  });

  it("clamps a 0, negative or NaN refresh interval instead of reloading back to back", async () => {
    for (const [refreshInterval, ticks] of [
      [0, 6],
      [-5, 6],
      [Number.NaN, 1],
    ]) {
      const fake = makeConnection();
      fake.connection.sendMessagePromise = vi.fn((message: { type: string }) =>
        Promise.resolve(
          message.type === "config/entity_registry/list"
            ? [{ entity_id: "light.a" }]
            : [],
        ),
      ) as unknown as Connection["sendMessagePromise"];
      const registry = new HomeAssistantRegistry(
        { connection: fake.connection, haRunning: true } as HomeAssistantClient,
        { ...defaultOptions, refreshInterval },
      );
      await vi.runAllTimersAsync();
      await registry.construction;

      const reload = vi.spyOn(registry, "reload").mockResolvedValue(false);
      registry.enableAutoRefresh(vi.fn());
      await vi.advanceTimersByTimeAsync(60_000);
      expect(reload).toHaveBeenCalledTimes(ticks);
      registry.disableAutoRefresh();
    }
  });

  describe("incomplete bridge refresh", () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    const tick = () =>
      vi.advanceTimersByTimeAsync(defaultOptions.refreshInterval * 1000);

    async function setup(onRefresh: () => Promise<boolean | undefined>) {
      const fake = makeConnection();
      const entities: { entity_id: string }[] = [];
      fake.connection.sendMessagePromise = vi.fn((message: { type: string }) =>
        Promise.resolve(
          // copies: a reload fills in device_id on what it gets
          message.type === "config/entity_registry/list"
            ? entities.map((e) => ({ ...e }))
            : [],
        ),
      ) as unknown as Connection["sendMessagePromise"];
      const client = {
        connection: fake.connection,
        haRunning: true,
        runningSince: 1_000,
      } as unknown as HomeAssistantClient;
      const registry = new HomeAssistantRegistry(client, defaultOptions);
      await vi.runAllTimersAsync();
      await registry.construction;
      const reload = vi
        .spyOn(registry, "reload")
        .mockResolvedValueOnce(true)
        .mockResolvedValue(false);
      registry.enableAutoRefresh(onRefresh);
      return { registry, reload, entities };
    }

    it("refreshes for a change an outside reload found first", async () => {
      const onRefresh = vi.fn<() => Promise<boolean>>().mockResolvedValue(true);
      const { registry, reload, entities } = await setup(onRefresh);
      await tick();
      expect(onRefresh).toHaveBeenCalledTimes(1);

      // POST /api/home-assistant/refresh takes the change, the tick sees none
      reload.mockRestore();
      entities.push({ entity_id: "light.new" });
      await expect(registry.reload()).resolves.toBe(true);
      await tick();
      expect(onRefresh).toHaveBeenCalledTimes(2);
      await tick();
      expect(onRefresh).toHaveBeenCalledTimes(2);
      registry.disableAutoRefresh();
    });

    it("refreshes again for a change found while a refresh was running", async () => {
      let ctx: Awaited<ReturnType<typeof setup>> | undefined;
      const onRefresh = vi.fn(async () => {
        if (onRefresh.mock.calls.length === 1 && ctx) {
          ctx.entities.push({ entity_id: "light.new" });
          await ctx.registry.reload();
        }
        return true;
      });
      ctx = await setup(onRefresh);
      ctx.reload.mockRestore();
      await tick();
      expect(onRefresh).toHaveBeenCalledTimes(1);
      await tick();
      expect(onRefresh).toHaveBeenCalledTimes(2);
      await tick();
      expect(onRefresh).toHaveBeenCalledTimes(2);
      ctx.registry.disableAutoRefresh();
    });

    it("does not refresh for an outside reload that found nothing new", async () => {
      const onRefresh = vi.fn<() => Promise<boolean>>().mockResolvedValue(true);
      const { registry, reload } = await setup(onRefresh);
      await tick();
      reload.mockRestore();
      await expect(registry.reload()).resolves.toBe(false);
      await tick();
      expect(onRefresh).toHaveBeenCalledTimes(1);
      registry.disableAutoRefresh();
    });

    it("retries an incomplete refresh once it reports complete", async () => {
      const onRefresh = vi
        .fn<() => Promise<boolean>>()
        .mockResolvedValueOnce(false)
        .mockResolvedValue(true);
      const { registry } = await setup(onRefresh);
      await tick();
      expect(onRefresh).toHaveBeenCalledTimes(1);
      await tick();
      expect(onRefresh).toHaveBeenCalledTimes(2);
      await tick();
      expect(onRefresh).toHaveBeenCalledTimes(2);
      registry.disableAutoRefresh();
    });

    it("stops after three retries and warns once until the next change", async () => {
      const warn = vi
        .spyOn(Logger.prototype, "warn")
        .mockImplementation(() => {});
      const onRefresh = vi
        .fn<() => Promise<boolean>>()
        .mockResolvedValue(false);
      const { registry, reload } = await setup(onRefresh);
      for (let i = 0; i < 6; i++) await tick();
      expect(onRefresh).toHaveBeenCalledTimes(4);
      const incomplete = () =>
        warn.mock.calls.filter((c) => String(c[0]).includes("still incomplete"))
          .length;
      expect(incomplete()).toBe(1);

      reload.mockResolvedValueOnce(true);
      await tick();
      expect(onRefresh).toHaveBeenCalledTimes(5);
      registry.disableAutoRefresh();
    });

    it("reports the budget spent from the last retry until a grant", async () => {
      vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {});
      let spent = () => false;
      const seen: boolean[] = [];
      const onRefresh = vi.fn(async () => {
        seen.push(spent());
        return false;
      });
      const { registry } = await setup(onRefresh);
      spent = () => registry.refreshRetriesSpent;
      for (let i = 0; i < 6; i++) await tick();
      // the change run and two retries get another, the third does not
      expect(seen).toEqual([false, false, false, true]);
      expect(registry.refreshRetriesSpent).toBe(true);

      registry.grantRefreshRetries();
      expect(registry.refreshRetriesSpent).toBe(false);
      registry.disableAutoRefresh();
    });

    it("retries a refresh marked incomplete after its tick", async () => {
      const onRefresh = vi.fn<() => Promise<boolean>>().mockResolvedValue(true);
      const { registry } = await setup(onRefresh);
      await tick();
      await tick();
      expect(onRefresh).toHaveBeenCalledTimes(1);

      registry.markRefreshIncomplete();
      await tick();
      expect(onRefresh).toHaveBeenCalledTimes(2);
      await tick();
      expect(onRefresh).toHaveBeenCalledTimes(2);
      registry.disableAutoRefresh();
    });

    it("keeps the retry cap for a refresh marked incomplete every time", async () => {
      vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {});
      let mark = () => {};
      // marked while its own run is still going, like a parked bridge
      const onRefresh = vi.fn(async () => {
        mark();
        return true;
      });
      const { registry, reload } = await setup(onRefresh);
      mark = () => registry.markRefreshIncomplete?.();
      for (let i = 0; i < 6; i++) await tick();
      expect(onRefresh).toHaveBeenCalledTimes(4);

      reload.mockResolvedValueOnce(true);
      await tick();
      expect(onRefresh).toHaveBeenCalledTimes(5);
      registry.disableAutoRefresh();
    });

    it("keeps a spent budget for a refresh marked incomplete after its tick", async () => {
      vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {});
      const onRefresh = vi
        .fn<() => Promise<boolean>>()
        .mockResolvedValue(false);
      const { registry } = await setup(onRefresh);
      for (let i = 0; i < 6; i++) await tick();
      expect(onRefresh).toHaveBeenCalledTimes(4);

      // a slow refresh the tick gave up on, finishing late
      registry.markRefreshIncomplete();
      for (let i = 0; i < 6; i++) await tick();
      expect(onRefresh).toHaveBeenCalledTimes(4);
      registry.disableAutoRefresh();
    });

    it("grants a fresh retry budget on an explicit grant", async () => {
      const warn = vi
        .spyOn(Logger.prototype, "warn")
        .mockImplementation(() => {});
      const onRefresh = vi
        .fn<() => Promise<boolean>>()
        .mockResolvedValue(false);
      const { registry } = await setup(onRefresh);
      for (let i = 0; i < 6; i++) await tick();
      expect(onRefresh).toHaveBeenCalledTimes(4);

      // a later bridge start or API refresh that also ended incomplete
      registry.grantRefreshRetries();
      for (let i = 0; i < 6; i++) await tick();
      expect(onRefresh).toHaveBeenCalledTimes(7);
      expect(
        warn.mock.calls.filter((c) => String(c[0]).includes("still incomplete"))
          .length,
      ).toBe(2);
      registry.disableAutoRefresh();
    });

    it("retries a refresh that threw", async () => {
      const onRefresh = vi
        .fn<() => Promise<undefined>>()
        .mockRejectedValueOnce(new Error("boom"))
        .mockResolvedValue(undefined);
      const { registry } = await setup(onRefresh);
      await tick();
      expect(onRefresh).toHaveBeenCalledTimes(1);
      await tick();
      expect(onRefresh).toHaveBeenCalledTimes(2);
      await tick();
      expect(onRefresh).toHaveBeenCalledTimes(2);
      registry.disableAutoRefresh();
    });

    it("counts a throw on the last retry as incomplete, not as a failed reload", async () => {
      const warn = vi
        .spyOn(Logger.prototype, "warn")
        .mockImplementation(() => {});
      const onRefresh = vi
        .fn<() => Promise<boolean>>()
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce(false)
        .mockRejectedValueOnce(new Error("boom"));
      const { registry } = await setup(onRefresh);
      for (let i = 0; i < 4; i++) await tick();
      expect(onRefresh).toHaveBeenCalledTimes(4);
      const logged = (text: string) =>
        warn.mock.calls.filter((c) => String(c[0]).includes(text)).length;
      expect(logged("still incomplete")).toBe(1);
      expect(logged("will retry next interval")).toBe(0);
      expect(logged("Bridge refresh failed")).toBe(1);
      registry.disableAutoRefresh();
    });
  });

  it("keeps the last trusted registry contents through an untrusted reload (#438)", async () => {
    const fake = makeConnection();
    let entityList: unknown[] = [
      { entity_id: "light.a" },
      { entity_id: "light.b" },
    ];
    fake.connection.sendMessagePromise = vi.fn((message: { type: string }) =>
      Promise.resolve(
        message.type === "config/entity_registry/list" ? entityList : [],
      ),
    ) as unknown as Connection["sendMessagePromise"];
    const client = {
      connection: fake.connection,
      haRunning: true,
    } as unknown as HomeAssistantClient & { haRunning: boolean };
    const registry = new HomeAssistantRegistry(client, defaultOptions);
    await vi.runAllTimersAsync();
    await registry.construction;
    expect(Object.keys(registry.entities).sort()).toEqual([
      "light.a",
      "light.b",
    ]);

    // HA restarts and serves a partial list. The cached registry must not
    // take it, or a later removal would confirm against the missing entity.
    client.haRunning = false;
    entityList = [{ entity_id: "light.a" }];
    await registry.reload();
    expect(Object.keys(registry.entities).sort()).toEqual([
      "light.a",
      "light.b",
    ]);
  });

  it("times out a hung get_states query instead of blocking Promise.all forever", async () => {
    const fake = makeConnection();
    fake.connection.sendMessagePromise = vi.fn((message: { type: string }) => {
      if (message.type === "get_states") {
        // The socket stays open but never answers this one query.
        return new Promise(() => {});
      }
      return Promise.resolve([]);
    }) as unknown as Connection["sendMessagePromise"];
    const client = { connection: fake.connection } as HomeAssistantClient;
    const registry = new HomeAssistantRegistry(client, {
      ...defaultOptions,
      messageTimeoutMs: 50,
    });
    const internal = registry as unknown as {
      runRegistryQueries(): Promise<boolean>;
    };

    const outcome = internal.runRegistryQueries().then(
      () => "resolved" as const,
      () => "rejected" as const,
    );
    // Bounds the assertion in fake-timer time so a still-hanging query fails
    // the expectation cleanly instead of tripping vitest's real-time timeout.
    const probe = new Promise<"hung">((resolve) => {
      setTimeout(() => resolve("hung"), 1000);
    });

    const race = Promise.race([outcome, probe]);
    await vi.runAllTimersAsync();
    await expect(race).resolves.toBe("rejected");
  });

  it("keeps a subscription state newer than the fetched snapshot", async () => {
    const fake = makeConnection();
    const at = (id: string, state: string, ts: string) => ({
      entity_id: id,
      state,
      attributes: {},
      last_updated: ts,
    });
    let statesList = [
      at("light.a", "off", "2026-01-01T00:00:01.000000+00:00"),
      at("light.b", "off", "2026-01-01T00:00:01.000000+00:00"),
    ];
    fake.connection.sendMessagePromise = vi.fn((message: { type: string }) =>
      Promise.resolve(message.type === "get_states" ? statesList : []),
    ) as unknown as Connection["sendMessagePromise"];
    const client = {
      connection: fake.connection,
      haRunning: true,
    } as unknown as HomeAssistantClient;
    const registry = new HomeAssistantRegistry(client, defaultOptions);
    await vi.runAllTimersAsync();
    await registry.construction;

    // an event merged while the next get_states was in flight
    const merged = at("light.a", "on", "2026-01-01T00:00:03.000Z");
    registry.states["light.a"] = merged as never;
    statesList = [
      at("light.a", "off", "2026-01-01T00:00:02.000000+00:00"),
      at("light.b", "on", "2026-01-01T00:00:02.000000+00:00"),
    ];
    await registry.reload();
    expect(registry.states["light.a"]).toBe(merged);
    expect(registry.states["light.b"].state).toBe("on");
  });

  it("refreshes class filters when a subscription update wins over an unchanged poll", async () => {
    const fake = makeConnection();
    const entityId = "sensor.a";
    const previous: HomeAssistantEntityState = {
      entity_id: entityId,
      state: "23",
      attributes: { device_class: "temperature" },
      last_changed: "2026-01-01T00:00:01Z",
      last_updated: "2026-01-01T00:00:01Z",
      context: { id: "poll" },
    };
    let pendingStates: Promise<HomeAssistantEntityState[]> | undefined;
    const send = vi.fn((message: { type: string }) =>
      message.type === "get_states"
        ? (pendingStates ?? Promise.resolve([previous]))
        : Promise.resolve([]),
    );
    fake.connection.sendMessagePromise =
      send as unknown as Connection["sendMessagePromise"];
    const registry = new HomeAssistantRegistry(
      { connection: fake.connection, haRunning: true } as HomeAssistantClient,
      defaultOptions,
    );
    await vi.runAllTimersAsync();
    await registry.construction;
    const bridge = new BridgeRegistry(
      registry,
      new BridgeDataProvider({
        filter: {
          include: [
            {
              type: HomeAssistantMatcherType.DeviceClass,
              value: "temperature",
            },
          ],
          exclude: [],
          includeMode: "any",
        },
      } as unknown as BridgeData),
    );
    const onRefresh = vi.fn(() => {
      bridge.refresh();
      return true;
    });
    registry.enableAutoRefresh(onRefresh);
    const interval = defaultOptions.refreshInterval * 1000;
    await vi.advanceTimersByTimeAsync(interval);
    expect(bridge.entityIds).toEqual([entityId]);
    onRefresh.mockClear();
    send.mockClear();

    let finishPoll!: (states: HomeAssistantEntityState[]) => void;
    pendingStates = new Promise((resolve) => {
      finishPoll = resolve;
    });
    await vi.advanceTimersByTimeAsync(interval);
    expect(send).toHaveBeenCalledWith({ type: "get_states" });
    bridge.mergeExternalStates({
      [entityId]: {
        ...previous,
        attributes: { device_class: "humidity" },
        last_updated: "2026-01-01T00:00:03Z",
      },
    });
    finishPoll([previous]);
    await vi.advanceTimersByTimeAsync(0);

    expect(onRefresh).toHaveBeenCalledOnce();
    expect(registry.states[entityId].attributes.device_class).toBe("humidity");
    expect(bridge.entityIds).toEqual([]);
    registry.disableAutoRefresh();
  });

  it("keeps the newer snapshot when an older reload finishes last", async () => {
    const fake = makeConnection();
    const entityLists: unknown[] = [];
    fake.connection.sendMessagePromise = vi.fn((message: { type: string }) =>
      Promise.resolve(
        message.type === "config/entity_registry/list"
          ? (entityLists.shift() ?? [])
          : [],
      ),
    ) as unknown as Connection["sendMessagePromise"];
    const client = {
      connection: fake.connection,
      haRunning: true,
    } as unknown as HomeAssistantClient;
    const registry = new HomeAssistantRegistry(client, defaultOptions);
    await vi.runAllTimersAsync();
    await registry.construction;

    let resolveOlder!: (v: unknown[]) => void;
    let resolveNewer!: (v: unknown[]) => void;
    entityLists.push(
      new Promise((r) => {
        resolveOlder = r;
      }),
      new Promise((r) => {
        resolveNewer = r;
      }),
    );
    const first = registry.reload();
    await vi.advanceTimersByTimeAsync(0);
    const second = registry.reload();
    await vi.advanceTimersByTimeAsync(0);

    resolveNewer([{ entity_id: "light.new" }]);
    await expect(second).resolves.toBe(true);
    resolveOlder([{ entity_id: "light.old" }]);
    await first;

    expect(Object.keys(registry.entities)).toEqual(["light.new"]);
    entityLists.push([{ entity_id: "light.new" }]);
    await expect(registry.reload()).resolves.toBe(false);
  });

  describe("entity callback", () => {
    async function setup(
      onEntities: (entities: HomeAssistantEntities) => Promise<void>,
    ) {
      const fake = makeConnection();
      const lock = { entity_id: "lock.front" };
      fake.connection.sendMessagePromise = vi.fn((message: { type: string }) =>
        Promise.resolve(
          message.type === "config/entity_registry/list" ? [{ ...lock }] : [],
        ),
      ) as unknown as Connection["sendMessagePromise"];
      const registry = new HomeAssistantRegistry(
        { connection: fake.connection, haRunning: true } as HomeAssistantClient,
        defaultOptions,
        undefined,
        onEntities,
      );
      await vi.runAllTimersAsync();
      await registry.construction;
      return { registry, lock };
    }

    it("holds every reload until the change was handled", async () => {
      let handling = Promise.resolve();
      const seen: string[][] = [];
      const { registry, lock } = await setup((entities) => {
        seen.push(Object.keys(entities));
        return handling;
      });
      expect(seen).toEqual([["lock.front"]]);

      let finish!: () => void;
      handling = new Promise((resolve) => {
        finish = resolve;
      });
      lock.entity_id = "lock.front_door";
      const done: boolean[] = [];
      void registry.reload().then((changed) => done.push(changed));
      await vi.advanceTimersByTimeAsync(0);
      // finds nothing new itself
      void registry.reload().then((changed) => done.push(changed));
      await vi.advanceTimersByTimeAsync(1000);
      expect(seen).toEqual([["lock.front"], ["lock.front_door"]]);
      expect(done).toEqual([]);

      finish();
      await vi.advanceTimersByTimeAsync(0);
      expect(done).toEqual([true, false]);
      expect(seen).toHaveLength(2);
    });

    it("still knows an entity_id after the rename", async () => {
      const { registry, lock } = await setup(async () => {});
      lock.entity_id = "lock.front_door";
      await registry.reload();
      expect([...registry.seenEntityIds]).toEqual([
        "lock.front",
        "lock.front_door",
      ]);
    });

    it.each([
      [
        "throws",
        () => {
          throw new Error("boom");
        },
      ],
      ["rejects", () => Promise.reject(new Error("boom"))],
    ])("keeps the new entities when it %s", async (_, fail) => {
      const onEntities = vi.fn(fail);
      const { registry, lock } = await setup(onEntities);
      lock.entity_id = "lock.front_door";
      await expect(registry.reload()).resolves.toBe(true);
      expect(onEntities).toHaveBeenCalledTimes(2);
      expect(Object.keys(registry.entities)).toEqual(["lock.front_door"]);
      await expect(registry.reload()).resolves.toBe(false);
    });
  });

  describe("entity aliases (#555)", () => {
    function makeAliasRegistry(wanted: boolean) {
      const fake = makeConnection();
      const ha = {
        aliases: ["Desk Lamp"] as (string | null)[],
        fail: false,
        name: "Lamp",
      };
      const send = vi.fn((message: { type: string; entity_ids?: string[] }) => {
        if (message.type === "config/entity_registry/list") {
          return Promise.resolve([
            { entity_id: "light.a", name: ha.name },
            { entity_id: "light.off", disabled_by: "user" },
          ]);
        }
        if (message.type === "config/entity_registry/get_entries") {
          if (ha.fail) {
            return Promise.reject({ code: "unknown_command" });
          }
          return Promise.resolve(
            Object.fromEntries(
              (message.entity_ids ?? []).map((id) => [
                id,
                { entity_id: id, aliases: ha.aliases },
              ]),
            ),
          );
        }
        return Promise.resolve([]);
      });
      fake.connection.sendMessagePromise =
        send as unknown as Connection["sendMessagePromise"];
      const client = {
        connection: fake.connection,
        haRunning: true,
      } as unknown as HomeAssistantClient;
      const registry = new HomeAssistantRegistry(
        client,
        defaultOptions,
        () => wanted,
      );
      const aliasCalls = () =>
        send.mock.calls.filter(
          ([m]) => m.type === "config/entity_registry/get_entries",
        );
      return { registry, ha, aliasCalls };
    }

    it("sends no alias query while no bridge wants aliases", async () => {
      const { registry, aliasCalls } = makeAliasRegistry(false);
      await vi.runAllTimersAsync();
      await registry.construction;
      await registry.reload();
      expect(aliasCalls()).toHaveLength(0);
      expect(registry.entities["light.a"].aliases).toBeUndefined();
    });

    it("puts aliases on enabled entries and skips disabled ones", async () => {
      const { registry, aliasCalls } = makeAliasRegistry(true);
      await vi.runAllTimersAsync();
      await registry.construction;
      expect(aliasCalls()).toHaveLength(1);
      expect(aliasCalls()[0][0].entity_ids).toEqual(["light.a"]);
      expect(registry.entities["light.a"].aliases).toEqual(["Desk Lamp"]);
      expect(registry.entities["light.off"].aliases).toBeUndefined();
    });

    it("reports an alias only edit as a change", async () => {
      const { registry, ha } = makeAliasRegistry(true);
      await vi.runAllTimersAsync();
      await registry.construction;
      await expect(registry.reload()).resolves.toBe(false);
      ha.aliases = [null, "Reading Lamp"];
      await expect(registry.reload()).resolves.toBe(true);
      expect(registry.entities["light.a"].aliases).toEqual([
        null,
        "Reading Lamp",
      ]);
    });

    it("keeps the last aliases when the alias query fails", async () => {
      const { registry, ha } = makeAliasRegistry(true);
      await vi.runAllTimersAsync();
      await registry.construction;
      ha.fail = true;
      await expect(registry.reload()).resolves.toBe(false);
      expect(registry.entities["light.a"].aliases).toEqual(["Desk Lamp"]);
      // a full rebuild on fresh entries still carries the last aliases
      ha.name = "Lamp 2";
      await expect(registry.reload()).resolves.toBe(true);
      expect(registry.entities["light.a"].name).toBe("Lamp 2");
      expect(registry.entities["light.a"].aliases).toEqual(["Desk Lamp"]);
    });
  });
});
