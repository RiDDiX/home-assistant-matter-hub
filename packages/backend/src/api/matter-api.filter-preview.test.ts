import type { AddressInfo } from "node:net";
import express from "express";
import { describe, expect, it } from "vitest";
import type { BridgeService } from "../services/bridges/bridge-service.js";
import type { HomeAssistantRegistry } from "../services/home-assistant/home-assistant-registry.js";
import { matterApi } from "./matter-api.js";

const entity = (entity_id: string, extra: Record<string, unknown> = {}) => ({
  entity_id,
  ...extra,
});

const registry = {
  entities: Object.fromEntries(
    [
      ...Array.from({ length: 120 }, (_, i) =>
        entity(`light.l${String(i).padStart(3, "0")}`),
      ),
      entity("vacuum.robot"),
      entity("light.disabled", { disabled_by: "integration" }),
      entity("light.hidden", { hidden_by: "integration" }),
    ].map((e) => [e.entity_id, e]),
  ),
  devices: {},
  states: {},
  labels: [],
} as unknown as HomeAssistantRegistry;

async function request(
  path: string,
  options: RequestInit,
  haRegistry = registry,
  service = {} as BridgeService,
) {
  const app = express();
  app.use(express.json());
  app.use("/matter", matterApi(service, haRegistry));
  const server = app.listen(0);
  try {
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const { port } = server.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}/matter/${path}`, options);
    return { status: res.status, body: await res.json() };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function preview(body: unknown, haRegistry = registry) {
  const res = await request(
    "filter-preview",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
    haRegistry,
  );
  return { status: res.status, ...res.body };
}

it("counts areas containing only supported button, mower, remote and siren entities", async () => {
  const ids = [
    "button",
    "input_button",
    "lawn_mower",
    "remote",
    "siren",
    "unsupported",
  ].map((domain) => `${domain}.a`);
  const result = await request("areas/summary", {}, {
    areas: new Map([["garden", "Garden"]]),
    entities: Object.fromEntries(
      ids.map((id) => [id, entity(id, { area_id: "garden" })]),
    ),
    states: Object.fromEntries(ids.map((id) => [id, { state: "on" }])),
  } as unknown as HomeAssistantRegistry);
  expect(result.body[0].entityCount).toBe(5);
});

it("clones user settings with a valid name and fresh identity and port", async () => {
  const settings = {
    sessionMaxAgeHours: 5,
    serialNumberSuffix: "s",
    uniqueIdSuffix: "u",
    filter: { include: [], exclude: [] },
  };
  const result = await request(
    "bridges/b1/clone",
    { method: "POST" },
    registry,
    {
      get: () => ({
        data: {
          ...settings,
          id: "b1",
          name: "𠀀".repeat(32),
          port: 5540,
          status: "running",
        },
      }),
      create: async (data: object) => ({ data }),
    } as unknown as BridgeService,
  );
  expect(result.body).toEqual({
    ...settings,
    name: `${"𠀀".repeat(25)} (Copy)`,
  });
});

const filter = {
  include: [
    { type: "domain", value: "light" },
    { type: "domain", value: "vacuum" },
  ],
  exclude: [],
};

describe("POST /filter-preview", () => {
  it("counts domains over every match and skips disabled and hidden entities", async () => {
    const result = await preview(filter);

    expect(result.total).toBe(121);
    expect(result.entities).toHaveLength(100);
    expect(result.truncated).toBe(true);
    expect(result.domains).toEqual({ light: 120, vacuum: 1 });
  });

  it("keeps hidden entities when the bridge includes them", async () => {
    const result = await preview({ ...filter, includeHiddenEntities: true });

    expect(result.domains).toEqual({ light: 121, vacuum: 1 });
  });

  it("names the rows like the cards, with device and area (#580)", async () => {
    const named = {
      ...registry,
      entities: {
        "sensor.desk_temp": entity("sensor.desk_temp", {
          device_id: "d4",
          has_entity_name: true,
          name: null,
          original_name: "Temperature",
          aliases: ["Desk Thermometer"],
        }),
      },
      devices: { d4: { id: "d4", name: "Desk Hub", area_id: "office" } },
      states: {
        "sensor.desk_temp": {
          entity_id: "sensor.desk_temp",
          attributes: { friendly_name: "Desk Hub Temperature" },
        },
      },
      areas: new Map([["office", "Office"]]),
    } as unknown as HomeAssistantRegistry;
    const body = {
      include: [{ type: "pattern", value: "sensor.desk_temp" }],
      exclude: [],
    };

    const result = await preview(body, named);
    expect(result.entities).toEqual([
      {
        entity_id: "sensor.desk_temp",
        friendly_name: "Desk Hub Temperature",
        domain: "sensor",
        name: "Temperature",
        deviceName: "Desk Hub",
        areaName: "Office",
      },
    ]);
    const alias = await preview({ ...body, preferEntityAlias: true }, named);
    expect(alias.entities[0].name).toBe("Desk Thermometer");
  });

  it("rejects a pattern that takes too long to evaluate", async () => {
    const id = `sensor.${"a".repeat(33)}`;
    const slow = {
      ...registry,
      entities: { [id]: entity(id) },
    } as unknown as HomeAssistantRegistry;
    const started = Date.now();
    const result = await preview(
      { include: [{ type: "regex", value: "(.*)*x" }], exclude: [] },
      slow,
    );

    expect(result.status).toBe(400);
    expect(result.error).toMatch(/takes too long to evaluate/);
    expect(Date.now() - started).toBeLessThan(5000);
  });
});
