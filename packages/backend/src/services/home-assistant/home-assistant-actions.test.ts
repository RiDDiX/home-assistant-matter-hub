import { describe, expect, it, vi } from "vitest";
import type { LoggerService } from "../../core/app/logger.js";
import { diagnosticEventBus } from "../diagnostics/diagnostic-event-bus.js";
import {
  HomeAssistantActions,
  type HomeAssistantActionsConfig,
} from "./home-assistant-actions.js";
import type { HomeAssistantClient } from "./home-assistant-client.js";

// #446: a command must not report success when the call cannot reach HA, and
// one broken entity must not take every other device down with it.

function fakeLogger(): LoggerService {
  return {
    get: () => ({
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    }),
  } as unknown as LoggerService;
}

function makeActions(
  sendMessagePromise: (message: {
    type: string;
    [key: string]: unknown;
  }) => Promise<unknown>,
  config: HomeAssistantActionsConfig = {},
) {
  const client = {
    haRunning: true,
    messageTimeoutMs: 50,
    connection: { sendMessagePromise },
  } as unknown as HomeAssistantClient;
  const actions = new HomeAssistantActions(fakeLogger(), client, {
    retryAttempts: 1,
    retryBaseDelayMs: 1,
    circuitBreakerResetMs: 10_000,
    ...config,
  });
  return { actions, client };
}

