import type {
  BridgeData,
  CreateBridgeRequest,
  UpdateBridgeRequest,
} from "@home-assistant-matter-hub/common";
import { describe, expect, it, vi } from "vitest";
import type { BridgeStorage } from "../storage/bridge-storage.js";
import type { BridgeFactory } from "./bridge-factory.js";
import { BridgeService, type BridgeServiceProps } from "./bridge-service.js";

function bridgeData(id: string, port: number, extra = {}): BridgeData {
  return {
    id,
    name: id,
    port,
    filter: { include: [], exclude: [] },
    basicInformation: { hardwareVersion: 1, softwareVersion: 1 },
    ...extra,
  } as unknown as BridgeData;
}

// Each fake bridge keeps its data and applies updates like the real
// provider would, so the service result is readable via svc.get(id).data.
function makeFactory(): BridgeFactory {
  return {
    create: vi.fn(async (initial: BridgeData) => {
      const bridge = {
        id: initial.id,
        data: initial,
        onStatusChange: undefined,
        start: vi.fn().mockResolvedValue(undefined),
        dispose: vi.fn().mockResolvedValue(undefined),
        update: vi.fn(async (request: UpdateBridgeRequest) => {
          bridge.data = { ...bridge.data, ...request };
        }),
      };
      return bridge;
    }),
  } as unknown as BridgeFactory;
}

async function makeService(stored: BridgeData[]) {
  const add = vi.fn().mockResolvedValue(undefined);
  const factory = makeFactory();
  const svc = new BridgeService(
    { bridges: stored, add } as unknown as BridgeStorage,
    factory,
    {
      basicInformation: {},
      autoRecovery: false,
    } as unknown as BridgeServiceProps,
  );
  await svc.construction;
  add.mockClear();
  const changed = vi.fn();
  svc.onBridgeChanged = changed;
  return { svc, add, changed, factory };
}

