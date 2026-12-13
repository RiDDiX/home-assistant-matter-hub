import type { BridgeData } from "@home-assistant-matter-hub/common";
import { describe, expect, it, vi } from "vitest";
import type { BridgeStorage } from "../storage/bridge-storage.js";
import type { BridgeFactory } from "./bridge-factory.js";
import { BridgeService, type BridgeServiceProps } from "./bridge-service.js";
import { pairingGraces } from "./ignored-controllers.js";

function storedBridge(id: string, port: number): BridgeData {
  return {
    id,
    name: id,
    port,
    basicInformation: { hardwareVersion: 1, softwareVersion: 1 },
  } as unknown as BridgeData;
}

function makeService(
  stored: BridgeData[],
  factory: BridgeFactory,
  basicInformation = {},
) {
  const svc = new BridgeService(
    {
      bridges: stored,
      add: vi.fn().mockResolvedValue(undefined),
      remove: vi.fn().mockResolvedValue(undefined),
    } as unknown as BridgeStorage,
    factory,
    {
      basicInformation,
      autoRecovery: false,
    } as unknown as BridgeServiceProps,
  );
  return svc.construction.then(() => svc);
}

function fakeBridge(data: BridgeData) {
  return {
    id: data.id,
    data,
    onStatusChange: undefined,
    start: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn(() => new Promise((resolve) => setTimeout(resolve, 10))),
    delete: vi.fn().mockResolvedValue(undefined),
    dispose: vi.fn().mockResolvedValue(undefined),
    update: vi.fn().mockResolvedValue(undefined),
  };
}

