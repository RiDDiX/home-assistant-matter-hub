import {
  type Connection,
  ERR_CONNECTION_LOST,
} from "home-assistant-js-websocket";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  HA_MESSAGE_TIMEOUT_MS,
  haErrorText,
  sendHaMessage,
} from "./send-ha-message.js";

type FakeConnection = Pick<Connection, "sendMessagePromise">;

function fakeConnection(impl: Connection["sendMessagePromise"]): Connection {
  return { sendMessagePromise: impl } as FakeConnection as Connection;
}

describe("sendHaMessage", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("resolves with the value returned by the connection", async () => {
    const conn = fakeConnection(vi.fn().mockResolvedValue({ ok: true }));
    await expect(
      sendHaMessage<{ ok: boolean }>(conn, { type: "ping" }),
    ).resolves.toEqual({ ok: true });
  });

  it("passes the message object straight through", async () => {
    const spy = vi.fn().mockResolvedValue([]);
    const conn = fakeConnection(spy);
    await sendHaMessage(conn, { type: "config/entity_registry/list" });
    expect(spy).toHaveBeenCalledWith({ type: "config/entity_registry/list" });
  });

  it("propagates rejections from the underlying call", async () => {
    const conn = fakeConnection(
      vi.fn().mockRejectedValue(new Error("ERR_CONNECTION_LOST")),
    );
    await expect(sendHaMessage(conn, { type: "ping" })).rejects.toThrow(
      "ERR_CONNECTION_LOST",
    );
  });

  it("turns the bare number of an offline send into a readable error", async () => {
    const conn = fakeConnection(vi.fn().mockRejectedValue(ERR_CONNECTION_LOST));
    await expect(sendHaMessage(conn, { type: "ping" })).rejects.toThrow(
      "Connection lost",
    );
  });

  it("leaves an HA refusal as it is", async () => {
    const refusal = { code: "unauthorized", message: "Unauthorized" };
    const conn = fakeConnection(vi.fn().mockRejectedValue(refusal));
    await expect(sendHaMessage(conn, { type: "ping" })).rejects.toBe(refusal);
  });

  it("rejects with a typed timeout error when the call never resolves", async () => {
    const conn = fakeConnection(
      vi.fn().mockImplementation(() => new Promise(() => {})),
    );
    await expect(
      sendHaMessage(conn, { type: "slow/thing" }, 30),
    ).rejects.toThrow("HA message 'slow/thing' timed out after 30ms");
  });

  it("clears the timer when the call resolves in time", async () => {
    const clearSpy = vi.spyOn(globalThis, "clearTimeout");
    const conn = fakeConnection(vi.fn().mockResolvedValue("fast"));
    await sendHaMessage(conn, { type: "fast/thing" }, 50);
    expect(clearSpy).toHaveBeenCalled();
    clearSpy.mockRestore();
  });

  it("clears the timer when the call rejects in time", async () => {
    const clearSpy = vi.spyOn(globalThis, "clearTimeout");
    const conn = fakeConnection(vi.fn().mockRejectedValue(new Error("nope")));
    await expect(sendHaMessage(conn, { type: "bad" }, 50)).rejects.toThrow(
      "nope",
    );
    expect(clearSpy).toHaveBeenCalled();
    clearSpy.mockRestore();
  });

  it("rejects and leaves no timer when the call throws synchronously", async () => {
    vi.useFakeTimers();
    const conn = fakeConnection(
      vi.fn().mockImplementation(() => {
        throw new Error("socket gone");
      }),
    );
    await expect(sendHaMessage(conn, { type: "ping" }, 50)).rejects.toThrow(
      "socket gone",
    );
    expect(vi.getTimerCount()).toBe(0);
  });

  it("exposes a 60s default timeout", () => {
    expect(HA_MESSAGE_TIMEOUT_MS).toBe(60_000);
  });
});

describe("haErrorText", () => {
  it("names the library's error numbers and passes everything else on", () => {
    expect([1, 2, 3, 4, 5].map(haErrorText)).toEqual([
      "Cannot connect",
      "Invalid authentication credentials",
      "Connection lost",
      "Home Assistant URL required",
      "Cannot connect from https to http",
    ]);
    expect(haErrorText(new Error("bad request"))).toBe("bad request");
    expect(haErrorText("nope")).toBe("nope");
    expect(haErrorText({ code: "unauthorized", message: "Unauthorized" })).toBe(
      "Unauthorized",
    );
    // what the library rejects a command in flight with when the socket drops
    expect(
      haErrorText({
        type: "result",
        success: false,
        error: { code: ERR_CONNECTION_LOST, message: "Connection lost" },
      }),
    ).toBe("Connection lost");
    expect([null, undefined, {}, { error: null }, 99].map(haErrorText)).toEqual(
      ["null", "undefined", "[object Object]", "[object Object]", "99"],
    );
  });
});
