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
    expect(await storage.verifyPin("lock.front", "1111")).toBe(true);
    expect(await storage.verifyPin("lock.front", "2222")).toBe(true);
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
      ).toBe(true);
    }
    expect(await reloaded.storage.verifyPin(entityId, "4099")).toBe(false);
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
    expect(await reloaded.storage.verifyPin(entityId, "1234")).toBe(true);
    expect(await reloaded.storage.verifyPin(entityId, "5678")).toBe(true);
    await reloaded.storage.deleteCredential(entityId, 2);
    expect(await reloaded.storage.verifyPin(entityId, "1234")).toBe(true);
    expect(await reloaded.storage.verifyPin(entityId, "5678")).toBe(false);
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
    expect(await storage.verifyPin("lock.front", "2222")).toBe(false);
    expect(await storage.matchingSlots("lock.front", "2222")).toEqual([2]);
  });

  it("ignores a PIN beyond the capacity", async () => {
    const { storage } = await load({ version: 3, credentials: [] });
    await storage.setCredential({ entityId: "lock.front", pinCode: "2222" }, 2);
    expect(storage.hasCredential("lock.front", 1)).toBe(false);
    expect(await storage.verifyPin("lock.front", "2222", 1)).toBe(false);
    expect(storage.hasCredential("lock.front")).toBe(true);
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
