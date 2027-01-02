import { describe, expect, it } from "vitest";
import type { AppStorage } from "./app-storage.js";
import { LockCredentialStorage } from "./lock-credential-storage.js";

// A file version this build does not know used to send load() into the v1
// migration, which ignored it, so nothing loaded and the next write persisted
// an empty set over the PINs.
function storageWith(data: unknown) {
  const written: unknown[] = [];
  const appStorage = {
    createContext: () => ({
      get: async () => data,
      set: async (_key: string, value: unknown) => {
        written.push(value);
      },
    }),
  } as unknown as AppStorage;
  return { appStorage, written };
}

async function load(data: unknown) {
  const { appStorage, written } = storageWith(data);
  const storage = new LockCredentialStorage(appStorage);
  await storage.construction;
  return { storage, written };
}

const hashed = {
  entityId: "lock.front",
  pinCodeHash: "aa",
  pinCodeSalt: "bb",
  enabled: true,
  createdAt: 1,
  updatedAt: 1,
};

describe("LockCredentialStorage.load", () => {
  it("keeps readable records from a newer file version", async () => {
    const { storage } = await load({ version: 99, credentials: [hashed] });
    expect(storage.getCredential("lock.front")).toBeDefined();
  });

  it("survives a half migrated v1 file", async () => {
    const { storage } = await load({
      version: 1,
      credentials: [
        hashed,
        { entityId: "lock.side", pinCode: "1234", enabled: true },
        { entityId: "lock.broken", enabled: true },
      ],
    });
    expect(storage.getCredential("lock.front")).toBeDefined();
    expect(storage.getCredential("lock.side")?.pinCodeHash).toBeTruthy();
    expect(storage.getCredential("lock.broken")).toBeUndefined();
  });

  it("ignores a file without a credential list", async () => {
    const { storage } = await load({ version: 2, credentials: null });
    expect(storage.getAllCredentials()).toEqual([]);
  });
});

describe("LockCredentialStorage.changed", () => {
  it("announces the entity whose credential moved", async () => {
    const { storage } = await load({ version: 2, credentials: [] });
    const seen: string[] = [];
    storage.changed.on((entityId) => {
      seen.push(entityId);
    });

    await storage.setCredential({ entityId: "lock.front", pinCode: "1234" });
    await storage.deleteCredential("lock.front");

    expect(seen).toEqual(["lock.front", "lock.front"]);
  });
});

describe("LockCredentialStorage.setCredential", () => {
  it("clears the name on an empty one and keeps it when left out", async () => {
    const { storage } = await load({ version: 2, credentials: [] });
    await storage.setCredential({
      entityId: "lock.front",
      pinCode: "1234",
      name: "Guest",
    });

    await storage.setCredential({ entityId: "lock.front", pinCode: "5678" });
    expect(storage.getCredential("lock.front")?.name).toBe("Guest");

    await storage.setCredential({
      entityId: "lock.front",
      pinCode: "5678",
      name: " ",
    });
    expect(storage.getCredential("lock.front")?.name).toBeUndefined();
  });

  it("keeps a disabled credential disabled unless the request says otherwise", async () => {
    const { storage } = await load({
      version: 2,
      credentials: [{ ...hashed, enabled: false }],
    });

    await storage.setCredential({ entityId: "lock.front", pinCode: "5678" });
    expect(storage.getCredential("lock.front")?.enabled).toBe(false);
  });

  it("enables the first PIN on a slot SetUser created", async () => {
    const { storage } = await load({ version: 2, credentials: [] });
    await storage.setUser({ entityId: "lock.front", userName: "Guest" });
    expect(storage.getCredential("lock.front")?.enabled).toBe(false);

    await storage.setCredential({ entityId: "lock.front", pinCode: "5678" });
    expect(storage.hasCredential("lock.front")).toBe(true);
  });

  it("gives a first PIN a credential index no other user holds", async () => {
    const { storage } = await load({ version: 3, credentials: [] });
    await storage.setUser({ entityId: "lock.front" });
    await storage.setCredential(
      { entityId: "lock.front", pinCode: "2222", credentialIndex: 1 },
      2,
    );
    await storage.setCredential({ entityId: "lock.front", pinCode: "1111" });
    const indexOf = (slot: number) =>
      storage.getCredential("lock.front", slot)?.credentialIndex ?? slot;
    expect(indexOf(1)).not.toBe(indexOf(2));
    expect(await storage.verifyPin("lock.front", "1111")).toBeDefined();
    expect(await storage.verifyPin("lock.front", "2222")).toBeDefined();
  });
});

