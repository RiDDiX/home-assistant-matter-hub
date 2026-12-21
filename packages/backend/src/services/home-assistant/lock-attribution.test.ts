import { afterEach, describe, expect, it, vi } from "vitest";
import type { HomeAssistantClient } from "./home-assistant-client.js";
import { LockAttribution } from "./lock-attribution.js";

function setup(entities = ["lock.example"]) {
  const send = vi.fn(
    async (message: { type: string }): Promise<unknown> =>
      message.type === "lock_attribution/capabilities"
        ? { version: 1, entities }
        : { accepted: true },
  );
  const debug = vi.fn();
  const client = {
    connection: { sendMessagePromise: send },
    runningSince: 1,
    messageTimeoutMs: 100,
  };
  return {
    send,
    debug,
    client,
    handoff: new LockAttribution(
      client as unknown as HomeAssistantClient,
      debug,
    ),
  };
}

describe("generic lock attribution", () => {
  it("delivers an arbitrary controller label with exact context and no credential", async () => {
    const { handoff, send } = setup();
    expect(
      await handoff.report(
        "lock.example",
        "lock.unlock",
        "context-A",
        "Other Controller",
      ),
    ).toBe(true);
    expect(send.mock.calls[1][0]).toEqual({
      type: "lock_attribution/report",
      version: 1,
      entity_id: "lock.example",
      action: "lock.unlock",
      context_id: "context-A",
      source: "Other Controller",
    });
    await handoff.report(
      "lock.example",
      "lock.lock",
      "context-B",
      "Another Source",
    );
    expect(
      send.mock.calls.filter(
        ([m]) => m.type === "lock_attribution/capabilities",
      ),
    ).toHaveLength(1);
  });
  it("does not report unsupported entities or actions", async () => {
    const { handoff, send } = setup([]);
    expect(
      await handoff.report("lock.example", "lock.unlock", "ctx", "Controller"),
    ).toBe(false);
    expect(
      await handoff.report(
        "lock.example",
        "light.turn_on",
        "ctx",
        "Controller",
      ),
    ).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("rediscovers after Home Assistant reconnects", async () => {
    const { handoff, client, send } = setup();
    await handoff.report("lock.example", "lock.unlock", "a", "Controller");
    client.runningSince = 2;
    await handoff.report("lock.example", "lock.unlock", "b", "Controller");
    expect(
      send.mock.calls.filter(
        ([m]) => m.type === "lock_attribution/capabilities",
      ),
    ).toHaveLength(2);
  });
  it("does not retry rejected reports", async () => {
    const { handoff, send } = setup();
    send.mockImplementation(async (m) => {
      if (m.type === "lock_attribution/capabilities")
        return { version: 1, entities: ["lock.example"] };
      throw new Error("rejected");
    });
    await expect(
      handoff.report("lock.example", "lock.unlock", "a", "Controller"),
    ).rejects.toThrow("rejected");
    expect(send).toHaveBeenCalledTimes(2);
  });
  it("drops a report when HA reconnects during discovery", async () => {
    const { handoff, client, send } = setup();
    send.mockImplementation(async () => {
      client.runningSince = 2;
      return { version: 1, entities: ["lock.example"] };
    });
    expect(
      await handoff.report("lock.example", "lock.unlock", "old", "Controller"),
    ).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("caches missing receiver support and sends no report", async () => {
    const { handoff, send } = setup();
    send.mockRejectedValue({ code: "unknown_command" });
    expect(
      await handoff.report("lock.example", "lock.unlock", "a", "Controller"),
    ).toBe(false);
    expect(
      await handoff.report("lock.example", "lock.lock", "b", "Controller"),
    ).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("rejects malformed capabilities and invalid sources", async () => {
    const { handoff, send } = setup();
    send.mockResolvedValue({ version: 2, entities: ["lock.example"] });
    expect(
      await handoff.report("lock.example", "lock.unlock", "a", "Controller"),
    ).toBe(false);
    expect(
      await handoff.report("lock.example", "lock.unlock", "b", "bad\nlabel"),
    ).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe("lock attribution support diagnostics", () => {
  it("logs missing capabilities without credential data", async () => {
    const { handoff, send, debug } = setup();
    send.mockRejectedValue({ code: "unknown_command" });
    expect(
      await handoff.report("lock.example", "lock.unlock", "ctx", "Controller"),
    ).toBe(false);
    expect(debug).toHaveBeenCalledWith(
      "Lock attribution capabilities unavailable",
    );
  });
  it("logs an unaccepted report", async () => {
    const { handoff, send, debug } = setup();
    send.mockImplementation(async (message) =>
      message.type === "lock_attribution/capabilities"
        ? { version: 1, entities: ["lock.example"] }
        : { accepted: false },
    );
    expect(
      await handoff.report("lock.example", "lock.unlock", "ctx", "Controller"),
    ).toBe(false);
    expect(debug).toHaveBeenCalledWith(
      "Lock attribution report not accepted for lock.example",
    );
  });
});

describe("pending lock attribution delivery", () => {
  afterEach(() => vi.useRealTimers());

  function pendingSetup() {
    vi.useFakeTimers();
    const state = setup();
    const reports = vi.fn(async () => ({ accepted: false, pending: true }));
    state.send.mockImplementation(async (message) =>
      message.type === "lock_attribution/capabilities"
        ? { version: 1, entities: ["lock.example"] }
        : reports(),
    );
    return { ...state, reports };
  }

  it("retries only metadata for the same context until confirmation", async () => {
    const { handoff, send, reports } = pendingSetup();
    reports.mockResolvedValueOnce({ accepted: false, pending: true });
    reports.mockResolvedValueOnce({ accepted: true, pending: false });
    const result = handoff.report(
      "lock.example",
      "lock.unlock",
      "ctx-A",
      "Any Controller",
    );
    await vi.advanceTimersByTimeAsync(500);
    expect(await result).toBe(true);
    const requests = send.mock.calls.map(([message]) => message);
    expect(requests.map((message) => message.type)).toEqual([
      "lock_attribution/capabilities",
      "lock_attribution/report",
      "lock_attribution/report",
    ]);
    expect(requests[1]).toEqual(requests[2]);
    expect(requests[1]).toMatchObject({
      context_id: "ctx-A",
      source: "Any Controller",
    });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(reports).toHaveBeenCalledTimes(2);
  });

  it("expires the confirmation wait without retrying a physical command", async () => {
    const { handoff, send, reports } = pendingSetup();
    const result = handoff.report(
      "lock.example",
      "lock.unlock",
      "ctx-A",
      "Controller",
    );
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await result).toBe(false);
    expect(reports).toHaveBeenCalledTimes(60);
    expect(
      send.mock.calls.every(([message]) =>
        message.type.startsWith("lock_attribution/"),
      ),
    ).toBe(true);
  });

  it.each([
    "reconnect",
    "replacement",
    "offline",
  ])("abandons pending metadata on %s", async (change) => {
    const { handoff, client, reports } = pendingSetup();
    const result = handoff.report(
      "lock.example",
      "lock.unlock",
      "ctx-A",
      "Controller",
    );
    await vi.advanceTimersByTimeAsync(0);
    if (change === "reconnect") client.runningSince++;
    else if (change === "replacement")
      client.connection = { ...client.connection };
    else Object.assign(client, { haRunning: false });
    await vi.advanceTimersByTimeAsync(500);
    expect(await result).toBe(false);
    expect(reports).toHaveBeenCalledTimes(1);
  });

  it("stops after a transport failure while waiting for confirmation", async () => {
    const { handoff, reports } = pendingSetup();
    reports.mockResolvedValueOnce({ accepted: false, pending: true });
    reports.mockRejectedValueOnce(new Error("timed out"));
    const result = handoff.report(
      "lock.example",
      "lock.unlock",
      "ctx-A",
      "Controller",
    );
    const checked = expect(result).rejects.toThrow("timed out");
    await vi.advanceTimersByTimeAsync(500);
    await checked;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(reports).toHaveBeenCalledTimes(2);
  });

  it("does not attach pending metadata to a subsequent unrelated operation", async () => {
    const { handoff, send, reports } = pendingSetup();
    reports.mockResolvedValueOnce({ accepted: false, pending: true });
    reports.mockResolvedValueOnce({ accepted: true, pending: false });
    reports.mockResolvedValueOnce({ accepted: false, pending: false });
    const first = handoff.report(
      "lock.example",
      "lock.unlock",
      "ctx-A",
      "Controller A",
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(
      await handoff.report(
        "lock.example",
        "lock.lock",
        "ctx-B",
        "Controller B",
      ),
    ).toBe(true);
    await vi.advanceTimersByTimeAsync(500);
    expect(await first).toBe(false);
    const requests = send.mock.calls.filter(
      ([message]) => message.type === "lock_attribution/report",
    );
    expect(requests.map(([message]) => message)).toMatchObject([
      { context_id: "ctx-A", action: "lock.unlock", source: "Controller A" },
      { context_id: "ctx-B", action: "lock.lock", source: "Controller B" },
      { context_id: "ctx-A", action: "lock.unlock", source: "Controller A" },
    ]);
  });
});

describe("connector response compatibility", () => {
  it.each([
    { accepted: true, pending: true },
    { accepted: true, pending: "yes" },
    { accepted: false, pending: "yes" },
    { pending: true },
  ])("does not retry or accept a malformed response %j", async (response) => {
    const { handoff, send } = setup();
    send.mockImplementation(async (message) =>
      message.type === "lock_attribution/capabilities"
        ? { version: 1, entities: ["lock.example"] }
        : response,
    );
    expect(
      await handoff.report(
        "lock.example",
        "lock.unlock",
        "ctx",
        "Custom Controller",
      ),
    ).toBe(false);
    expect(send).toHaveBeenCalledTimes(2);
  });
});
