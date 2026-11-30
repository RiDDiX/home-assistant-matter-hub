import { describe, expect, it } from "vitest";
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

describe("AppSettingsStorage ignored controllers (#565)", () => {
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

  it("loads a stored list that no longer parses as empty", async () => {
    const data = new Map<string, unknown>([
      ["data", { ignoredControllers: [{ fabricId: "1", nodeId: "16" }] }],
    ]);
    const appStorage = {
      createContext: () => ({
        get: async (key: string, fallback: unknown) =>
          data.get(key) ?? fallback,
        set: async () => {},
      }),
    } as unknown as AppStorage;
    const storage = new AppSettingsStorage(appStorage);
    await storage.construction;
    expect(storage.ignoredControllers).toEqual([]);
  });
});
