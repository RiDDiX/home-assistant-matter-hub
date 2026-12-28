import { describe, expect, it, vi } from "vitest";
import type { HomeAssistantClient } from "./home-assistant-client.js";
import { LockAttribution } from "./lock-attribution.js";

function setup() {
  const send = vi.fn(
    async (_message: { type: string }): Promise<unknown> => ({
      accepted: true,
    }),
  );
  const debug = vi.fn();
  const client = {
    connection: { sendMessagePromise: send },
    runningSince: 1,
    messageTimeoutMs: 100,
    haRunning: true,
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
    expect(send.mock.calls[0][0]).toEqual({
      type: "lock_attribution/report",
      version: 1,
      entity_id: "lock.example",
      action: "lock.unlock",
      context_id: "context-A",
      source: "Other Controller",
    });
  });
  it("does not report unsupported actions or invalid sources", async () => {
    const { handoff, send } = setup();
    expect(
      await handoff.report(
        "lock.example",
        "light.turn_on",
        "ctx",
        "Controller",
      ),
    ).toBe(false);
    expect(
      await handoff.report("lock.example", "lock.unlock", "ctx", "bad\nlabel"),
    ).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });
  it("does not retry rejected reports", async () => {
    const { handoff, send } = setup();
    send.mockRejectedValue(new Error("rejected"));
    await expect(
      handoff.report("lock.example", "lock.unlock", "a", "Controller"),
    ).rejects.toThrow("rejected");
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("drops a report when HA reconnects before delivery", async () => {
    const { handoff, client, send } = setup();
    client.runningSince = 2;
    const original = client.connection;
    send.mockImplementation(async () => {
      client.connection = { ...original };
      return { accepted: true };
    });
    expect(
      await handoff.report("lock.example", "lock.unlock", "old", "Controller"),
    ).toBe(false);
  });
  it("ignores a missing receiver without affecting later lock control", async () => {
    const { handoff, send, debug } = setup();
    send.mockRejectedValue({ code: "unknown_command" });
    expect(
      await handoff.report("lock.example", "lock.unlock", "a", "Controller"),
    ).toBe(false);
    expect(debug).toHaveBeenCalledWith("Lock attribution receiver unavailable");
  });
});

describe("lock attribution support diagnostics", () => {
  it("logs an unaccepted report", async () => {
    const { handoff, send, debug } = setup();
    send.mockResolvedValue({ accepted: false });
    expect(
      await handoff.report("lock.example", "lock.unlock", "ctx", "Controller"),
    ).toBe(false);
    expect(debug).toHaveBeenCalledWith(
      "Lock attribution report not accepted for lock.example",
    );
  });
});