describe("LockCredentialStorage slots", () => {
  it("restores and verifies seven separate PINs", async () => {
    const entityId = "lock.front";
    const { storage, written } = await load({ version: 2, credentials: [] });
    const slots = [1, 2, 3, 4, 5, 6, 7];
    for (const slot of slots) {
      await storage.setCredential(
        { entityId, pinCode: String(4100 + slot) },
        slot,
      );
    }
    const reloaded = await load(written.at(-1));
    expect(reloaded.storage.getSlots(entityId)).toEqual(slots);
    for (const slot of slots) {
      expect(
        await reloaded.storage.verifyPin(entityId, String(4100 + slot)),
      ).toBe(slot);
    }
    expect(await reloaded.storage.verifyPin(entityId, "4099")).toBeUndefined();
  }, 20000);

  it("preserves an existing slot through save, reload, and removal of slot 2", async () => {
    const entityId = "lock.front";
    const legacy = await load({ version: 2, credentials: [] });
    await legacy.storage.setCredential({ entityId, pinCode: "1234" });
    const firstSlot = legacy.storage.getCredential(entityId);
    const { storage, written } = await load({
      version: 2,
      credentials: [firstSlot],
    });
    await storage.setCredential({ entityId, pinCode: "5678" }, 2);
    const reloaded = await load(written.at(-1));
    expect(reloaded.storage.getSlots(entityId)).toEqual([1, 2]);
    expect(await reloaded.storage.verifyPin(entityId, "1234")).toBeDefined();
    expect(await reloaded.storage.verifyPin(entityId, "5678")).toBeDefined();
    await reloaded.storage.deleteCredential(entityId, 2);
    expect(await reloaded.storage.verifyPin(entityId, "1234")).toBeDefined();
    expect(await reloaded.storage.verifyPin(entityId, "5678")).toBeUndefined();
  });
});

