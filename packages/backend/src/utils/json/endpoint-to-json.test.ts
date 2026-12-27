import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Environment, VariableService } from "@matter/general";
import { Endpoint, VendorId } from "@matter/main";
import { ServerNode } from "@matter/main/node";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AggregatorEndpoint } from "../../matter/endpoints/aggregator-endpoint.js";
import { createCameraEndpointType } from "../../plugins/builtin/camera/camera-endpoint.js";
import { WebRtcBridge } from "../../plugins/builtin/camera/webrtc-bridge.js";
import { endpointToJson, safeClone } from "./endpoint-to-json.js";

// #155: the camera state holds the WebRtcBridge, the devices API printed its token

let dir: string;
let env: Environment;
let server: ServerNode | undefined;
let counter = 0;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hamh-endpoint-json-"));
  env = new Environment("test", Environment.default);
  env.get(VariableService).set("storage.path", dir);
});

afterEach(async () => {
  await server?.close().catch(() => {});
  server = undefined;
  rmSync(dir, { recursive: true, force: true });
});

async function mount(type: unknown): Promise<ServerNode> {
  server = await ServerNode.create({
    // biome-ignore lint/suspicious/noExplicitAny: env valid at runtime
    environment: env as any,
    id: `endpoint-json-node-${counter++}`,
    network: { port: 0 },
    commissioning: { passcode: 20202021, discriminator: 3840 },
    basicInformation: { vendorId: VendorId(0xfff1), productId: 0x8000 },
  });
  const aggregator = new AggregatorEndpoint("aggregator");
  await server.add(aggregator);
  await aggregator.add(new Endpoint(type as never, { id: "camera" }));
  return server;
}

describe("endpointToJson", () => {
  it("keeps the camera bridge credentials out of the devices JSON", async () => {
    const bridge = new WebRtcBridge({
      haUrl: "http://supervisor/core",
      haToken: "super-secret-token",
    });
    const node = await mount(createCameraEndpointType(bridge, "camera.front"));

    const json = JSON.stringify(endpointToJson(node));

    expect(json).not.toContain("super-secret-token");
    expect(json).not.toContain("http://supervisor/core");
    // nothing enumerable on the bridge, a later connection cannot leak either
    expect(json).toContain('"bridge":{}');
    await bridge.close();
  });

  it("redacts state keys that look like credentials", async () => {
    const fake = {
      haToken: "leaky",
      snapshot: async () => new Uint8Array(0),
    } as unknown as WebRtcBridge;
    const node = await mount(createCameraEndpointType(fake, "camera.side"));

    const json = JSON.stringify(endpointToJson(node));

    expect(json).not.toContain("leaky");
    expect(json).toContain("[redacted]");
  });
});

describe("endpointToJson HA names (#589)", () => {
  const deviceRegistry = {
    id: "d1",
    name: "Hue Bulb",
    name_by_user: "Island Lamp",
    serial_number: "SN-123",
    configuration_url: "http://10.0.0.5/setup",
    identifiers: [["hue", "abc"]],
    connections: [["mac", "aa:bb:cc:dd:ee:ff"]],
  };
  const entityPart = (id: string, entityId: string) => ({
    id,
    number: 2,
    type: { name: "OnOffLightDevice", deviceType: 0x100 },
    state: {
      homeAssistantEntity: {
        entity: { entity_id: entityId, deviceRegistry: { ...deviceRegistry } },
      },
    },
    parts: [],
  });
  const root = {
    id: "node",
    number: 0,
    type: { name: "RootNode", deviceType: 0x16 },
    state: {},
    parts: [
      {
        id: "aggregator",
        number: 1,
        type: { name: "Aggregator", deviceType: 0x0e },
        state: {},
        parts: [
          {
            ...entityPart("light_island", "light.island"),
            parts: [entityPart("light_island_sub", "sensor.island_power")],
          },
        ],
      },
    ],
  };
  const areas: Record<string, string> = {
    "light.island": "Kitchen",
    "sensor.island_power": "Garage",
  };

  it("sets the area and the uncut name per endpoint, nested ones too", () => {
    const json = endpointToJson(
      root as unknown as Endpoint,
      undefined,
      (entityId) => ({ name: `${entityId} name`, areaName: areas[entityId] }),
    );
    const aggregator = json.parts[0];
    const light = aggregator.parts[0];
    expect(json.areaName).toBeUndefined();
    expect(aggregator.areaName).toBeUndefined();
    expect(aggregator.entityName).toBeUndefined();
    expect(light.areaName).toBe("Kitchen");
    expect(light.entityName).toBe("light.island name");
    expect(light.parts[0].areaName).toBe("Garage");
    expect(light.parts[0].entityName).toBe("sensor.island_power name");
  });

  it("drops device identity fields the UI never reads, the live state keeps them", () => {
    const text = JSON.stringify(
      endpointToJson(root as unknown as Endpoint, undefined, () => ({})),
    );
    for (const raw of [
      "SN-123",
      "10.0.0.5",
      "aa:bb:cc:dd:ee:ff",
      "serial_number",
      "configuration_url",
      "identifiers",
      "connections",
    ]) {
      expect(text).not.toContain(raw);
    }
    expect(text).toContain('"name_by_user":"Island Lamp"');
    expect(
      root.parts[0].parts[0].state.homeAssistantEntity.entity.deviceRegistry
        .serial_number,
    ).toBe("SN-123");
  });
});

describe("safeClone", () => {
  it("redacts entity_picture, its URL carries the proxy token", () => {
    const clone = safeClone({
      friendly_name: "TV",
      entity_picture: "/api/media_player_proxy/media_player.tv?token=abc123",
    });

    expect(clone).toEqual({
      friendly_name: "TV",
      entity_picture: "[redacted]",
    });
  });
});