describe("BridgeService.importBridge", () => {
  it("rejects a reserved id before building a bridge", async () => {
    const { svc, add, factory } = await makeService([]);

    await expect(svc.importBridge(bridgeData("backups", 5545))).rejects.toThrow(
      "Invalid bridge id",
    );
    expect(factory.create).not.toHaveBeenCalled();
    expect(add).not.toHaveBeenCalled();
    expect(svc.bridges).toHaveLength(0);
  });

  it("adds, stores and starts a new bridge without a restart", async () => {
    const { svc, add, changed } = await makeService([bridgeData("a", 5540)]);

    const bridge = await svc.importBridge(bridgeData("new", 5545));

    expect(svc.get("new")).toBe(bridge);
    expect(bridge.start).toHaveBeenCalled();
    expect(add).toHaveBeenCalledWith(expect.objectContaining({ id: "new" }));
    expect(changed).toHaveBeenCalledWith("new");
  });

  it("moves a new bridge off a port another bridge uses", async () => {
    const { svc } = await makeService([bridgeData("a", 5540)]);

    await svc.importBridge(bridgeData("new", 5540));

    expect(svc.get("new")?.data.port).toBe(5541);
  });

  it("drops a new bridge whose storage write failed", async () => {
    const { svc, add } = await makeService([]);
    const error = new Error("disk full");
    add.mockRejectedValueOnce(error);

    await expect(svc.importBridge(bridgeData("new", 5545))).rejects.toBe(error);

    expect(svc.get("new")).toBeUndefined();
    const bridge = await svc.importBridge(bridgeData("new", 5545));
    expect(bridge.data.port).toBe(5545);
    expect(svc.bridges).toEqual([bridge]);
  });

  it("overwrites the running bridge with the same id", async () => {
    const { svc, add } = await makeService([
      bridgeData("a", 5540, { name: "Old" }),
    ]);

    const bridge = await svc.importBridge(
      bridgeData("a", 5540, { name: "Imported" }),
    );

    expect(svc.bridges).toHaveLength(1);
    expect(bridge.update).toHaveBeenCalledWith(
      expect.not.objectContaining({ basicInformation: expect.anything() }),
    );
    expect(svc.get("a")?.data.name).toBe("Imported");
    expect(add).toHaveBeenCalledWith(
      expect.objectContaining({ id: "a", name: "Imported" }),
    );
  });

  it("keeps the port of a bridge whose edit is still running", async () => {
    const { svc } = await makeService([bridgeData("a", 5540)]);
    const bridge = svc.get("a")!;
    const apply = vi.mocked(bridge.update).getMockImplementation()!;
    let release!: () => void;
    vi.mocked(bridge.update).mockImplementationOnce(
      (request) =>
        new Promise<void>((resolve) => {
          release = () => resolve(apply(request));
        }),
    );

    const update = svc.update({ ...bridgeData("a", 5540), name: "edit" });
    const imported = svc.importBridge(
      bridgeData("a", 5540, { name: "Imported" }),
    );
    await vi.waitFor(() => expect(release).toBeDefined());
    release();
    await Promise.all([update, imported]);

    expect(svc.get("a")?.data.port).toBe(5540);
    expect(svc.get("a")?.data.name).toBe("Imported");
  });

  it("adds a bridge imported twice at once only once", async () => {
    const { svc, factory } = await makeService([]);
    const create = vi.mocked(factory.create);
    const real = create.getMockImplementation()!;
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    create.mockImplementationOnce(async (data) => {
      await held;
      return real(data);
    });

    const first = svc.importBridge(bridgeData("x", 5540, { name: "first" }));
    const second = svc.importBridge(bridgeData("x", 5540, { name: "second" }));
    await vi.waitFor(() => expect(create).toHaveBeenCalled());
    release();
    const [a, b] = await Promise.all([first, second]);

    expect(create).toHaveBeenCalledTimes(1);
    expect(svc.bridges).toEqual([a]);
    expect(b).toBe(a);
    expect(a.data.name).toBe("second");
    expect(a.data.port).toBe(5540);
  });

  it("applies an import between two edits in arrival order", async () => {
    const { svc } = await makeService([bridgeData("a", 5540)]);
    const bridge = svc.get("a")!;
    const apply = vi.mocked(bridge.update).getMockImplementation()!;
    let release!: () => void;
    vi.mocked(bridge.update).mockImplementationOnce(
      (request) =>
        new Promise<void>((resolve) => {
          release = () => resolve(apply(request));
        }),
    );

    const a = svc.update({ ...bridgeData("a", 5540), name: "A" });
    const b = svc.importBridge(bridgeData("a", 5540, { name: "B" }));
    const c = svc.update({ ...bridgeData("a", 5540), name: "C" });
    await vi.waitFor(() => expect(release).toBeDefined());
    release();

    await expect(Promise.all([a, b, c])).resolves.toEqual([
      bridge,
      bridge,
      bridge,
    ]);
    expect(vi.mocked(bridge.update).mock.calls.map(([r]) => r.name)).toEqual([
      "A",
      "B",
      "C",
    ]);
    expect(svc.get("a")?.data.name).toBe("C");
  });
});