describe("LockCredentialStorage slot bounds", () => {
  it("skips records with an invalid slot or credential index", async () => {
    const { storage } = await load({
      version: 3,
      credentials: [
        hashed,
        { ...hashed, slot: 0 },
        { ...hashed, slot: 2.5 },
        { ...hashed, slot: "3" },
        { ...hashed, slot: null },
        { ...hashed, slot: 4, credentialIndex: 0 },
        { ...hashed, slot: 5, credentialIndex: 7 },
        { ...hashed, slot: 11 },
        { ...hashed, slot: 6, credentialIndex: 11 },
      ],
    });
    expect(storage.getSlots("lock.front")).toEqual([1, 5]);
    expect(storage.getCredential("lock.front", 5)?.credentialIndex).toBe(7);
  });

  it("writes slot 1 after the other slots of a lock", async () => {
    const { storage, written } = await load({ version: 3, credentials: [] });
    await storage.setCredential({ entityId: "lock.front", pinCode: "1111" });
    await storage.setCredential({ entityId: "lock.front", pinCode: "2222" }, 2);
    await storage.setCredential({ entityId: "lock.side", pinCode: "3333" }, 3);
    const persisted = written.at(-1) as {
      credentials: { entityId: string; slot?: number }[];
    };
    // A build before multiple slots keeps the last record per entity.
    const oldLoader = new Map(
      persisted.credentials.map((record) => [record.entityId, record]),
    );
    expect(oldLoader.get("lock.front")?.slot).toBeUndefined();
  });

  it("toggles one slot and still matches disabled ones", async () => {
    const { storage } = await load({ version: 3, credentials: [] });
    await storage.setCredential({ entityId: "lock.front", pinCode: "1111" });
    await storage.setCredential({ entityId: "lock.front", pinCode: "2222" }, 2);
    await storage.toggleEnabled("lock.front", false, 2);
    expect(storage.getCredential("lock.front")?.enabled).toBe(true);
    expect(await storage.verifyPin("lock.front", "2222")).toBeUndefined();
    expect(await storage.matchingSlots("lock.front", "2222")).toEqual([2]);
  });

  it("runs exclusive calls one after the other, past a failure", async () => {
    const { storage } = await load({ version: 3, credentials: [] });
    const order: string[] = [];
    const slow = storage.exclusive("lock.front", async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      order.push("slow");
      throw new Error("boom");
    });
    const fast = storage.exclusive("lock.front", async () => {
      order.push("fast");
    });
    await expect(slow).rejects.toThrow("boom");
    await fast;
    expect(order).toEqual(["slow", "fast"]);
  });

  it("persists the newest state when two locks save at once", async () => {
    const written: { credentials: { entityId: string }[] }[] = [];
    let calls = 0;
    let fail = false;
    const storage = new LockCredentialStorage({
      createContext: () => ({
        get: async () => ({ version: 3, credentials: [] }),
        set: async (_key: string, value: never) => {
          if (fail) throw new Error("disk full");
          // The first write finishes after the second.
          if (++calls === 1) await new Promise((r) => setTimeout(r, 30));
          written.push(value);
        },
      }),
    } as unknown as AppStorage);
    await storage.construction;

    await Promise.all([
      storage.setCredential({ entityId: "lock.front", pinCode: "1111" }),
      storage.setCredential({ entityId: "lock.side", pinCode: "2222" }),
    ]);
    const last = () =>
      written
        .at(-1)
        ?.credentials.map((c) => c.entityId)
        .sort();
    expect(last()).toEqual(["lock.front", "lock.side"]);

    fail = true;
    await expect(storage.deleteCredential("lock.side")).rejects.toThrow();
    fail = false;
    await storage.deleteCredential("lock.front");
    expect(last()).toEqual(["lock.side"]);
  });
});

describe("LockCredentialStorage.deleteCredential", () => {
  it("skips a missing slot and keeps the entry when the write fails", async () => {
    const written: unknown[] = [];
    let fail = false;
    const storage = new LockCredentialStorage({
      createContext: () => ({
        get: async () => ({ version: 3, credentials: [hashed] }),
        set: async (_key: string, value: unknown) => {
          if (fail) throw new Error("disk full");
          written.push(value);
        },
      }),
    } as unknown as AppStorage);
    await storage.construction;
    const seen: string[] = [];
    storage.changed.on((entityId) => {
      seen.push(entityId);
    });

    await storage.deleteCredential("lock.front", 2);
    expect(written).toEqual([]);
    expect(seen).toEqual([]);

    fail = true;
    await expect(storage.deleteCredential("lock.front")).rejects.toThrow(
      "disk full",
    );
    await expect(
      storage.setCredential({ entityId: "lock.front", pinCode: "9876" }),
    ).rejects.toThrow("disk full");
    await expect(
      storage.setUser({ entityId: "lock.front", userName: "New" }),
    ).rejects.toThrow("disk full");
    await expect(
      storage.toggleEnabled("lock.front", !hashed.enabled),
    ).rejects.toThrow("disk full");
    expect(storage.getCredential("lock.front")).toEqual(hashed);
    expect(seen).toEqual([]);
  });
});