describe("BridgeService delete", () => {
  it("two overlapping deletes of one bridge leave the others in place", async () => {
    const created: ReturnType<typeof fakeBridge>[] = [];
    const factory = {
      create: vi.fn(async (data: BridgeData) => {
        const bridge = fakeBridge(data);
        created.push(bridge);
        return bridge;
      }),
    } as unknown as BridgeFactory;
    const svc = await makeService(
      [
        storedBridge("a", 5540),
        storedBridge("b", 5541),
        storedBridge("c", 5542),
      ],
      factory,
    );

    await Promise.all([svc.delete("a"), svc.delete("a")]);

    expect(svc.bridges.map((b) => b.id)).toEqual(["b", "c"]);
    expect(created[0].delete).toHaveBeenCalledTimes(1);
  });

  it("deletes a bridge only after its running update ends", async () => {
    const factory = {
      create: vi.fn(async (data: BridgeData) => fakeBridge(data)),
    } as unknown as BridgeFactory;
    const svc = await makeService([storedBridge("a", 5540)], factory);
    const bridge = svc.get("a") as unknown as ReturnType<typeof fakeBridge>;
    let release!: () => void;
    bridge.update.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );

    const update = svc.update({ ...storedBridge("a", 5541) });
    await vi.waitFor(() => expect(release).toBeDefined());
    const deleted = svc.delete("a");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(bridge.delete).not.toHaveBeenCalled();
    release();

    await expect(deleted).resolves.toBeUndefined();
    expect(bridge.delete).toHaveBeenCalledTimes(1);
    await update;
  });

  it("skips an update that arrives while the bridge is deleted", async () => {
    const factory = {
      create: vi.fn(async (data: BridgeData) => fakeBridge(data)),
    } as unknown as BridgeFactory;
    const svc = await makeService([storedBridge("a", 5540)], factory);
    const bridge = svc.get("a") as unknown as ReturnType<typeof fakeBridge>;

    const deleted = svc.delete("a");
    await expect(
      svc.update({ ...storedBridge("a", 5540), name: "late" }),
    ).resolves.toBeUndefined();
    await deleted;

    expect(bridge.update).not.toHaveBeenCalled();
  });

  it("re-creates a bridge imported while its delete runs", async () => {
    const factory = {
      create: vi.fn(async (data: BridgeData) => fakeBridge(data)),
    } as unknown as BridgeFactory;
    const svc = await makeService([storedBridge("a", 5540)], factory);
    const old = svc.get("a") as unknown as ReturnType<typeof fakeBridge>;
    let release!: () => void;
    old.stop.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );

    const deleted = svc.delete("a");
    const imported = svc.importBridge({
      ...storedBridge("a", 5540),
      name: "Imported",
    });
    await vi.waitFor(() => expect(release).toBeDefined());
    release();
    await deleted;
    const bridge = await imported;

    expect(svc.get("a")).toBe(bridge);
    expect(bridge).not.toBe(old);
    expect(bridge.data.name).toBe("Imported");
  });

  it("deletes a bridge whose import is still adding it", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const created: ReturnType<typeof fakeBridge>[] = [];
    const factory = {
      create: vi.fn(async (data: BridgeData) => {
        await held;
        const bridge = fakeBridge(data);
        created.push(bridge);
        return bridge;
      }),
    } as unknown as BridgeFactory;
    const remove = vi.fn().mockResolvedValue(undefined);
    const svc = new BridgeService(
      {
        bridges: [],
        add: vi.fn().mockResolvedValue(undefined),
        remove,
      } as unknown as BridgeStorage,
      factory,
      {
        basicInformation: {},
        autoRecovery: false,
      } as unknown as BridgeServiceProps,
    );
    await svc.construction;

    const imported = svc.importBridge(storedBridge("x", 5540));
    await vi.waitFor(() => expect(factory.create).toHaveBeenCalled());
    const deleted = svc.delete("x");
    release();
    await Promise.all([imported, deleted]);

    expect(svc.get("x")).toBeUndefined();
    expect(created[0].delete).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledWith("x");
  });

  it("leaves no bridge after a delete, an import and a second delete", async () => {
    const created: ReturnType<typeof fakeBridge>[] = [];
    const factory = {
      create: vi.fn(async (data: BridgeData) => {
        const bridge = fakeBridge(data);
        created.push(bridge);
        return bridge;
      }),
    } as unknown as BridgeFactory;
    const svc = await makeService([storedBridge("a", 5540)], factory);

    const [, imported] = await Promise.all([
      svc.delete("a"),
      svc.importBridge({ ...storedBridge("a", 5540), name: "Imported" }),
      svc.delete("a"),
    ]);

    expect(imported.data.name).toBe("Imported");
    expect(svc.get("a")).toBeUndefined();
    expect(created).toHaveLength(2);
    expect(created[0].delete).toHaveBeenCalledTimes(1);
    expect(created[1].delete).toHaveBeenCalledTimes(1);
  });

  it("removes a stored bridge that failed to load and frees its port", async () => {
    const remove = vi.fn().mockResolvedValue(undefined);
    const factory = {
      create: vi.fn(async (data: BridgeData) => {
        if (data.id === "a") throw new Error("broken");
        return fakeBridge(data);
      }),
    } as unknown as BridgeFactory;
    const svc = new BridgeService(
      {
        bridges: [storedBridge("a", 5540), storedBridge("b", 5541)],
        add: vi.fn().mockResolvedValue(undefined),
        remove,
      } as unknown as BridgeStorage,
      factory,
      {
        basicInformation: {},
        autoRecovery: false,
      } as unknown as BridgeServiceProps,
    );
    await svc.construction;
    expect(svc.getNextAvailablePort()).toBe(5542);

    await svc.delete("a");

    expect(remove).toHaveBeenCalledWith("a");
    expect(svc.getNextAvailablePort()).toBe(5540);
  });

  it("imports a stored bridge that failed to load onto its own port", async () => {
    let broken = true;
    const factory = {
      create: vi.fn(async (data: BridgeData) => {
        if (broken) throw new Error("broken");
        return fakeBridge(data);
      }),
    } as unknown as BridgeFactory;
    const svc = await makeService([storedBridge("a", 5540)], factory);

    await expect(svc.importBridge(storedBridge("a", 5540))).rejects.toThrow(
      "broken",
    );
    expect(svc.getNextAvailablePort()).toBe(5541);

    broken = false;
    const imported = await svc.importBridge(storedBridge("a", 5540));
    expect(imported.data.port).toBe(5540);

    await svc.delete("a");
    expect(svc.getNextAvailablePort()).toBe(5540);
  });

  it("drops the pairing graces of a stored bridge that failed to load (#565)", async () => {
    const factory = {
      create: vi.fn(async (data: BridgeData) => {
        if (data.id === "a") throw new Error("broken");
        return fakeBridge(data);
      }),
    } as unknown as BridgeFactory;
    const svc = await makeService(
      [storedBridge("a", 5540), storedBridge("b", 5541)],
      factory,
    );
    pairingGraces.start("a", "a5304e53616f4273", Date.now() + 60_000);
    try {
      await svc.delete("a");

      expect(pairingGraces.covers("a", "a5304e53616f4273")).toBe(false);
    } finally {
      pairingGraces.clear();
    }
  });

  it("drops the pairing graces of a deleted bridge only (#565)", async () => {
    const factory = {
      create: vi.fn(async (data: BridgeData) => fakeBridge(data)),
    } as unknown as BridgeFactory;
    const svc = await makeService(
      [storedBridge("a", 5540), storedBridge("b", 5541)],
      factory,
    );
    const until = Date.now() + 60_000;
    pairingGraces.start("a", "a5304e53616f4273", until);
    pairingGraces.start("b", "a5304e53616f4273", until);
    try {
      await svc.delete("a");

      expect(pairingGraces.covers("a", "a5304e53616f4273")).toBe(false);
      expect(pairingGraces.covers("b", "a5304e53616f4273")).toBe(true);
    } finally {
      pairingGraces.clear();
    }
  });
});

