import type { AddressInfo } from "node:net";
import express from "express";
import { describe, expect, it, vi } from "vitest";
import type { BridgeService } from "../services/bridges/bridge-service.js";
import type { HomeAssistantRegistry } from "../services/home-assistant/home-assistant-registry.js";
import { matterApi } from "./matter-api.js";

const registry = {
  entities: {
    "sensor.desk_temp": {
      entity_id: "sensor.desk_temp",
      device_id: "d4",
      original_name: "Temperature",
    },
  },
  devices: { d4: { id: "d4", name: "Desk Hub", area_id: "office" } },
  states: {},
  areas: new Map([["office", "Office"]]),
  labels: [],
} as unknown as HomeAssistantRegistry;

async function check(
  entityId: string,
  bridges: unknown[] = [],
  haRegistry: HomeAssistantRegistry | undefined = registry,
) {
  const app = express();
  app.use(
    "/matter",
    matterApi({ bridges } as unknown as BridgeService, haRegistry),
  );
  const server = app.listen(0);
  try {
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const { port } = server.address() as AddressInfo;
    const res = await fetch(
      `http://127.0.0.1:${port}/matter/entity-check/${entityId}`,
    );
    return { status: res.status, body: await res.json() };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe("GET /entity-check/:entityId", () => {
  it("answers with the entity names and one row per bridge", async () => {
    const rows = [
      { bridgeId: "b1", bridgeName: "Lights", reason: "not_included" },
      { bridgeId: "b2", bridgeName: "Sensors", reason: "exposed" },
    ];
    const checkEntity = rows.map((row) => vi.fn(() => row));
    const { status, body } = await check(
      "sensor.desk_temp",
      checkEntity.map((fn) => ({ checkEntity: fn })),
    );
    expect(status).toBe(200);
    expect(body).toEqual({
      entityId: "sensor.desk_temp",
      name: "Temperature",
      deviceName: "Desk Hub",
      areaName: "Office",
      bridges: rows,
    });
    expect(checkEntity[1]).toHaveBeenCalledWith("sensor.desk_temp");
  });

  it.each(["light.typo", "constructor"])("answers 404 for %s", async (id) => {
    const { status, body } = await check(id);
    expect(status).toBe(404);
    expect(body.error).toBe(`Home Assistant has no entity with the id "${id}"`);
  });

  it("does not call an entity unknown before Home Assistant data is in", async () => {
    const empty = { ...registry, entities: {} } as HomeAssistantRegistry;
    expect((await check("sensor.desk_temp", [], empty)).status).toBe(503);
  });
});