describe("LockCredentialStorage.followRenames", () => {
  const registry = (...locks: [entityId: string, key: string][]) =>
    new Map(locks);
  const record = (entityId: string, name: string, registryKey?: string) => ({
    ...hashed,
    entityId,
    name,
    registryKey,
  });
  const places = (storage: LockCredentialStorage) =>
    storage
      .getAllCredentials()
      .map((c) => `${c.entityId}:${c.slot ?? 1} ${c.name}`)
      .sort();
  const changesOf = (storage: LockCredentialStorage) => {
    const seen: string[] = [];
    storage.changed.on((entityId) => {
      seen.push(entityId);
    });
    return seen;
  };

  it("gives a renamed lock every PIN", async () => {
    const { storage, written } = await load({ version: 3, credentials: [] });
    await storage.followRenames(registry(["lock.front", "a"]));
    await storage.setCredential({ entityId: "lock.front", pinCode: "1111" });
    await storage.setCredential({ entityId: "lock.front", pinCode: "2222" }, 2);
    const seen = changesOf(storage);

    await storage.followRenames(registry(["lock.front_door", "a"]));

    const reloaded = await load(written.at(-1));
    for (const current of [storage, reloaded.storage]) {
      expect(current.hasCredential("lock.front_door")).toBe(true);
      expect(await current.verifyPin("lock.front_door", "1111")).toBe(1);
      expect(await current.verifyPin("lock.front_door", "2222")).toBe(2);
    }
    expect(seen).toEqual(["lock.front", "lock.front_door"]);
  });

  it.each([
    ["in the same reload", []],
    ["later", [registry(["lock.old", "a"])]],
  ])("still asks for a PIN when a new lock takes the entity_id %s", async (_, before) => {
    const { storage } = await load({
      version: 3,
      credentials: [record("lock.front", "a1", "a")],
    });
    for (const keys of before) await storage.followRenames(keys);
    await storage.followRenames(
      registry(["lock.old", "a"], ["lock.front", "new"]),
    );
    expect(places(storage)).toEqual(["lock.front:1 a1", "lock.old:1 a1"]);

    // from here on each lock has its own
    await storage.followRenames(
      registry(["lock.old", "a"], ["lock.back", "new"]),
    );
    await storage.toggleEnabled("lock.back", false);
    expect(storage.hasCredential("lock.back")).toBe(false);
    expect(storage.hasCredential("lock.old")).toBe(true);
  });

  it("does not bring back what was changed after the rename", async () => {
    const { storage } = await load({
      version: 3,
      credentials: [
        record("lock.front", "a1", "a"),
        { ...record("lock.front", "a2", "a"), slot: 2 },
      ],
    });
    const renamed = registry(["lock.front_door", "a"]);
    await storage.followRenames(renamed);
    await storage.deleteCredential("lock.front_door", 2);
    await storage.followRenames(renamed);
    expect(storage.getSlots("lock.front_door")).toEqual([1]);

    await storage.followRenames(registry(["lock.front", "a"]));
    expect(storage.getSlots("lock.front")).toEqual([1]);
  });

  it("follows a record of an older version once it knows its lock", async () => {
    const old = await load({
      version: 3,
      credentials: [hashed, { ...hashed, slot: 2 }],
    });
    const seen = changesOf(old.storage);
    await old.storage.followRenames(registry(["lock.front", "a"]));
    expect(seen).toEqual([]);

    const { storage } = await load(old.written.at(-1));
    await storage.followRenames(registry(["lock.front_door", "a"]));
    expect(storage.getSlots("lock.front_door")).toEqual([1, 2]);
  });

  it("keeps the key of a lock whose PIN changes before the registry loaded", async () => {
    const { storage } = await load({
      version: 3,
      credentials: [{ ...hashed, registryKey: "a" }],
    });
    await storage.setCredential({ entityId: "lock.front", pinCode: "2222" }, 2);
    await storage.setCredential({ entityId: "lock.front", pinCode: "1111" });
    await storage.deleteCredential("lock.front");
    await storage.followRenames(registry(["lock.front_door", "a"]));
    expect(storage.getSlots("lock.front_door")).toEqual([2]);
  });

  it("swaps the PINs of two locks that swapped entity_ids", async () => {
    const { storage } = await load({
      version: 3,
      credentials: [
        record("lock.front", "a1", "a"),
        { ...record("lock.front", "a2", "a"), slot: 2 },
        record("lock.back", "b1", "b"),
      ],
    });
    const seen = changesOf(storage);
    await storage.followRenames(
      registry(["lock.front", "b"], ["lock.back", "a"]),
    );
    expect(places(storage)).toEqual([
      "lock.back:1 a1",
      "lock.back:2 a2",
      "lock.front:1 b1",
    ]);
    expect(seen.sort()).toEqual(["lock.back", "lock.front"]);
  });

  it("takes along a change that was still waiting to be stored", async () => {
    const { storage } = await load({
      version: 3,
      credentials: [
        record("lock.front", "a1", "a"),
        record("lock.back", "b1", "b"),
      ],
    });
    await Promise.all([
      storage.toggleEnabled("lock.front", false),
      storage.followRenames(registry(["lock.front", "b"], ["lock.back", "a"])),
    ]);
    expect(places(storage)).toEqual(["lock.back:1 a1", "lock.front:1 b1"]);
    expect(storage.hasCredential("lock.back")).toBe(false);
  });

  it.each([
    ["of an earlier rename", ""],
    ["of a removed lock", "old"],
  ])("replaces leftover PINs %s at the new entity_id", async (_, key) => {
    const { storage } = await load({
      version: 3,
      credentials: [
        record("lock.front", "a1", "a"),
        record("lock.back", "old1", key),
        { ...record("lock.back", "old2", key), slot: 2 },
      ],
    });
    await storage.followRenames(registry(["lock.back", "a"]));
    expect(places(storage)).toEqual(["lock.back:1 a1", "lock.front:1 a1"]);
  });

  it.each([
    ["a PIN", {}],
    ["a switched off PIN", { enabled: false, disabled: true }],
    ["a user without a PIN", { pinCodeHash: "", enabled: false }],
  ])("keeps a PIN that was set for the new entity_id before the rename was seen, not %s", async (_, old) => {
    const { storage, written } = await load({
      version: 3,
      credentials: [
        { ...record("lock.front", "a1", "a"), ...old },
        { ...record("lock.front", "a2", "a"), slot: 2 },
      ],
    });
    await storage.followRenames(registry(["lock.front", "a"]));
    await storage.setCredential({
      entityId: "lock.back",
      pinCode: "2222",
      name: "new",
    });

    const restarted = await load(written.at(-1));
    for (const current of [storage, restarted.storage]) {
      await current.followRenames(registry(["lock.back", "a"]));
      expect(await current.verifyPin("lock.back", "2222")).toBe(1);
      expect(places(current).slice(0, 2)).toEqual([
        "lock.back:1 new",
        "lock.back:2 a2",
      ]);
    }
  });

  it("does not trade the PIN of a leftover for a user without a PIN", async () => {
    const { storage } = await load({
      version: 3,
      credentials: [
        record("lock.front", "a1", ""),
        { ...record("lock.new", "b1", "b"), pinCodeHash: "", enabled: false },
      ],
    });
    await storage.followRenames(registry(["lock.front", "b"]));
    expect(storage.hasCredential("lock.front")).toBe(true);
  });

  it("does not trade the PIN of a lock for a user without a PIN at its new entity_id", async () => {
    const { storage } = await load({
      version: 3,
      credentials: [record("lock.front", "a1", "a")],
    });
    await storage.followRenames(registry(["lock.front", "a"]));
    await storage.setUser({ entityId: "lock.back", userName: "Guest" });
    await storage.setUser({ entityId: "lock.back", userName: "Kid" }, 2);
    await storage.followRenames(registry(["lock.back", "a"]));
    expect(storage.hasCredential("lock.back")).toBe(true);
    expect(storage.getCredential("lock.back", 2)?.userName).toBe("Kid");
  });

  it.each([
    [
      "switched off",
      (storage: LockCredentialStorage) =>
        storage.toggleEnabled("lock.front", false),
    ],
    [
      "renamed",
      (storage: LockCredentialStorage) =>
        storage.renameCredential("lock.front", 1, "old", 1),
    ],
    [
      "switched off by a controller",
      (storage: LockCredentialStorage) =>
        storage.setUser({ entityId: "lock.front", enabled: false }),
    ],
  ])("takes the PINs of the lock back to an entity_id whose old entry was %s", async (_, edit) => {
    const { storage } = await load({
      version: 3,
      credentials: [record("lock.front", "a1", "a")],
    });
    await storage.followRenames(registry(["lock.back", "a"]));
    await storage.setCredential({ entityId: "lock.back", pinCode: "2222" });
    expect(await edit(storage)).toMatchObject({ entityId: "lock.front" });
    await storage.followRenames(registry(["lock.front", "a"]));
    expect(await storage.verifyPin("lock.front", "2222")).toBe(1);
  });

  it("leaves the key with the renamed lock when a change of the old entry lands late", async () => {
    const { storage } = await load({
      version: 3,
      credentials: [record("lock.front", "a1", "a")],
    });
    await Promise.all([
      storage.followRenames(registry(["lock.back", "a"])),
      storage.toggleEnabled("lock.front", false),
    ]);
    await storage.followRenames(registry(["lock.side", "a"]));
    expect(storage.hasCredential("lock.side")).toBe(true);
  });

  it("keeps the PINs a lock already has at its new entity_id", async () => {
    const { storage } = await load({
      version: 3,
      credentials: [
        { ...record("lock.front", "stray", "a"), slot: 2 },
        record("lock.back", "a1", "a"),
      ],
    });
    await storage.followRenames(registry(["lock.back", "a"]));
    expect(places(storage)).toEqual(["lock.back:1 a1", "lock.front:2 stray"]);
  });

  it("leaves the PINs of a removed lock to the one on its entity_id", async () => {
    const { storage } = await load({
      version: 3,
      credentials: [record("lock.front", "a1", "a")],
    });
    await storage.followRenames(registry(["lock.front", "new"]));
    expect(places(storage)).toEqual(["lock.front:1 a1"]);
    await storage.followRenames(registry(["lock.back", "new"]));
    expect(storage.hasCredential("lock.back")).toBe(true);
  });

  it("writes nothing while every lock stays where it is", async () => {
    const { storage, written } = await load({
      version: 3,
      credentials: [
        record("lock.front", "a1", "a"),
        record("lock.gone", "b1", "b"),
        record("lock.yaml", "c1", ""),
      ],
    });
    const seen = changesOf(storage);
    await storage.followRenames(registry(["lock.front", "a"]));
    await storage.followRenames(registry());
    expect(written).toEqual([]);
    expect(seen).toEqual([]);
  });

  it("has the PINs in memory when the write fails", async () => {
    const storage = new LockCredentialStorage({
      createContext: () => ({
        get: async () => ({
          version: 3,
          credentials: [record("lock.front", "a1", "a")],
        }),
        set: async () => {
          throw new Error("disk full");
        },
      }),
    } as unknown as AppStorage);
    await storage.construction;
    const seen = changesOf(storage);
    await storage.followRenames(registry(["lock.back", "a"]));
    expect(storage.hasCredential("lock.back")).toBe(true);
    expect(seen).toEqual(["lock.front", "lock.back"]);
  });
});

it("renames only the selected slot when two slots share a Matter user ID", async () => {
  const record = { ...hashed, userUniqueId: 42 };
  const { storage, written } = await load({
    version: 3,
    credentials: [
      { ...record, slot: 1 },
      { ...record, slot: 2, credentialIndex: 5 },
    ],
  });
  const before = storage.getCredential(hashed.entityId, 2)!;
  const renamed = await storage.renameCredential(
    hashed.entityId,
    2,
    " Guest ",
    before.updatedAt,
  );
  expect(renamed).toEqual({
    ...before,
    name: "Guest",
    updatedAt: expect.any(Number),
  });
  expect(
    await storage.renameCredential(
      hashed.entityId,
      2,
      "Stale",
      before.updatedAt,
    ),
  ).toBe("stale");
  const { storage: reloaded } = await load(written.at(-1));
  expect(reloaded.getCredential(hashed.entityId, 2)).toEqual(renamed);
  expect(reloaded.getCredential(hashed.entityId, 1)?.name).toBeUndefined();
});
