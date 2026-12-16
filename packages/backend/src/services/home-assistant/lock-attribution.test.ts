import { describe, expect, it, vi } from "vitest";
import type { HomeAssistantClient } from "./home-assistant-client.js";
import { LockAttribution } from "./lock-attribution.js";

function setup(entities = ["lock.example"]) {
  const send = vi.fn(async (message: { type: string }) =>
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