describe("BridgeService initialize", () => {
  it("loads the other stored bridges when one fails to construct", async () => {
    const factory = {
      create: vi.fn(async (data: BridgeData) => {
        if (data.id === "b") throw new Error("countryCode too long");
        return fakeBridge(data);
      }),
    } as unknown as BridgeFactory;
    const svc = await makeService(
      [
        storedBridge("a", 5540),
        storedBridge("b", 5541),
        storedBridge("c", 5542),
      ],
      factory,
    );

    expect(svc.bridges.map((b) => b.id)).toEqual(["a", "c"]);
  });

  it("skips a stored record without basic information and keeps its port", async () => {
    const factory = {
      create: vi.fn(async (data: BridgeData) => fakeBridge(data)),
    } as unknown as BridgeFactory;
    const broken = { id: "a", name: "a", port: 5540 } as unknown as BridgeData;
    const svc = await makeService([broken, storedBridge("b", 5541)], factory);

    expect(svc.bridges.map((b) => b.id)).toEqual(["b"]);
    expect(svc.getNextAvailablePort()).toBe(5542);
  });

  it("drops a stored country code that is not two letters", async () => {
    const factory = {
      create: vi.fn(async (data: BridgeData) => fakeBridge(data)),
    } as unknown as BridgeFactory;
    const svc = await makeService(
      [
        { ...storedBridge("a", 5540), countryCode: "USA" },
        { ...storedBridge("b", 5541), countryCode: "DE" },
      ],
      factory,
    );

    expect(svc.get("a")?.data).not.toHaveProperty("countryCode");
    expect(svc.get("b")?.data.countryCode).toBe("DE");
  });

  it("reports the running software version on a bridge created by an old release", async () => {
    const factory = {
      create: vi.fn(async (data: BridgeData) => fakeBridge(data)),
    } as unknown as BridgeFactory;
    const stored = {
      ...storedBridge("a", 5540),
      basicInformation: {
        vendorId: 0xfff1,
        vendorName: "t0bst4r",
        productId: 0x8000,
        productName: "MatterHub",
        productLabel: "Home Assistant Matter Hub",
        hardwareVersion: 2025,
        hardwareVersionString: "2025",
        softwareVersion: 2025,
        softwareVersionString: "2.0.48",
      },
    } as BridgeData;
    const svc = await makeService([stored], factory, {
      vendorId: 0xfff1,
      vendorName: "riddix",
      productId: 0x8000,
      productName: "MatterHub",
      productLabel: "Home Assistant Matter Hub",
      hardwareVersion: 2026,
      softwareVersion: 2026,
      softwareVersionString: "2.2.0-alpha.1023",
    });

    expect(svc.get("a")?.data.basicInformation).toEqual({
      ...stored.basicInformation,
      softwareVersion: 2026,
      softwareVersionString: "2.2.0-alpha.1023",
    });
  });

  it("a restart racing a delete never starts the deleted bridge", async () => {
    const factory = {
      create: vi.fn(async (data: BridgeData) => fakeBridge(data)),
    } as unknown as BridgeFactory;
    const svc = await makeService([storedBridge("a", 5540)], factory);
    const bridge = svc.get("a") as unknown as ReturnType<typeof fakeBridge>;
    let release!: () => void;
    bridge.stop.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );

    const restart = svc.restartBridge("a");
    await vi.waitFor(() => expect(release).toBeDefined());
    const deletion = svc.delete("a");
    release();

    await expect(restart).resolves.toBe(false);
    await deletion;
    expect(bridge.start).not.toHaveBeenCalled();
    expect(svc.bridges).toHaveLength(0);
  });
});
