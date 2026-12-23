import type { AddressInfo } from "node:net";
import express from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BridgeService } from "../services/bridges/bridge-service.js";
import type { EntityMappingStorage } from "../services/storage/entity-mapping-storage.js";
import {
  entityMappingApi,
  refreshAfterMappingChange,
} from "./entity-mapping-api.js";

async function send(
  method: "PUT" | "DELETE",
  path: string,
  refreshB1: () => Promise<unknown>,
  mapping: Record<string, unknown> = { customName: "Desk" },
) {
  const setMapping = vi.fn(async (req: { entityId: string }) => ({
    entityId: req.entityId,
    customName: "Desk",
  }));
  const deleteMapping = vi.fn().mockResolvedValue(undefined);
  const b1 = { id: "b1", refreshDevices: vi.fn(refreshB1) };
  const b2 = { id: "b2", refreshDevices: vi.fn().mockResolvedValue(true) };
  const app = express();
  app.use(express.json());
  app.use(
    "/mappings",
    entityMappingApi(
      {
        setMapping,
        deleteMapping,
        deleteBridgeMappings: deleteMapping,
      } as unknown as EntityMappingStorage,
      {
        bridges: [b1, b2],
        isDeleting: () => false,
      } as unknown as BridgeService,
    ),
  );
  const server = app.listen(0);
  try {
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const { port } = server.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}/mappings/${path}`, {
      method,
      headers: { "Content-Type": "application/json" },
      body: method === "PUT" ? JSON.stringify(mapping) : "",
    });
    const body = res.status === 204 ? undefined : await res.json();
    return { res, body, b1, b2, setMapping, deleteMapping };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe("entity mapping writes refresh the bridge (#580)", () => {
  it("answers a PUT only after the named bridge refreshed", async () => {
    let refreshed = false;
    const { res, body, b1, b2 } = await send("PUT", "b1/light.desk", () =>
      new Promise((resolve) => setTimeout(resolve, 20)).then(() => {
        refreshed = true;
      }),
    );

    expect(res.status).toBe(200);
    expect(body).toEqual({ entityId: "light.desk", customName: "Desk" });
    expect(refreshed).toBe(true);
    expect(b1.refreshDevices).toHaveBeenCalledTimes(1);
    expect(b2.refreshDevices).not.toHaveBeenCalled();
  });

  it("refreshes the named bridge after a DELETE", async () => {
    const { res, b1, b2, deleteMapping } = await send(
      "DELETE",
      "b1/light.desk",
      async () => true,
    );

    expect(res.status).toBe(204);
    expect(deleteMapping).toHaveBeenCalledWith("b1", "light.desk");
    expect(b1.refreshDevices).toHaveBeenCalledTimes(1);
    expect(b2.refreshDevices).not.toHaveBeenCalled();
  });

  it("keeps the save for an unknown bridge", async () => {
    const { res, b1, b2, setMapping } = await send(
      "PUT",
      "gone/light.desk",
      async () => true,
    );

    expect(res.status).toBe(200);
    expect(setMapping).toHaveBeenCalledTimes(1);
    expect(b1.refreshDevices).not.toHaveBeenCalled();
    expect(b2.refreshDevices).not.toHaveBeenCalled();
  });

  it("answers 2xx when the refresh of a stopped bridge fails", async () => {
    const fail = async () => {
      throw new Error("mutex is closed");
    };
    const put = await send("PUT", "b1/light.desk", fail);
    expect(put.res.status).toBe(200);
    expect(put.body).toEqual({ entityId: "light.desk", customName: "Desk" });
    expect(put.b1.refreshDevices).toHaveBeenCalledTimes(1);

    const del = await send("DELETE", "b1/light.desk", fail);
    expect(del.res.status).toBe(204);
    expect(del.deleteMapping).toHaveBeenCalledTimes(1);
  });
});

it.each([
  ["lock.front", "binary_sensor.front_door", 200],
  ["lock.front", "", 200],
  ["lock.front", null, 200],
  ["lock.front", "binary_sensor.front door", 400],
  ["lock.front", "sensor.front_door", 400],
  ["switch.relay", "binary_sensor.front_door", 400],
])("answers a PUT of %s with doorPositionEntity %j with %i", async (entityId, doorPositionEntity, status) => {
  const { res, body, setMapping } = await send(
    "PUT",
    `b1/${entityId}`,
    async () => true,
    { doorPositionEntity },
  );
  expect(res.status).toBe(status);
  expect(setMapping).toHaveBeenCalledTimes(status === 200 ? 1 : 0);
  if (status === 400) expect(body.error).toContain("doorPositionEntity");
});

it.each([
  ["lock.front", { matterDeviceType: "door_lock" }, 200],
  ["switch.relay", { matterDeviceType: "on_off_switch" }, 200],
  ["switch.relay", { matterDeviceType: "door_lock" }, 400],
  [
    "lock.front",
    {
      composedEntities: [
        { entityId: "lock.back", matterDeviceType: "door_lock" },
      ],
    },
    200,
  ],
  [
    "lock.front",
    {
      composedEntities: [
        { entityId: "switch.relay", matterDeviceType: "door_lock" },
      ],
    },
    400,
  ],
])("answers a PUT of %s with %j with %i", async (entityId, mapping, status) => {
  const { res, body, setMapping } = await send(
    "PUT",
    `b1/${entityId}`,
    async () => true,
    mapping,
  );
  expect(res.status).toBe(status);
  expect(setMapping).toHaveBeenCalledTimes(status === 200 ? 1 : 0);
  if (status === 400) expect(body.error).toContain("door_lock");
});

// #589: the table shows HA names next to the entity_id, the mapping stays as stored
it("GET lists each mapping with the names of its entity", async () => {
  const stored = { bridgeId: "b1", entityId: "light.desk", customName: "Desk" };
  const app = express();
  app.use(
    "/mappings",
    entityMappingApi(
      {
        getMappingsForBridge: () => [stored],
      } as unknown as EntityMappingStorage,
      {
        get: (id: string) =>
          id === "b1"
            ? {
                entityNames: () => ({
                  name: "Desk",
                  deviceName: "Desk Hub",
                  areaName: "Office",
                }),
              }
            : undefined,
      } as unknown as BridgeService,
    ),
  );
  const server = app.listen(0);
  try {
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const { port } = server.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}/mappings/b1`);
    expect(await res.json()).toEqual({
      bridgeId: "b1",
      mappings: [stored],
      names: {
        "light.desk": {
          name: "Desk",
          deviceName: "Desk Hub",
          areaName: "Office",
        },
      },
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

describe("refreshAfterMappingChange", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("stops waiting after 15 s, a late failure stays handled", async () => {
    vi.useFakeTimers();
    let fail!: (e: Error) => void;
    const b1 = {
      id: "b1",
      refreshDevices: vi.fn(
        () =>
          new Promise((_, reject) => {
            fail = reject;
          }),
      ),
    };
    let done = false;
    const run = refreshAfterMappingChange(
      { bridges: [b1], isDeleting: () => false } as unknown as BridgeService,
      "b1",
    ).then(() => {
      done = true;
    });

    await vi.advanceTimersByTimeAsync(14_999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await run;
    expect(done).toBe(true);
    fail(new Error("mutex is closed"));
    await vi.advanceTimersByTimeAsync(0);
  });

  it("skips a bridge that is being deleted", async () => {
    const b1 = { id: "b1", refreshDevices: vi.fn().mockResolvedValue(true) };
    await refreshAfterMappingChange(
      {
        bridges: [b1],
        isDeleting: (id: string) => id === "b1",
      } as unknown as BridgeService,
      "b1",
    );

    expect(b1.refreshDevices).not.toHaveBeenCalled();
  });
});

it("refreshes only the affected bridge after clearing all mappings", async () => {
  const { res, b1, b2, deleteMapping } = await send(
    "DELETE",
    "b1",
    async () => true,
  );
  expect(res.status).toBe(204);
  expect(deleteMapping).toHaveBeenCalledWith("b1");
  expect(b1.refreshDevices).toHaveBeenCalledTimes(1);
  expect(b2.refreshDevices).not.toHaveBeenCalled();
});
