import type {
  Connection,
  HassEntities,
  HassEntity,
} from "home-assistant-js-websocket";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HA_RUNNING_EVENT } from "../home-assistant-client.js";
import { diffEntityRefs, subscribeEntities } from "./subscribe-entities.js";

function entity(state: string): HassEntity {
  return { entity_id: "x", state, attributes: {} } as HassEntity;
}

describe("diffEntityRefs", () => {
  it("returns null on the first emit so everything is processed", () => {
    const next: HassEntities = { "light.a": entity("on") };
    expect(diffEntityRefs(undefined, next)).toBeNull();
  });

  it("ignores entities whose object ref is unchanged", () => {
    const shared = entity("on");
    const prev: HassEntities = { "light.a": shared, "light.b": entity("off") };
    const next: HassEntities = { "light.a": shared, "light.b": entity("on") };
    const changed = diffEntityRefs(prev, next);
    expect(changed).not.toBeNull();
    expect(changed?.has("light.a")).toBe(false);
    expect(changed?.has("light.b")).toBe(true);
  });

  it("flags added and removed entities", () => {
    const keep = entity("on");
    const prev: HassEntities = { "light.a": keep, "light.gone": entity("on") };
    const next: HassEntities = { "light.a": keep, "light.new": entity("on") };
    const changed = diffEntityRefs(prev, next);
    expect(changed?.has("light.a")).toBe(false);
    expect(changed?.has("light.new")).toBe(true);
    expect(changed?.has("light.gone")).toBe(true);
  });
});

// HA lists every entity it has after a resubscribe, but never names one that
// vanished while the connection was down.
describe("subscribeEntities across a reconnect", () => {
  const ids = ["light.a", "light.b", "light.c"];
  let listeners: Map<string, Set<() => void>>;
  let send: (event: object) => void;
  let unsubscribeMessage: ReturnType<typeof vi.fn>;
  let conn: Connection;
  let onChange: ReturnType<
    typeof vi.fn<
      (state: HassEntities, changed: ReadonlySet<string> | null) => void
    >
  >;
  let unsubscribe: () => void;

  const fire = (event: string) => {
    for (const listener of [...(listeners.get(event) ?? [])]) listener();
  };
  const list = (...entityIds: string[]) =>
    send({
      a: Object.fromEntries(
        entityIds.map((id) => [id, { s: "on", a: {}, c: "ctx", lc: 1 }]),
      ),
    });
  const lastState = () => Object.keys(onChange.mock.lastCall![0]);
  const lastChanged = () => onChange.mock.lastCall![1];

  beforeEach(async () => {
    vi.useFakeTimers();
    listeners = new Map();
    unsubscribeMessage = vi.fn(async () => {});
    conn = {
      haVersion: "2026.12.0",
      connected: true,
      subscribeMessage: vi.fn(async (callback: typeof send) => {
        send = callback;
        return unsubscribeMessage;
      }),
      addEventListener: (event: string, cb: () => void) => {
        listeners.set(event, (listeners.get(event) ?? new Set()).add(cb));
      },
      removeEventListener: (event: string, cb: () => void) => {
        listeners.get(event)?.delete(cb);
      },
    } as unknown as Connection;
    onChange = vi.fn();
    unsubscribe = subscribeEntities(conn, onChange, ids);
    await vi.advanceTimersByTimeAsync(0);
    list(...ids);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("names nothing on a new subscription and only the touched id on live events", () => {
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(lastState()).toEqual(ids);
    expect(lastChanged()).toBeNull();

    send({ c: { "light.a": { "+": { s: "off" } } } });
    expect(onChange.mock.lastCall![0]["light.a"].state).toBe("off");
    expect(lastChanged()).toEqual(new Set(["light.a"]));

    list("light.a");
    expect(lastState()).toEqual(ids);
    expect(lastChanged()).toEqual(new Set(["light.a"]));

    send({ r: ["light.b"] });
    vi.advanceTimersByTime(5_000);
    expect(lastState()).toEqual(["light.a", "light.c"]);
    expect(lastChanged()).toEqual(new Set(["light.b"]));
  });

  it("keeps an entity that a reload removes and adds right back", () => {
    onChange.mockClear();
    send({ r: ["light.a", "light.b"] });
    vi.advanceTimersByTime(4_000);
    expect(onChange).not.toHaveBeenCalled();

    list("light.a");
    expect(lastState()).toEqual(ids);
    vi.advanceTimersByTime(10_000);
    expect(lastState()).toEqual(["light.a", "light.c"]);
    expect(lastChanged()).toEqual(new Set(["light.b"]));
  });

  it("leaves a removal to the new list after a reconnect", () => {
    send({ r: ["light.a", "light.b"] });
    fire("ready");
    list("light.a", "light.c");
    vi.advanceTimersByTime(10_000);
    expect(lastState()).toEqual(ids);

    fire(HA_RUNNING_EVENT);
    expect(lastState()).toEqual(["light.a", "light.c"]);
  });

  it("drops an id that vanished while HA kept running and names it", () => {
    fire("disconnected");
    fire("ready");
    list("light.a", "light.c");
    fire(HA_RUNNING_EVENT);

    expect(lastState()).toEqual(["light.a", "light.c"]);
    expect(lastChanged()).toEqual(new Set(["light.b"]));
  });

  it("keeps everything while HA starts, then drops only what is still absent", () => {
    fire("disconnected");
    fire("ready");
    list("light.a");
    expect(lastState()).toEqual(ids);
    expect(lastChanged()).toEqual(new Set(["light.a"]));

    // loaded late
    list("light.b");
    expect(lastState()).toEqual(ids);

    fire(HA_RUNNING_EVENT);
    expect(lastState()).toEqual(["light.a", "light.b"]);
    expect(lastChanged()).toEqual(new Set(["light.c"]));
  });

  it("starts over when the connection drops again before HA runs", () => {
    fire("ready");
    list("light.a");
    fire("ready");
    list(...ids);
    onChange.mockClear();
    fire(HA_RUNNING_EVENT);

    expect(onChange).not.toHaveBeenCalled();
  });

  it("drops a vanished id as soon as the list arrives when HA already runs", () => {
    onChange.mockClear();
    fire("ready");
    fire(HA_RUNNING_EVENT);
    expect(onChange).not.toHaveBeenCalled();

    list("light.a", "light.c");
    expect(lastState()).toEqual(["light.a", "light.c"]);
    expect(lastChanged()).toEqual(new Set(["light.b"]));
  });

  it("does not reuse the running state of an earlier connection", () => {
    fire("ready");
    fire(HA_RUNNING_EVENT);
    list(...ids);

    // HA restarts
    fire("ready");
    list("light.a");
    expect(lastState()).toEqual(ids);

    list("light.b");
    fire(HA_RUNNING_EVENT);
    expect(lastState()).toEqual(["light.a", "light.b"]);
    expect(lastChanged()).toEqual(new Set(["light.c"]));
  });

  it("removes its listeners on unsubscribe", async () => {
    expect(listeners.get("ready")?.size).toBe(1);
    expect(listeners.get(HA_RUNNING_EVENT)?.size).toBe(1);

    unsubscribe();
    await vi.advanceTimersByTimeAsync(1_000);
    send({ r: ["light.a"] });
    // the library keeps the subscription for another 5 s
    await vi.advanceTimersByTimeAsync(4_000);
    expect(vi.getTimerCount()).toBe(0);

    expect(unsubscribeMessage).toHaveBeenCalledTimes(1);
    expect(listeners.get("ready")?.size).toBe(0);
    expect(listeners.get(HA_RUNNING_EVENT)?.size).toBe(0);
  });
});