describe("BridgeService.updatePriorities", () => {
  // Update replaces the optional keys, so the priority call must carry them.
  it("keeps the suffixes and session age of the bridge", async () => {
    const { svc } = await makeService([
      bridgeData("a", 5540, {
        serialNumberSuffix: "s",
        uniqueIdSuffix: "u",
        sessionMaxAgeHours: 4,
      }),
    ]);

    await svc.updatePriorities([{ id: "a", priority: 5 }]);

    expect(svc.get("a")?.update).toHaveBeenCalledWith(
      expect.objectContaining({
        priority: 5,
        serialNumberSuffix: "s",
        uniqueIdSuffix: "u",
        sessionMaxAgeHours: 4,
      }),
    );
  });

  it("does not undo an edit that starts in the same turn", async () => {
    const { svc } = await makeService([bridgeData("a", 5540)]);
    const bridge = svc.get("a")!;
    const apply = vi.mocked(bridge.update).getMockImplementation()!;
    // a real bridge applies the edit only after it yielded
    vi.mocked(bridge.update).mockImplementation(async (request) => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      await apply(request);
    });

    const priorities = svc.updatePriorities([{ id: "a", priority: 5 }]);
    const edit = svc.update({ ...bridgeData("a", 5540), name: "edit" });
    await Promise.all([priorities, edit]);

    // arrival order: the priority runs on the old data, then the full edit
    expect(
      vi.mocked(bridge.update).mock.calls.map(([r]) => [r.name, r.priority]),
    ).toEqual([
      ["a", 5],
      ["edit", undefined],
    ]);
    expect(svc.get("a")?.data.name).toBe("edit");
  });

  it("applies a priority change queued behind a running edit on top of it", async () => {
    const { svc, add } = await makeService([bridgeData("a", 5540)]);
    const bridge = svc.get("a")!;
    const apply = vi.mocked(bridge.update).getMockImplementation()!;
    let release!: () => void;
    vi.mocked(bridge.update).mockImplementationOnce(
      (request) =>
        new Promise<void>((resolve) => {
          release = () => resolve(apply(request));
        }),
    );

    const edit = svc.update(
      bridgeData("a", 5541, { name: "edit", icon: "light" }),
    );
    const priorities = svc.updatePriorities([{ id: "a", priority: 5 }]);
    await vi.waitFor(() => expect(release).toBeDefined());
    expect(bridge.update).toHaveBeenCalledTimes(1);
    release();
    await Promise.all([edit, priorities]);

    const edited = { name: "edit", port: 5541, icon: "light", priority: 5 };
    expect(bridge.update).toHaveBeenLastCalledWith(
      expect.objectContaining(edited),
    );
    expect(add).toHaveBeenLastCalledWith(expect.objectContaining(edited));
  });

  it("queues every entry at once so a busy bridge does not delay the next", async () => {
    const { svc } = await makeService([
      bridgeData("a", 5540),
      bridgeData("b", 5541),
    ]);
    const a = svc.get("a")!;
    const b = svc.get("b")!;
    const apply = vi.mocked(a.update).getMockImplementation()!;
    let release!: () => void;
    vi.mocked(a.update).mockImplementationOnce(
      (request) =>
        new Promise<void>((resolve) => {
          release = () => resolve(apply(request));
        }),
    );

    const held = svc.update({ ...bridgeData("a", 5540), name: "held" });
    const priorities = svc.updatePriorities([
      { id: "a", priority: 1 },
      { id: "b", priority: 5 },
    ]);
    // arrives after the priority change, so it must be the last write for b
    const edit = svc.update({ ...bridgeData("b", 5541), name: "edit" });
    await vi.waitFor(() => expect(release).toBeDefined());
    release();
    await Promise.all([held, priorities, edit]);

    expect(
      vi.mocked(b.update).mock.calls.map(([r]) => [r.name, r.priority]),
    ).toEqual([
      ["b", 5],
      ["edit", undefined],
    ]);
  });
});

