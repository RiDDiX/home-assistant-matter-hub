import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Environment, Logger, VariableService } from "@matter/general";
import { StorageService } from "@matter/main";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppStorage } from "./app-storage.js";
import {
  EntityIdentityStorage,
  type IdentityRecord,
} from "./entity-identity-storage.js";

let dir: string;
let env: Environment;
let appStorage: AppStorage;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "hamh-identity-"));
  env = new Environment("test", Environment.default);
  env.get(VariableService).set("storage.path", dir);
  appStorage = new AppStorage(env.get(StorageService));
  await appStorage.construction;
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await appStorage.dispose().catch(() => {});
  rmSync(dir, { recursive: true, force: true });
});

const record: IdentityRecord = {
  endpointId: "light_kitchen",
  anchorEntityId: "light.kitchen",
  lastEntityId: "light.kitchen",
  createdAt: "2026-01-01T00:00:00.000Z",
};

describe("EntityIdentityStorage", () => {
  it("round-trips records through a flushed reload (#404)", async () => {
    const storage = new EntityIdentityStorage(appStorage);
    await storage.construction;

    const key = "hue light abc";
    storage.setIdentity("bridge1", key, record);
    await storage.flush();

    const reloaded = new EntityIdentityStorage(appStorage);
    await reloaded.construction;
    expect(reloaded.getIdentity("bridge1", key)).toEqual(record);
  });

  it("retries a failed write without a further change and warns once", async () => {
    const storage = new EntityIdentityStorage(appStorage);
    await storage.construction;
    const warn = vi
      .spyOn(Logger.prototype, "warn")
      .mockImplementation(() => {});
    const set = vi
      .spyOn(
        (storage as unknown as { storage: { set: () => Promise<void> } })
          .storage,
        "set",
      )
      .mockRejectedValueOnce(new Error("disk full"))
      .mockRejectedValueOnce(new Error("disk full"))
      .mockResolvedValue(undefined);
    vi.useFakeTimers();

    storage.setIdentity("bridge1", "k1", record);
    await vi.advanceTimersByTimeAsync(500);
    expect(set).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(set).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(30_000);
    expect(set).toHaveBeenCalledTimes(3);
    expect(set).toHaveBeenLastCalledWith("data", {
      version: 1,
      identities: { bridge1: { k1: record } },
    });

    // clean now: no further retry and nothing left to flush
    await vi.advanceTimersByTimeAsync(60_000);
    await storage.flush();
    expect(set).toHaveBeenCalledTimes(3);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("warns again for a failure after a flush that landed", async () => {
    const storage = new EntityIdentityStorage(appStorage);
    await storage.construction;
    const warn = vi
      .spyOn(Logger.prototype, "warn")
      .mockImplementation(() => {});
    vi.spyOn(
      (storage as unknown as { storage: { set: () => Promise<void> } }).storage,
      "set",
    )
      .mockRejectedValueOnce(new Error("disk full"))
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("disk full"))
      .mockResolvedValue(undefined);
    vi.useFakeTimers();

    storage.setIdentity("bridge1", "k1", record);
    await vi.advanceTimersByTimeAsync(500);
    expect(warn).toHaveBeenCalledTimes(1);
    await storage.flush();

    storage.setIdentity("bridge1", "k2", record);
    await vi.advanceTimersByTimeAsync(500);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("a write in flight at dispose that fails arms no retry", async () => {
    const storage = new EntityIdentityStorage(appStorage);
    await storage.construction;
    vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {});
    let fail!: (e: Error) => void;
    const set = vi
      .spyOn(
        (storage as unknown as { storage: { set: () => Promise<void> } })
          .storage,
        "set",
      )
      .mockImplementationOnce(
        () => new Promise<void>((_, reject) => (fail = reject)),
      )
      .mockResolvedValue(undefined);
    vi.useFakeTimers();

    storage.setIdentity("bridge1", "k1", record);
    await vi.advanceTimersByTimeAsync(500);
    expect(set).toHaveBeenCalledTimes(1);
    const disposing = storage.dispose();
    fail(new Error("disk full"));
    await disposing;

    // the flush in dispose retried once, nothing armed after it
    expect(set).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(set).toHaveBeenCalledTimes(2);
  });

  it("dispose waits for a debounced write in flight and flushes a change made during it", async () => {
    const storage = new EntityIdentityStorage(appStorage);
    await storage.construction;
    let finish!: () => void;
    const set = vi
      .spyOn(
        (storage as unknown as { storage: { set: () => Promise<void> } })
          .storage,
        "set",
      )
      .mockImplementationOnce(
        () => new Promise<void>((resolve) => (finish = resolve)),
      )
      .mockResolvedValue(undefined);
    vi.useFakeTimers();

    storage.setIdentity("bridge1", "k1", record);
    await vi.advanceTimersByTimeAsync(500);
    expect(set).toHaveBeenCalledTimes(1);
    storage.setIdentity("bridge1", "k2", record);
    let done = false;
    const disposing = storage.dispose().then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe(false);
    expect(set).toHaveBeenCalledTimes(1);

    finish();
    await disposing;
    expect(set).toHaveBeenCalledTimes(2);
    expect(set).toHaveBeenLastCalledWith("data", {
      version: 1,
      identities: { bridge1: { k1: record, k2: record } },
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("retries a delete whose flush failed", async () => {
    const storage = new EntityIdentityStorage(appStorage);
    await storage.construction;
    vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {});
    storage.setIdentity("bridge1", "k1", record);
    storage.setIdentity("bridge1", "k2", record);
    await storage.flush();
    const set = vi
      .spyOn(
        (storage as unknown as { storage: { set: () => Promise<void> } })
          .storage,
        "set",
      )
      .mockRejectedValueOnce(new Error("disk full"))
      .mockResolvedValue(undefined);
    vi.useFakeTimers();

    await expect(storage.deleteIdentity("bridge1", "k1")).rejects.toThrow(
      "disk full",
    );
    expect(set).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(set).toHaveBeenCalledTimes(2);
    expect(set).toHaveBeenLastCalledWith("data", {
      version: 1,
      identities: { bridge1: { k2: record } },
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps records scoped per bridge and deletes only the asked bridge", async () => {
    const storage = new EntityIdentityStorage(appStorage);
    await storage.construction;

    storage.setIdentity("bridge1", "k1", record);
    storage.setIdentity("bridge2", "k2", {
      ...record,
      anchorEntityId: "light.other",
    });
    await storage.flush();

    await storage.deleteBridgeIdentities("bridge1");

    expect(storage.getIdentity("bridge1", "k1")).toBeUndefined();
    expect(storage.getIdentity("bridge2", "k2")).toBeDefined();

    const reloaded = new EntityIdentityStorage(appStorage);
    await reloaded.construction;
    expect(reloaded.getIdentity("bridge1", "k1")).toBeUndefined();
    expect(reloaded.getIdentity("bridge2", "k2")).toBeDefined();
  });

  it("deleteIdentity removes exactly one key and leaves the rest (orphan cleanup)", async () => {
    const storage = new EntityIdentityStorage(appStorage);
    await storage.construction;

    storage.setIdentity("bridge1", "k1", record);
    storage.setIdentity("bridge1", "k2", {
      ...record,
      anchorEntityId: "light.other",
    });
    await storage.flush();

    await storage.deleteIdentity("bridge1", "k1");
    expect(storage.getIdentity("bridge1", "k1")).toBeUndefined();
    expect(storage.getIdentity("bridge1", "k2")).toBeDefined();

    const reloaded = new EntityIdentityStorage(appStorage);
    await reloaded.construction;
    expect(reloaded.getIdentity("bridge1", "k1")).toBeUndefined();
    expect(reloaded.getIdentity("bridge1", "k2")).toBeDefined();
  });

  it("missingSince round-trips through a flushed reload", async () => {
    const storage = new EntityIdentityStorage(appStorage);
    await storage.construction;

    storage.setIdentity("bridge1", "k1", record);
    storage.markIdentityMissing("bridge1", "k1", "2026-07-01T00:00:00.000Z");
    await storage.flush();

    const reloaded = new EntityIdentityStorage(appStorage);
    await reloaded.construction;
    expect(reloaded.getIdentity("bridge1", "k1")?.missingSince).toBe(
      "2026-07-01T00:00:00.000Z",
    );
  });

  it("markIdentityMissing keeps the first-seen time, clearIdentityMissing drops it", async () => {
    const storage = new EntityIdentityStorage(appStorage);
    await storage.construction;

    storage.setIdentity("bridge1", "k1", record);
    storage.markIdentityMissing("bridge1", "k1", "2026-07-01T00:00:00.000Z");
    // a later pass must not overwrite the first-seen time
    storage.markIdentityMissing("bridge1", "k1", "2026-07-05T00:00:00.000Z");
    expect(storage.getIdentity("bridge1", "k1")?.missingSince).toBe(
      "2026-07-01T00:00:00.000Z",
    );

    storage.clearIdentityMissing("bridge1", "k1");
    expect(storage.getIdentity("bridge1", "k1")?.missingSince).toBeUndefined();
  });

  it("loads an old record that predates the missingSince field", async () => {
    const ctx = appStorage.createContext("entity-identities");
    const legacy = {
      endpointId: "light_kitchen",
      anchorEntityId: "light.kitchen",
      lastEntityId: "light.kitchen",
    };
    await ctx.set("data", {
      version: 1,
      identities: { bridge1: { k1: legacy } },
      // biome-ignore lint/suspicious/noExplicitAny: raw stored shape
    } as any);

    const storage = new EntityIdentityStorage(appStorage);
    await storage.construction;
    const loaded = storage.getIdentity("bridge1", "k1");
    expect(loaded).toEqual(legacy);
    expect(loaded?.missingSince).toBeUndefined();
  });

  it("passes an older stored version through the self-migrate", async () => {
    // Seed the raw context as if written by a previous version.
    const ctx = appStorage.createContext("entity-identities");
    await ctx.set("data", {
      version: 0,
      identities: { bridge1: { "hue light abc": record } },
      // biome-ignore lint/suspicious/noExplicitAny: raw stored shape
    } as any);

    const storage = new EntityIdentityStorage(appStorage);
    await storage.construction;
    expect(storage.getIdentity("bridge1", "hue light abc")).toEqual(record);

    // Migration should have re-persisted at the current version, so a fresh
    // instance loads the same record without another migrate.
    const reloaded = new EntityIdentityStorage(appStorage);
    await reloaded.construction;
    expect(reloaded.getIdentity("bridge1", "hue light abc")).toEqual(record);
  });

  it("skips a bridge that is not a record object", async () => {
    const ctx = appStorage.createContext("entity-identities");
    await ctx.set("data", {
      version: 1,
      identities: { bridge1: null, bridge2: { k1: record } },
      // biome-ignore lint/suspicious/noExplicitAny: raw stored shape
    } as any);

    const storage = new EntityIdentityStorage(appStorage);
    await storage.construction;
    expect(storage.getBridgeIdentities("bridge1").size).toBe(0);
    expect(storage.getIdentity("bridge2", "k1")).toEqual(record);
  });

  it("skips records without a string endpointId", async () => {
    const ctx = appStorage.createContext("entity-identities");
    await ctx.set("data", {
      version: 1,
      identities: {
        bridge1: {
          k1: record,
          k2: { anchorEntityId: "light.other" },
          k3: { ...record, endpointId: 7 },
          k4: null,
        },
      },
      // biome-ignore lint/suspicious/noExplicitAny: raw stored shape
    } as any);

    const storage = new EntityIdentityStorage(appStorage);
    await storage.construction;
    expect(storage.getIdentity("bridge1", "k1")).toEqual(record);
    expect(storage.getIdentity("bridge1", "k2")).toBeUndefined();
    expect(storage.getIdentity("bridge1", "k3")).toBeUndefined();
    expect(storage.getIdentity("bridge1", "k4")).toBeUndefined();
  });

  it("leaves a file from a newer build alone", async () => {
    const ctx = appStorage.createContext("entity-identities");
    const newer = { version: 2, identities: { bridge1: { k1: record } } };
    // biome-ignore lint/suspicious/noExplicitAny: raw stored shape
    await ctx.set("data", newer as any);

    const storage = new EntityIdentityStorage(appStorage);
    await storage.construction;
    expect(storage.getIdentity("bridge1", "k1")).toEqual(record);
    await storage.dispose();

    expect(await ctx.get("data")).toEqual(newer);
  });

  it("never overwrites a file from a newer build when a record changes", async () => {
    const ctx = appStorage.createContext("entity-identities");
    const newer = {
      version: 2,
      identities: {
        b1: { k1: record, k2: { anchorEntityId: "light.other" } },
        b2: { k: record },
      },
    };
    // biome-ignore lint/suspicious/noExplicitAny: raw stored shape
    await ctx.set("data", newer as any);

    const storage = new EntityIdentityStorage(appStorage);
    await storage.construction;
    storage.setIdentity("b2", "k9", record);
    await storage.flush();
    expect(storage.getIdentity("b2", "k9")).toEqual(record);
    storage.markIdentityMissing("b1", "k1", "2026-07-01T00:00:00.000Z");
    storage.clearIdentityMissing("b1", "k1");
    await storage.deleteIdentity("b1", "k1");
    await storage.deleteBridgeIdentities("b2");
    await storage.dispose();

    expect(await ctx.get("data")).toEqual(newer);
  });

  it("writes unreadable entries back unchanged when a record changes", async () => {
    const ctx = appStorage.createContext("entity-identities");
    const unreadable = { anchorEntityId: "light.other" };
    await ctx.set("data", {
      version: 1,
      identities: { b1: { k1: record, k2: unreadable }, b2: null },
      // biome-ignore lint/suspicious/noExplicitAny: raw stored shape
    } as any);

    const storage = new EntityIdentityStorage(appStorage);
    await storage.construction;
    storage.setIdentity("b1", "k9", record);
    await storage.flush();

    expect(await ctx.get("data")).toEqual({
      version: 1,
      identities: { b1: { k1: record, k2: unreadable, k9: record }, b2: null },
    });
  });

  it("deletes a bridge's unreadable entries with the bridge", async () => {
    const ctx = appStorage.createContext("entity-identities");
    await ctx.set("data", {
      version: 1,
      identities: {
        b1: { k1: record, k2: { anchorEntityId: "light.other" } },
        b2: null,
        b3: { k1: record },
      },
      // biome-ignore lint/suspicious/noExplicitAny: raw stored shape
    } as any);

    const storage = new EntityIdentityStorage(appStorage);
    await storage.construction;
    await storage.deleteBridgeIdentities("b2");
    expect(await ctx.get("data")).toEqual({
      version: 1,
      identities: {
        b1: { k1: record, k2: { anchorEntityId: "light.other" } },
        b3: { k1: record },
      },
    });

    await storage.deleteBridgeIdentities("b1");
    storage.setIdentity("b1", "k9", record);
    await storage.flush();

    expect(await ctx.get("data")).toEqual({
      version: 1,
      identities: { b1: { k9: record }, b3: { k1: record } },
    });
  });

  it("drops the raw copy once a readable record takes its key", async () => {
    const ctx = appStorage.createContext("entity-identities");
    await ctx.set("data", {
      version: 1,
      identities: { b1: { k1: record, k2: { anchorEntityId: "light.other" } } },
      // biome-ignore lint/suspicious/noExplicitAny: raw stored shape
    } as any);

    const storage = new EntityIdentityStorage(appStorage);
    await storage.construction;
    storage.setIdentity("b1", "k2", record);
    await storage.flush();
    await storage.deleteIdentity("b1", "k2");

    expect(await ctx.get("data")).toEqual({
      version: 1,
      identities: { b1: { k1: record } },
    });
  });

  it("stores the records of a restored bridge, the live ones stay until the restart", async () => {
    const ctx = appStorage.createContext("entity-identities");
    const unreadable = { anchorEntityId: "light.other" };
    await ctx.set("data", {
      version: 1,
      identities: {
        b1: { k1: record, k2: unreadable },
        b2: null,
        b3: { k1: record },
      },
      // biome-ignore lint/suspicious/noExplicitAny: raw stored shape
    } as any);

    const storage = new EntityIdentityStorage(appStorage);
    await storage.construction;
    const restored = { ...record, endpointId: "light_old" };
    const backup = { k1: restored, k9: unreadable };
    storage.restoreBridgeIdentities("b1", backup);
    storage.restoreBridgeIdentities("b2", backup);
    // a refresh of the stopped node before the exit
    expect(storage.getIdentity("b1", "k1")).toEqual(record);
    storage.setIdentity("b1", "k1", { ...record, lastEntityId: "light.new" });
    await storage.dispose();

    expect(await ctx.get("data")).toEqual({
      version: 1,
      identities: { b1: backup, b2: backup, b3: { k1: record } },
    });
    const restarted = new EntityIdentityStorage(appStorage);
    await restarted.construction;
    expect([...restarted.getBridgeIdentities("b1")]).toEqual([
      ["k1", restored],
    ]);
  });

  it("stores restored records in the file of a newer build too", async () => {
    const ctx = appStorage.createContext("entity-identities");
    const newer = {
      version: 2,
      identities: { b1: { k1: record }, b2: { k1: record } },
    };
    // biome-ignore lint/suspicious/noExplicitAny: raw stored shape
    await ctx.set("data", newer as any);

    const storage = new EntityIdentityStorage(appStorage);
    await storage.construction;
    const backup = { k1: { ...record, endpointId: "light_old" } };
    storage.restoreBridgeIdentities("b1", backup);
    await storage.dispose();

    expect(await ctx.get("data")).toEqual({
      version: 1,
      identities: { b1: backup, b2: { k1: record } },
    });
  });

  it("deletes restored records with the bridge", async () => {
    const storage = new EntityIdentityStorage(appStorage);
    await storage.construction;
    storage.restoreBridgeIdentities("b1", { k1: record });
    await storage.deleteBridgeIdentities("b1");
    expect(
      await appStorage.createContext("entity-identities").get("data"),
    ).toEqual({ version: 1, identities: {} });
  });

  it("only counts live records as holding an id", async () => {
    const storage = new EntityIdentityStorage(appStorage);
    await storage.construction;
    const id = record.endpointId;
    storage.setIdentity("b1", "gone", {
      ...record,
      missingSince: "2026-01-02T00:00:00.000Z",
    });
    expect(storage.heldByOtherIdentity("b1", id)).toBe(false);

    storage.setIdentity("b1", "live", record);
    expect(storage.heldByOtherIdentity("b1", id)).toBe(true);
    expect(storage.heldByOtherIdentity("b1", "light_other")).toBe(false);
  });
});
