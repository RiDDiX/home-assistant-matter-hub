import type { AddressInfo } from "node:net";
import express from "express";
import { describe, expect, it } from "vitest";
import type { HomeAssistantClient } from "../services/home-assistant/home-assistant-client.js";
import type { HomeAssistantRegistry } from "../services/home-assistant/home-assistant-registry.js";
import { homeAssistantApi } from "./home-assistant-api.js";

const registry = {
  entities: {
    "camera.front": { entity_id: "camera.front", device_id: "d1" },
    "light.attic": { entity_id: "light.attic", device_id: "d2" },
  },
  devices: {
    d1: { id: "d1", name: "Front door" },
    d2: { id: "d2", name: "Zigbee bulb", name_by_user: "Attic lamp" },
  },
  states: {
    "camera.front": {
      entity_id: "camera.front",
      state: "idle",
      attributes: {
        friendly_name: "Front door",
        brand: "Reolink",
        access_token: "cafe1234",
        entity_picture: "/api/camera_proxy/camera.front?token=cafe1234",
      },
    },
  },
} as unknown as HomeAssistantRegistry;

async function get(path: string): Promise<string> {
  const app = express();
  app.use(
    "/ha",
    homeAssistantApi(registry, {} as unknown as HomeAssistantClient),
  );
  const server = app.listen(0);
  try {
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const { port } = server.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}/ha/${path}`);
    expect(res.status).toBe(200);
    return await res.text();
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe("homeAssistantApi camera attributes", () => {
  it.each([
    "entities?domain=camera",
    "entities/camera.front",
    "devices/d1",
  ])("GET %s keeps the camera token out", async (path) => {
    const body = await get(path);

    expect(body).not.toContain("cafe1234");
    expect(body).toContain('"access_token":"[redacted]"');
    expect(body).toContain('"entity_picture":"[redacted]"');
    expect(body).toContain('"friendly_name":"Front door"');
    expect(body).toContain('"brand":"Reolink"');
  });
});

// biome-ignore lint/suspicious/noExplicitAny: parsed response bodies
type Json = any;

describe("homeAssistantApi device names (#589)", () => {
  it.each([
    ["devices", (b: Json) => b.devices.find((d: Json) => d.id === "d2").name],
    ["devices/d2", (b: Json) => b.name],
    ["devices/d2", (b: Json) => b.entities[0].device_name],
    ["entities/light.attic", (b: Json) => b.device_name],
    ["entities?domain=light", (b: Json) => b.entities[0].device_name],
  ])("GET %s uses the name the user gave the device", async (path, pick) => {
    expect(pick(JSON.parse(await get(path)))).toBe("Attic lamp");
  });

  it("searches by the user and the original name, sorts by the user name", async () => {
    const found = JSON.parse(await get("devices?search=attic"));
    expect(found.devices.map((d: { id: string }) => d.id)).toEqual(["d2"]);
    const original = JSON.parse(await get("devices?search=zigbee"));
    expect(original.devices.map((d: { id: string }) => d.id)).toEqual(["d2"]);
    const all = JSON.parse(await get("devices"));
    expect(all.devices.map((d: { id: string }) => d.id)).toEqual(["d2", "d1"]);
  });
});

describe("homeAssistantApi entities without a state", () => {
  it("finds a disabled entity by its registry name", async () => {
    Object.assign(registry.entities, {
      "light.x1": {
        entity_id: "light.x1",
        device_id: "d2",
        disabled_by: "user",
        name: null,
        original_name: "Reading light",
      },
    });
    const { entities } = JSON.parse(await get("entities?search=reading"));
    expect(entities.map((e: Json) => [e.entity_id, e.friendly_name])).toEqual([
      ["light.x1", "Reading light"],
    ]);
  });
});