describe("BridgeService.update", () => {
  it("reserves both ports while an edit is in flight", async () => {
    const { svc } = await makeService([bridgeData("a", 5540)]);
    const update = svc.update({ ...bridgeData("a", 5541) });
    await expect(
      svc.create({
        name: "b",
        filter: { include: [], exclude: [] },
        port: 5541,
      }),
    ).rejects.toThrow("Port already in use");
    await update;
    expect(svc.getNextAvailablePort()).toBe(5540);
  });

  it("does not store a bridge a delete removed while it updated", async () => {
    const { svc, add } = await makeService([bridgeData("a", 5540)]);
    const bridge = svc.get("a");
    vi.mocked(bridge!.update).mockImplementation(async () => {
      svc.bridges.splice(0, 1);
    });

    await svc.update({ ...bridgeData("a", 5540), name: "late" });

    expect(add).not.toHaveBeenCalled();
  });

  it("runs a second edit of the same bridge after the first instead of refusing its port", async () => {
    const { svc } = await makeService([bridgeData("a", 5540)]);
    const bridge = svc.get("a")!;
    const apply = vi.mocked(bridge.update).getMockImplementation()!;
    let release!: () => void;
    vi.mocked(bridge.update).mockImplementationOnce(
      (request) =>
        new Promise<void>((resolve) => {
          release = () => resolve(apply(request));
        }),
    );

    const first = svc.update({ ...bridgeData("a", 5540), name: "first" });
    const priorities = svc.updatePriorities([{ id: "a", priority: 5 }]);
    await vi.waitFor(() => expect(release).toBeDefined());
    expect(bridge.update).toHaveBeenCalledTimes(1);
    release();

    await expect(first).resolves.toBe(bridge);
    await expect(priorities).resolves.toBeUndefined();
    expect(bridge.update).toHaveBeenCalledTimes(2);
    expect(svc.get("a")?.data.priority).toBe(5);
    expect(svc.get("a")?.data.name).toBe("first");
  });

  it("saves a priority change on top of the edits that ran before it", async () => {
    const { svc, add } = await makeService([bridgeData("a", 5540)]);
    const bridge = svc.get("a")!;
    const apply = vi.mocked(bridge.update).getMockImplementation()!;
    let release!: () => void;
    vi.mocked(bridge.update).mockImplementationOnce(
      (request) =>
        new Promise<void>((resolve) => {
          release = () => resolve(apply(request));
        }),
    );

    const first = svc.update({ ...bridgeData("a", 5540), name: "first" });
    const priorities = svc.updatePriorities([{ id: "a", priority: 5 }]);
    // arrives after the priority change, so it runs after it
    const second = svc.update({ ...bridgeData("a", 5540), name: "second" });
    await vi.waitFor(() => expect(release).toBeDefined());
    release();
    await Promise.all([first, priorities, second]);

    expect(
      vi.mocked(bridge.update).mock.calls.map(([r]) => [r.name, r.priority]),
    ).toEqual([
      ["first", undefined],
      ["first", 5],
      ["second", undefined],
    ]);
    expect(add.mock.calls.map(([d]) => d.name)).toEqual([
      "first",
      "first",
      "second",
    ]);
  });

  it("still refuses a port another bridge holds while its edit runs", async () => {
    const { svc } = await makeService([
      bridgeData("a", 5540),
      bridgeData("b", 5541),
    ]);
    let release!: () => void;
    vi.mocked(svc.get("b")!.update).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );

    const moving = svc.update({ ...bridgeData("b", 5542) });
    await vi.waitFor(() => expect(release).toBeDefined());
    await expect(svc.update({ ...bridgeData("a", 5542) })).rejects.toThrow(
      "Port already in use: 5542",
    );
    await expect(svc.update({ ...bridgeData("a", 5541) })).rejects.toThrow(
      "Port already in use: 5541",
    );
    release();
    await moving;
  });
});

describe("BridgeService.create", () => {
  const request = {
    name: "x",
    filter: { include: [], exclude: [] },
  } as unknown as CreateBridgeRequest;

  it("gives two creates in flight different free ports", async () => {
    const { svc } = await makeService([]);

    const [a, b] = await Promise.all([
      svc.create(request),
      svc.create(request),
    ]);

    expect(a.data.port).not.toBe(b.data.port);
  });

  it("refuses a second create on the same explicit port", async () => {
    const { svc } = await makeService([]);

    const results = await Promise.allSettled([
      svc.create({ ...request, port: 5600 }),
      svc.create({ ...request, port: 5600 }),
    ]);

    expect(results.map((r) => r.status).sort()).toEqual([
      "fulfilled",
      "rejected",
    ]);
    expect(svc.bridges).toHaveLength(1);
  });

  it("drops a bridge whose storage write failed", async () => {
    const { svc, add } = await makeService([]);
    const error = new Error("disk full");
    let failed: (typeof svc.bridges)[number] | undefined;
    add.mockImplementationOnce(async () => {
      failed = svc.bridges[0];
      throw error;
    });

    await expect(svc.create({ ...request, port: 5600 })).rejects.toBe(error);

    expect(svc.bridges).toHaveLength(0);
    expect(failed?.dispose).toHaveBeenCalled();
    const bridge = await svc.create({ ...request, port: 5600 });
    expect(bridge.data.port).toBe(5600);
    expect(svc.bridges).toEqual([bridge]);
  });
});

it("checks overwrite permission again when a queued import starts", async () => {
  const { svc, add } = await makeService([]);
  const first = svc.importBridge(bridgeData("new", 5540), false);
  const second = svc.importBridge(bridgeData("new", 5541), false);
  await first;
  await expect(second).rejects.toThrow("already exists");
  expect(add).toHaveBeenCalledTimes(1);
});