describe("HomeAssistantActions availability (#446)", () => {
  it("follows the transport, not the app-wide breaker", () => {
    const { actions, client } = makeActions(async () => ({}));
    expect(actions.available).toBe(true);

    (client as unknown as { haRunning: boolean }).haRunning = false;
    expect(actions.available).toBe(false);
  });

  it("blocks only the entity that keeps failing", async () => {
    const { actions } = makeActions(async () => {
      throw new Error("no such service");
    });

    // Drive the real chain: call -> debounce -> processAction -> bookkeeping.
    for (let i = 0; i < 3; i++) {
      actions.call({ action: "light.turn_on" }, "light.broken");
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    await vi.waitFor(() =>
      expect(actions.isTargetBlocked("light.broken")).toBe(true),
    );

    // A healthy entity on the same connection is untouched, and the app-wide
    // availability signal stays up.
    expect(actions.isTargetBlocked("light.fine")).toBe(false);
    expect(actions.available).toBe(true);
  });

  it("keys the failure on the entity that issued the action, not its target", async () => {
    const { actions } = makeActions(async () => {
      throw new Error("no such service");
    });

    // An identify press targets a sibling button, but the failing device is
    // the endpoint that issued it.
    for (let i = 0; i < 3; i++) {
      actions.call(
        { action: "button.press", target: "button.lamp_identify" },
        "light.lamp",
      );
      await new Promise((resolve) => setTimeout(resolve, 150));
    }

    await vi.waitFor(() =>
      expect(actions.isTargetBlocked("light.lamp")).toBe(true),
    );
  });

  it("clears the block after a call succeeds", async () => {
    let fail = true;
    const { actions } = makeActions(async () => {
      if (fail) throw new Error("no such service");
      return {};
    });

    for (let i = 0; i < 3; i++) {
      actions.call({ action: "light.turn_on" }, "light.flaky");
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    await vi.waitFor(() =>
      expect(actions.isTargetBlocked("light.flaky")).toBe(true),
    );

    fail = false;
    actions.call({ action: "light.turn_on" }, "light.flaky");
    await vi.waitFor(() =>
      expect(actions.isTargetBlocked("light.flaky")).toBe(false),
    );
  });
});

describe("HomeAssistantActions failed (#446)", () => {
  async function failedArgs(
    action: { action: string; target?: string | false },
    entityId: string,
  ) {
    const { actions } = makeActions(
      async () => {
        throw new Error("Connection lost");
      },
      { retryAttempts: 2 },
    );
    const failed = vi.fn();
    actions.failed.on(failed);
    actions.call(action, entityId);
    await vi.waitFor(() => expect(failed).toHaveBeenCalledTimes(1));
    return failed.mock.calls[0];
  }

  it("names the issuing entity, the action and its target", async () => {
    expect(await failedArgs({ action: "vacuum.start" }, "vacuum.r")).toEqual([
      "vacuum.r",
      "vacuum.start",
      "vacuum.r",
    ]);
  });

  it("has no target for a call without entity targeting", async () => {
    expect(
      await failedArgs({ action: "mqtt.publish", target: false }, "vacuum.r"),
    ).toEqual(["vacuum.r", "mqtt.publish", undefined]);
  });
});

describe("HomeAssistantActions debounce", () => {
  it("keeps explicit commands separate while coalescing adjustments", async () => {
    // fake timers: on real ones the two debouncers can fire in either order
    vi.useFakeTimers();
    try {
      const serviceData: unknown[] = [];
      const sendMessagePromise = async (message: {
        type: string;
        [key: string]: unknown;
      }) => {
        if (message.type === "call_service") {
          serviceData.push(message.service_data);
        }
        return {};
      };
      const { actions } = makeActions(sendMessagePromise);

      actions.call(
        { action: "light.turn_on", data: { brightness: 100 } },
        "light.lamp",
      );
      actions.call({ action: "light.turn_on" }, "light.lamp");
      actions.call(
        { action: "light.turn_on", data: { brightness: 200 } },
        "light.lamp",
      );

      await vi.advanceTimersByTimeAsync(100);
      expect(serviceData).toEqual([{ brightness: 200 }, {}]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps only the last color descriptor in a merged turn_on", async () => {
    vi.useFakeTimers();
    try {
      const serviceData: unknown[] = [];
      const { actions } = makeActions(async (message) => {
        if (message.type === "call_service") {
          serviceData.push(message.service_data);
        }
        return {};
      });

      // HA rejects hs_color together with color_temp_kelvin
      actions.call(
        {
          action: "light.turn_on",
          data: { hs_color: [10, 80], brightness: 50 },
        },
        "light.lamp",
      );
      actions.call(
        { action: "light.turn_on", data: { color_temp_kelvin: 3000 } },
        "light.lamp",
      );
      actions.call(
        { action: "light.turn_on", data: { transition: 1 } },
        "light.lamp",
      );

      await vi.advanceTimersByTimeAsync(100);
      expect(serviceData).toEqual([
        { brightness: 50, color_temp_kelvin: 3000, transition: 1 },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });
});

// #491: Alexa sends On, then the level 37ms later, and the light flashed to
// its old brightness first.
describe("HomeAssistantActions on-then-level (#491)", () => {
  function recorder() {
    const sent: { service: string; data: unknown }[] = [];
    const { actions } = makeActions(async (message) => {
      if (message.type === "call_service") {
        sent.push({
          service: `${message.domain}.${message.service}`,
          data: message.service_data,
        });
      }
      return {};
    });
    return { actions, sent };
  }
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it("sends one turn_on with the brightness, not a bare one before it", async () => {
    const { actions, sent } = recorder();

    actions.call({ action: "light.turn_on" }, "light.buro_stehlampe");
    await wait(37);
    actions.call(
      { action: "light.turn_on", data: { brightness: 25 } },
      "light.buro_stehlampe",
    );
    await wait(200);

    expect(sent).toEqual([
      { service: "light.turn_on", data: { brightness: 25 } },
    ]);
  });

  it("covers colour too, the same pair with a hue instead of a level", async () => {
    const { actions, sent } = recorder();

    actions.call({ action: "light.turn_on" }, "light.lamp");
    await wait(20);
    actions.call(
      { action: "light.turn_on", data: { hs_color: [0, 100] } },
      "light.lamp",
    );
    await wait(200);

    expect(sent).toEqual([
      { service: "light.turn_on", data: { hs_color: [0, 100] } },
    ]);
  });

  it("still sends a bare On that has nothing after it", async () => {
    const { actions, sent } = recorder();

    actions.call({ action: "light.turn_on" }, "light.lamp");
    await wait(200);

    expect(sent).toEqual([{ service: "light.turn_on", data: {} }]);
  });

  // #453: Flic sends level, On, level, and some lights need that bare On
  it("keeps an explicit On that follows a level change (#453)", async () => {
    const { actions, sent } = recorder();

    actions.call(
      { action: "light.turn_on", data: { brightness: 100 } },
      "light.lamp",
    );
    await wait(10);
    actions.call({ action: "light.turn_on" }, "light.lamp");
    await wait(10);
    actions.call(
      { action: "light.turn_on", data: { brightness: 200 } },
      "light.lamp",
    );
    await wait(200);

    expect(sent).toContainEqual({ service: "light.turn_on", data: {} });
    expect(sent).toContainEqual({
      service: "light.turn_on",
      data: { brightness: 200 },
    });
  });

  it("keeps an explicit On after an earlier standalone On", async () => {
    const { actions, sent } = recorder();

    actions.call({ action: "light.turn_on" }, "light.lamp");
    await wait(200);
    actions.call(
      { action: "light.turn_on", data: { brightness: 100 } },
      "light.lamp",
    );
    await wait(10);
    actions.call({ action: "light.turn_on" }, "light.lamp");
    await wait(10);
    actions.call(
      { action: "light.turn_on", data: { brightness: 150 } },
      "light.lamp",
    );
    await wait(200);

    expect(sent.filter((c) => JSON.stringify(c.data) === "{}")).toHaveLength(2);
  });

  it("leaves other lights alone", async () => {
    const { actions, sent } = recorder();

    actions.call({ action: "light.turn_on" }, "light.a");
    await wait(10);
    actions.call(
      { action: "light.turn_on", data: { brightness: 25 } },
      "light.b",
    );
    await wait(200);

    expect(sent).toContainEqual({ service: "light.turn_on", data: {} });
    expect(sent).toContainEqual({
      service: "light.turn_on",
      data: { brightness: 25 },
    });
  });

  // script.turn_on with variables starts a second run
  it("does not touch any action but light.turn_on", async () => {
    for (const [action, target] of [
      ["light.toggle", "light.lamp"],
      ["script.turn_on", "script.scene"],
      ["fan.turn_on", "fan.ceiling"],
    ]) {
      const { actions, sent } = recorder();

      actions.call({ action }, target);
      await wait(10);
      actions.call({ action, data: { brightness: 25 } }, target);
      await wait(200);

      expect(sent, action).toHaveLength(2);
    }
  });

  // a slower Flic
  it("keeps an explicit On after a level change that already went out", async () => {
    const { actions, sent } = recorder();

    actions.call(
      { action: "light.turn_on", data: { brightness: 100 } },
      "light.lamp",
    );
    await wait(120);
    actions.call({ action: "light.turn_on" }, "light.lamp");
    await wait(30);
    actions.call(
      { action: "light.turn_on", data: { brightness: 200 } },
      "light.lamp",
    );
    await wait(200);

    expect(sent).toContainEqual({ service: "light.turn_on", data: {} });
  });

  it("never drops an explicit On that shares a buffer", async () => {
    const { actions, sent } = recorder();

    actions.call(
      { action: "light.turn_on", data: { brightness: 100 } },
      "light.lamp",
    );
    await wait(90);
    actions.call({ action: "light.turn_on" }, "light.lamp");
    await wait(20);
    actions.call({ action: "light.turn_on" }, "light.lamp");
    await wait(30);
    actions.call(
      { action: "light.turn_on", data: { brightness: 200 } },
      "light.lamp",
    );
    await wait(200);

    expect(sent).toContainEqual({ service: "light.turn_on", data: {} });
  });

  it("treats an On long after the last level change as a new pair", async () => {
    vi.useFakeTimers();
    try {
      const { actions, sent } = recorder();

      actions.call(
        { action: "light.turn_on", data: { brightness: 254 } },
        "light.lamp",
      );
      await vi.advanceTimersByTimeAsync(5_000);
      actions.call({ action: "light.turn_on" }, "light.lamp");
      await vi.advanceTimersByTimeAsync(37);
      actions.call(
        { action: "light.turn_on", data: { brightness: 25 } },
        "light.lamp",
      );
      await vi.advanceTimersByTimeAsync(500);

      expect(sent).toEqual([
        { service: "light.turn_on", data: { brightness: 254 } },
        { service: "light.turn_on", data: { brightness: 25 } },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  // the first On is inside the window
  it("keeps an explicit On when a later On lands in its buffer past the window", async () => {
    vi.useFakeTimers();
    try {
      const { actions, sent } = recorder();

      actions.call(
        { action: "light.turn_on", data: { brightness: 100 } },
        "light.lamp",
      );
      await vi.advanceTimersByTimeAsync(1_950);
      actions.call({ action: "light.turn_on" }, "light.lamp");
      await vi.advanceTimersByTimeAsync(60);
      actions.call({ action: "light.turn_on" }, "light.lamp");
      await vi.advanceTimersByTimeAsync(30);
      actions.call(
        { action: "light.turn_on", data: { brightness: 200 } },
        "light.lamp",
      );
      await vi.advanceTimersByTimeAsync(500);

      expect(sent).toContainEqual({ service: "light.turn_on", data: {} });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("HomeAssistantActions HA refusals", () => {
  it("sends a refused call once and keeps the breaker closed", async () => {
    const refusal = { code: "service_validation_error", message: "bad" };
    const send = vi.fn(async (): Promise<unknown> => {
      throw refusal;
    });
    const { actions } = makeActions(send, {
      retryAttempts: 3,
      circuitBreakerThreshold: 1,
    });

    await expect(
      actions.callAction("light", "turn_on", {}, { entity_id: "light.a" }),
    ).rejects.toBe(refusal);
    expect(send).toHaveBeenCalledTimes(1);

    send.mockResolvedValueOnce({});
    await expect(
      actions.callAction("light", "turn_on", {}, { entity_id: "light.b" }),
    ).resolves.toEqual({});
  });

  it("does not block the entity for refusals, only for transport failures", async () => {
    let error: unknown = { code: "service_validation_error", message: "bad" };
    const { actions } = makeActions(async () => {
      throw error;
    });

    for (let i = 0; i < 3; i++) {
      actions.call({ action: "light.turn_on" }, "light.lamp");
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    expect(actions.isTargetBlocked("light.lamp")).toBe(false);

    error = new Error("Connection lost");
    for (let i = 0; i < 3; i++) {
      actions.call({ action: "light.turn_on" }, "light.lamp");
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    await vi.waitFor(() =>
      expect(actions.isTargetBlocked("light.lamp")).toBe(true),
    );
  });

  it("a refusal resets the count, only three transport failures in a row block", async () => {
    const transport = new Error("Connection lost");
    const refusal = { code: "service_validation_error", message: "bad" };
    let error: unknown;
    const { actions } = makeActions(async () => {
      throw error;
    });
    const fail = async (e: unknown) => {
      error = e;
      actions.call({ action: "light.turn_on" }, "light.lamp");
      await new Promise((resolve) => setTimeout(resolve, 150));
    };

    await fail(transport);
    await fail(transport);
    await fail(refusal);
    await fail(transport);
    await fail(transport);
    expect(actions.isTargetBlocked("light.lamp")).toBe(false);

    await fail(transport);
    await vi.waitFor(() =>
      expect(actions.isTargetBlocked("light.lamp")).toBe(true),
    );
  });
});

// #547: the thermostat resume sends the mode and the setpoint as two calls.
describe("HomeAssistantActions call order", () => {
  it("sends set_hvac_mode before set_temperature without waiting for it", async () => {
    vi.useFakeTimers();
    try {
      const sent: string[] = [];
      const pending: Array<(value: unknown) => void> = [];
      const { actions } = makeActions(
        (message) =>
          new Promise((resolve) => {
            if (message.type === "call_service") {
              sent.push(`${message.domain}.${message.service}`);
            }
            pending.push(resolve);
          }),
      );

      actions.call(
        { action: "climate.set_hvac_mode", data: { hvac_mode: "heat" } },
        "climate.trv",
      );
      actions.call(
        { action: "climate.set_temperature", data: { temperature: 21 } },
        "climate.trv",
      );
      await vi.advanceTimersByTimeAsync(99);
      expect(sent).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);

      // Same order, but the temperature goes out while the mode call is
      // still unanswered: HA may run both at once.
      expect(sent).toEqual([
        "climate.set_hvac_mode",
        "climate.set_temperature",
      ]);
      for (const resolve of pending) resolve({});
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("HomeAssistantActions lock PIN", () => {
  it("keeps the PIN out of the diagnostic event, hamh_action and the log", async () => {
    vi.useFakeTimers();
    const events: unknown[] = [];
    const unsubscribe = diagnosticEventBus.subscribe((e) => events.push(e));
    try {
      const debug = vi.fn();
      const logger = {
        get: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug }),
      } as unknown as LoggerService;
      const sent: { type: string; [key: string]: unknown }[] = [];
      const client = {
        haRunning: true,
        messageTimeoutMs: 50,
        connection: {
          sendMessagePromise: async (message: {
            type: string;
            [key: string]: unknown;
          }) => {
            sent.push(message);
            return {};
          },
        },
      } as unknown as HomeAssistantClient;
      const actions = new HomeAssistantActions(logger, client, {
        retryAttempts: 1,
      });

      actions.call(
        { action: "lock.unlock", data: { code: "482913" } },
        "lock.front",
      );
      await vi.advanceTimersByTimeAsync(150);

      const call = sent.find((m) => m.type === "call_service");
      expect(call?.service_data).toEqual({ code: "482913" });
      const fired = sent.find((m) => m.type === "fire_event");
      expect(fired).toBeDefined();
      expect(JSON.stringify(fired)).not.toContain("482913");
      expect(events).toHaveLength(1);
      expect(JSON.stringify(events)).not.toContain("482913");
      expect(debug).toHaveBeenCalled();
      expect(JSON.stringify(debug.mock.calls)).not.toContain("482913");
    } finally {
      unsubscribe();
      vi.useRealTimers();
    }
  });
});

describe("HomeAssistantActions error text with a PIN", () => {
  function setup(error: unknown) {
    const lines: unknown[][] = [];
    const log = (...args: unknown[]) => {
      lines.push(args);
    };
    const logger = {
      get: () => ({
        debug: log,
        info: log,
        notice: log,
        warn: log,
        error: log,
      }),
    } as unknown as LoggerService;
    const sent: unknown[] = [];
    const client = {
      haRunning: true,
      isAdmin: true,
      messageTimeoutMs: 50,
      connection: {
        sendMessagePromise: async (message: { type: string }) => {
          sent.push(message);
          if (message.type === "call_service") throw error;
          return {};
        },
      },
    } as unknown as HomeAssistantClient;
    const actions = new HomeAssistantActions(logger, client, {
      retryAttempts: 2,
      retryBaseDelayMs: 1,
    });
    const events: unknown[] = [];
    const unsubscribe = diagnosticEventBus.subscribe((e) => events.push(e));
    const failed: unknown[] = [];
    actions.failed.on((...args) => {
      failed.push(args);
    });
    const output = () => {
      unsubscribe();
      return JSON.stringify({
        lines,
        events,
        failed,
        fired: sent.filter(
          (m) => (m as { type: string }).type === "fire_event",
        ),
      });
    };
    return { actions, lines, output };
  }

  it("keeps a usercode out of every log line of a failed call", async () => {
    const refusal = {
      code: "invalid_format",
      message: "expected digits for data['usercode']. Got '4821'",
    };
    const { actions, output } = setup(refusal);
    await expect(
      actions.callAction(
        "zwave_js",
        "set_lock_usercode",
        { code_slot: 1, usercode: "4821" },
        { entity_id: "lock.front" },
      ),
    ).rejects.toBe(refusal);

    const transport = setup(new Error("usercode 4821 timed out"));
    await expect(
      transport.actions.callAction(
        "zha",
        "set_lock_user_code",
        { code_slot: 1, user_code: 4821 },
        { entity_id: "lock.front" },
      ),
    ).rejects.toThrow("4821");

    for (const text of [output(), transport.output()]) {
      expect(text).toContain("[redacted]");
      expect(text).not.toContain("4821");
    }
  });

  it("keeps an unlock code out of logs and events of a failed call", async () => {
    const { actions, lines, output } = setup(
      new Error("Invalid code 482913 for lock.front"),
    );
    actions.call(
      { action: "lock.unlock", data: { code: "482913" } },
      "lock.front",
    );
    await vi.waitFor(() =>
      expect(JSON.stringify(lines)).toContain("Failed to call action"),
    );
    const text = output();
    expect(text).toContain("lock.unlock");
    expect(text).not.toContain("482913");
  });

  it("keeps the full error text of a call without secrets", async () => {
    const { actions, lines } = setup(new Error("Got '4821' for brightness"));
    await expect(
      actions.callAction(
        "light",
        "turn_on",
        { brightness: 4821 },
        { entity_id: "light.a" },
      ),
    ).rejects.toThrow();
    expect(JSON.stringify(lines)).toContain("Got '4821' for brightness");
  });
});

// #548: HA allows fire_event for admins only, a non-admin token got a WARN
// here and an error in HA for every command.
describe("HomeAssistantActions hamh_action for non-admin users", () => {
  function sut(isAdmin: boolean | undefined) {
    const warn = vi.fn();
    const logger = {
      get: () => ({ info: vi.fn(), warn, error: vi.fn(), debug: vi.fn() }),
    } as unknown as LoggerService;
    const sent: string[] = [];
    const client = {
      isAdmin,
      haRunning: true,
      messageTimeoutMs: 50,
      connection: {
        sendMessagePromise: async (message: { type: string }) => {
          sent.push(message.type);
          if (message.type === "fire_event") throw { message: "Unauthorized" };
          return {};
        },
      },
    } as unknown as HomeAssistantClient;
    const actions = new HomeAssistantActions(logger, client, {
      retryAttempts: 1,
    });
    return { actions, sent, warn };
  }

  it("sends no event and logs no warn when not an admin", async () => {
    vi.useFakeTimers();
    try {
      const { actions, sent, warn } = sut(false);
      actions.fireEvent("hamh_action", {});
      actions.call({ action: "light.turn_off" }, "light.desk");
      await vi.advanceTimersByTimeAsync(150);

      expect(sent).toEqual(["call_service"]);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("still fires when admin or unknown", async () => {
    for (const isAdmin of [true, undefined]) {
      const { actions, sent } = sut(isAdmin);
      actions.fireEvent("hamh_action", {});
      await Promise.resolve();
      expect(sent).toEqual(["fire_event"]);
    }
  });
});

it.each([
  "media_player.volume_up",
  "media_player.media_next_track",
  "button.press",
  "light.toggle",
  "script.turn_on",
])("delivers each repeated %s", async (action) => {
  const calls: unknown[] = [];
  const { actions } = makeActions(async (msg) => {
    if (msg.type === "call_service") calls.push(msg);
    return {};
  });
  for (let i = 0; i < 3; i++) actions.call({ action }, "example.target");
  await vi.waitFor(() => expect(calls).toHaveLength(3));
});
describe("automatic source handoff", () => {
  it("uses the exact successful service context without changing the lock payload", async () => {
    vi.useFakeTimers();
    const sent: Record<string, unknown>[] = [];
    const { actions } = makeActions(async (message) => {
      sent.push(message);
      if (message.type === "call_service")
        return { context: { id: "exact-operation" } };
      if (message.type === "lock_attribution/capabilities")
        return { version: 1, entities: ["lock.front"] };
      return { accepted: true };
    });
    try {
      actions.call(
        {
          action: "lock.unlock",
          source: "Arbitrary Controller",
          data: { code: "123456" },
        },
        "lock.front",
      );
      await vi.advanceTimersByTimeAsync(150);
      expect(sent.find((m) => m.type === "call_service")?.service_data).toEqual(
        { code: "123456" },
      );
      expect(sent.find((m) => m.type === "lock_attribution/report")).toEqual({
        type: "lock_attribution/report",
        version: 1,
        entity_id: "lock.front",
        action: "lock.unlock",
        context_id: "exact-operation",
        source: "Arbitrary Controller",
      });
      actions.call({ action: "lock.lock" }, "lock.front");
      await vi.advanceTimersByTimeAsync(150);
      expect(
        sent.filter((m) => m.type === "lock_attribution/report"),
      ).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
  it("waits for lock confirmation by repeating metadata, never the lock service", async () => {
    vi.useFakeTimers();
    const sent: Record<string, unknown>[] = [];
    let reports = 0;
    const { actions } = makeActions(async (message) => {
      sent.push(message);
      if (message.type === "call_service")
        return { context: { id: "pending-operation" } };
      if (message.type === "lock_attribution/capabilities")
        return { version: 1, entities: ["lock.front"] };
      if (message.type === "lock_attribution/report") {
        reports++;
        return reports < 3
          ? { accepted: false, pending: true }
          : { accepted: true };
      }
      return {};
    });
    try {
      actions.call(
        {
          action: "lock.unlock",
          source: "Arbitrary Controller",
          data: { code: "123456" },
        },
        "lock.front",
      );
      await vi.advanceTimersByTimeAsync(1200);
      expect(
        sent.filter((message) => message.type === "call_service"),
      ).toHaveLength(1);
      const metadata = sent.filter(
        (message) => message.type === "lock_attribution/report",
      );
      expect(metadata).toHaveLength(3);
      expect(
        metadata.every(
          (message) => JSON.stringify(message) === JSON.stringify(metadata[0]),
        ),
      ).toBe(true);
      expect(metadata[0]).toEqual({
        type: "lock_attribution/report",
        version: 1,
        entity_id: "lock.front",
        action: "lock.unlock",
        context_id: "pending-operation",
        source: "Arbitrary Controller",
      });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(
        sent.filter((message) => message.type === "call_service"),
      ).toHaveLength(1);
      expect(
        sent.filter((message) => message.type === "lock_attribution/report"),
      ).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });
  it("does not send attribution after a rejected service call", async () => {
    vi.useFakeTimers();
    const sent: string[] = [];
    const { actions } = makeActions(async (message) => {
      sent.push(message.type);
      if (message.type === "call_service")
        throw { code: "service_validation_error" };
      return {};
    });
    try {
      actions.call(
        { action: "lock.unlock", source: "Controller" },
        "lock.front",
      );
      await vi.advanceTimersByTimeAsync(150);
      expect(sent).not.toContain("lock_attribution/report");
      expect(sent).not.toContain("lock_attribution/capabilities");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("sourced lock debounce", () => {
  it("merges double taps using one retained key and the final complete payload", async () => {
    vi.useFakeTimers();
    const sent: Record<string, unknown>[] = [];
    const { actions } = makeActions(async (message) => {
      sent.push(message);
      if (message.type === "call_service") return { context: { id: "merged" } };
      if (message.type === "lock_attribution/capabilities")
        return { version: 1, entities: ["lock.front"] };
      return { accepted: true };
    });
    try {
      for (let n = 0; n < 20; n++) {
        actions.call(
          { action: "lock.unlock", source: "Earlier", data: { code: "1111" } },
          "lock.front",
        );
        actions.call(
          { action: "lock.unlock", source: "Final", data: { code: "2222" } },
          "lock.front",
        );
        await vi.advanceTimersByTimeAsync(150);
      }
      const calls = sent.filter((m) => m.type === "call_service");
      expect(calls).toHaveLength(20);
      expect(
        calls.every(
          (m) =>
            JSON.stringify(m.service_data) === JSON.stringify({ code: "2222" }),
        ),
      ).toBe(true);
      expect(
        sent
          .filter((m) => m.type === "lock_attribution/report")
          .every((m) => m.source === "Final"),
      ).toBe(true);
      const context = (
        actions as unknown as {
          debounceContext: { debouncers: Map<string, unknown> };
        }
      ).debounceContext;
      expect(context.debouncers.size).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
  it("does not inherit a previous PIN for a later caller", async () => {
    vi.useFakeTimers();
    const sent: Record<string, unknown>[] = [];
    const { actions } = makeActions(async (message) => {
      sent.push(message);
      return {};
    });
    try {
      actions.call(
        { action: "lock.unlock", source: "First", data: { code: "1111" } },
        "lock.front",
      );
      actions.call(
        { action: "lock.unlock", source: "Second", data: { other: true } },
        "lock.front",
      );
      await vi.advanceTimersByTimeAsync(150);
      expect(sent.find((m) => m.type === "call_service")?.service_data).toEqual(
        { other: true },
      );
    } finally {
      vi.useRealTimers();
    }
  });
});
