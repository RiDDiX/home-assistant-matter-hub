import { Logger } from "@matter/general";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppSettingsStorage } from "./app-settings-storage.js";
import type { AppStorage } from "./app-storage.js";

async function createStorage() {
  const data = new Map<string, unknown>();
  const appStorage = {
    createContext: () => ({
      get: async (key: string, fallback: unknown) => data.get(key) ?? fallback,
      set: async (key: string, value: unknown) => {
        data.set(key, structuredClone(value));
      },
    }),
  } as unknown as AppStorage;
  const storage = new AppSettingsStorage(appStorage);
  await storage.construction;
  return { storage, appStorage };
}

describe("AppSettingsStorage auth", () => {
  it("verifies the stored hash without the cache", async () => {
    const { storage, appStorage } = await createStorage();
    await storage.setAuth({ username: "admin", password: "secret" });

    // A fresh instance has no cached plaintext and must run scrypt.
    const fresh = new AppSettingsStorage(appStorage);
    await fresh.construction;
    expect(await fresh.verifyAuth("admin", "wrong")).toBe(false);
    expect(await fresh.verifyAuth("other", "secret")).toBe(false);
    expect(await fresh.verifyAuth("admin", "secret")).toBe(true);
  });

  it("rejects a password checked against replaced credentials", async () => {
    const { storage, appStorage } = await createStorage();
    await storage.setAuth({ username: "admin", password: "old" });
    const fresh = new AppSettingsStorage(appStorage);
    await fresh.construction;

    const pending = fresh.verifyAuth("admin", "old");
    await fresh.setAuth({ username: "admin", password: "new" });
    expect(await pending).toBe(false);
  });
});

const OLD_ECHO = {
  compressedFabricId: "a5304e53616f4273",
  nodeId: "16",
  label: "Old Echo",
};

// a stored settings file whose writes fail
function storageWith(stored: unknown) {
  const data = new Map<string, unknown>([["data", stored]]);
  return {
    createContext: () => ({
      get: async (key: string, fallback: unknown) => data.get(key) ?? fallback,
      set: async () => {
        throw new Error("disk full");
      },
    }),
  } as unknown as AppStorage;
}

describe("AppSettingsStorage ignored controllers (#565)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("persists the list across instances", async () => {
    const { storage, appStorage } = await createStorage();
    expect(storage.ignoredControllers).toEqual([]);
    await storage.setIgnoredControllers([
      {
        compressedFabricId: "a5304e53616f4273",
        nodeId: "16",
        label: "Old Echo",
      },
    ]);

    const fresh = new AppSettingsStorage(appStorage);
    await fresh.construction;
    expect(fresh.ignoredControllers).toEqual([
      {
        compressedFabricId: "a5304e53616f4273",
        nodeId: "16",
        label: "Old Echo",
      },
    ]);
  });

  it("drops a stored entry that no longer parses, keeps the valid ones", async () => {
    const warn = vi.spyOn(Logger.prototype, "warn");
    const storage = new AppSettingsStorage(
      storageWith({
        ignoredControllers: [
          { fabricId: "1", nodeId: "16" },
          OLD_ECHO,
          { ...OLD_ECHO, label: "again" },
        ],
      }),
    );
    await storage.construction;

    expect(storage.ignoredControllers).toEqual([OLD_ECHO]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain(
      "Dropped a stored ignored controller",
    );
  });

  it("drops stored entries over the limit with one warning", async () => {
    const warn = vi.spyOn(Logger.prototype, "warn");
    const storage = new AppSettingsStorage(
      storageWith({
        ignoredControllers: Array.from({ length: 65 }, (_, i) => ({
          ...OLD_ECHO,
          nodeId: String(i + 1),
        })),
      }),
    );
    await storage.construction;

    expect(storage.ignoredControllers).toHaveLength(64);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).not.toContain("Old Echo");
  });

  it("keeps the old list when the write fails", async () => {
    const storage = new AppSettingsStorage(
      storageWith({ ignoredControllers: [OLD_ECHO] }),
    );
    await storage.construction;

    await expect(storage.setIgnoredControllers([])).rejects.toThrow(
      "disk full",
    );
    expect(storage.ignoredControllers).toEqual([OLD_ECHO]);
  });
});

it("keeps the previous login, retention and recovery interval on write failures", async () => {
  const storage = new AppSettingsStorage(
    storageWith({ auth: { username: "admin", password: "old" } }),
  );
  await storage.construction;
  const before = [storage.backupSettings, storage.recoverySettings];
  await expect(
    storage.setAuth({ username: "admin", password: "new" }),
  ).rejects.toThrow("disk full");
  await expect(storage.setAuth(undefined)).rejects.toThrow("disk full");
  await expect(
    storage.setBackupSettings({ backupRetentionCount: 1 }),
  ).rejects.toThrow("disk full");
  await expect(
    storage.setRecoverySettings({ recoveryIntervalMs: 12345 }),
  ).rejects.toThrow("disk full");
  expect([storage.backupSettings, storage.recoverySettings]).toEqual(before);
  expect(await storage.verifyAuth("admin", "new")).toBe(false);
  expect(await storage.verifyAuth("admin", "old")).toBe(true);
});
