import type { AddressInfo } from "node:net";
import type os from "node:os";
import type { EntityMappingConfig } from "@home-assistant-matter-hub/common";
import express from "express";
import { describe, expect, it, vi } from "vitest";
import type { LoggerService } from "../core/app/logger.js";
import type { BridgeService } from "../services/bridges/bridge-service.js";
import type { HomeAssistantClient } from "../services/home-assistant/home-assistant-client.js";
import type { HomeAssistantRegistry } from "../services/home-assistant/home-assistant-registry.js";
import { diagnosticApi } from "./diagnostic-api.js";
import { logBuffer } from "./logs-api.js";

const FIXTURE: ReturnType<typeof os.networkInterfaces> = {
  lo: [
    {
      address: "127.0.0.1",
      netmask: "255.0.0.0",
      family: "IPv4",
      mac: "00:00:00:00:00:00",
      internal: true,
      cidr: "127.0.0.1/8",
    },
  ],
  enx001122334455: [
    {
      address: "192.168.7.20",
      netmask: "255.255.255.0",
      family: "IPv4",
      mac: "00:11:22:33:44:55",
      internal: false,
      cidr: "192.168.7.20/24",
    },
    {
      address: "fe90::1",
      netmask: "ffff:ffff:ffff:ffff::",
      family: "IPv6",
      mac: "00:11:22:33:44:55",
      internal: false,
      cidr: "fe90::1/64",
      scopeid: 2,
    },
    {
      address: "fd12:3456:789a::20",
      netmask: "ffff:ffff:ffff:ffff::",
      family: "IPv6",
      mac: "00:11:22:33:44:55",
      internal: false,
      cidr: "fd12:3456:789a::20/64",
      scopeid: 0,
    },
    {
      address: "2001:db8:1::20",
      netmask: "ffff:ffff:ffff:ffff::",
      family: "IPv6",
      mac: "00:11:22:33:44:55",
      internal: false,
      cidr: "2001:db8:1::20/64",
      scopeid: 0,
    },
  ],
};

vi.mock("node:os", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:os")>();
  const networkInterfaces = () => FIXTURE;
  return {
    ...real,
    networkInterfaces,
    default: { ...real, networkInterfaces },
  };
});

const sessionInfo = {
  sessions: [
    {
      id: 7,
      peerNodeId: "0x1234",
      fabricIndex: 1,
      compressedFabricId: "a5304e53616f4273",
      peerAddress: "192.168.7.46",
      subscriptionCount: 2,
      subscriptions: [],
      lastActiveMsAgo: 10,
      lastAnyActivityMsAgo: 10,
      lastImRequestMsAgo: 20,
      lastCommandImRequestMsAgo: null,
      subscribesLast30Min: 0,
      giveUpsLast30Min: 0,
      wedgeV2WouldRotate: false,
      isPeerActive: true,
      ageMsFromOpen: 1000,
    },
  ],
  totalSessions: 1,
  totalSubscriptions: 2,
  fabrics: [{ fabricIndex: 1, sessions: 1, subscriptions: 2 }],
  ignoredPeers: [
    {
      peerNodeId: "16",
      fabricIndex: 1,
      compressedFabricId: "a5304e53616f4273",
      peerAddress: "fd12:3456:789a::46",
      lastSeenMsAgo: 5,
    },
  ],
};

const bridge = {
  data: {
    id: "bridge-one",
    name: "Living Room",
    status: "running",
    port: 5540,
    deviceCount: 3,
    failedEntities: [],
  },
  getSessionInfo: () => sessionInfo,
};

const bridgeService = { bridges: [bridge] } as unknown as BridgeService;
const haClient = { connection: { connected: true } } as HomeAssistantClient;
const haRegistry = {
  entities: {},
  devices: {},
  states: {},
} as unknown as HomeAssistantRegistry;
const logger = {
  level: "DEBUG",
  protocolLevel: "INFO",
} as unknown as LoggerService;

async function withRouter(
  fn: (baseUrl: string) => Promise<void>,
  service = bridgeService,
  registry = haRegistry,
  mappings: {
    getMappingsForBridge(bridgeId: string): EntityMappingConfig[];
  } = {
    getMappingsForBridge: () => [],
  },
) {
  const app = express();
  app.use(
    "/diagnostic",
    diagnosticApi(
      service,
      haClient,
      registry,
      "1.2.3",
      Date.now(),
      logger,
      undefined,
      true,
      mappings,
    ),
  );
  const server = app.listen(0);
  await new Promise<void>((r) => server.once("listening", r));
  try {
    const { port } = server.address() as AddressInfo;
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

describe("diagnosticApi", () => {
  it("reports log level, network and per bridge sessions", async () => {
    await withRouter(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/diagnostic/export?anonymize=false`);
      expect(res.status).toBe(200);
      const report = await res.json();
      expect(report.logLevel).toBe("DEBUG");
      expect(report.protocolLogLevel).toBe("INFO");
      expect(report.network.interfaces.length).toBeGreaterThan(0);
      expect(report.network.checks.length).toBeGreaterThan(0);
      expect(report.bridges[0].sessions).toEqual(sessionInfo);
    });
  });

  it("redacts interface addresses when anonymized", async () => {
    await withRouter(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/diagnostic/export`);
      const report = await res.json();
      const nic = report.network.interfaces.find(
        (i: { internal: boolean }) => !i.internal,
      );
      expect(nic).toEqual({
        name: "enx[MAC]",
        ipv4: ["[IP]"],
        ipv6: ["[IPv6 link-local]", "[IPv6 ULA]", "[IPv6 GUA]"],
        mac: "[MAC]",
        internal: false,
      });
      const dump = JSON.stringify(report.network);
      for (const raw of [
        "192.168.7.20",
        "fe90::1",
        "fd12:3456:789a::20",
        "2001:db8:1::20",
        "00:11:22:33:44:55",
        "enx001122334455",
        "127.0.0.1",
      ]) {
        expect(dump).not.toContain(raw);
      }
      // Session diagnostics stay readable, the controller's address and
      // fabric id do not leak (#565).
      const sessions = report.bridges[0].sessions;
      expect(sessions.sessions[0].peerNodeId).toBe("0x1234");
      expect(sessions.sessions[0].peerAddress).toBe("[IP]");
      expect(sessions.ignoredPeers[0].peerAddress).toBe("[IPv6 ULA]");
      expect(sessions.sessions[0].compressedFabricId).toBe(
        sessions.ignoredPeers[0].compressedFabricId,
      );
      const sessionDump = JSON.stringify(sessions);
      for (const raw of [
        "192.168.7.46",
        "fd12:3456:789a::46",
        "a5304e53616f4273",
      ]) {
        expect(sessionDump).not.toContain(raw);
      }
    });
  });
});

// #589: names and ids of the user's entities stay out of a shared export
describe("diagnosticApi anonymized entity ids", () => {
  const part = (
    id: string,
    entityId: string | undefined,
    parts: object[] = [],
    mappedEntityIds?: string[],
  ) => ({
    id,
    entityId,
    mappedEntityIds,
    number: 2,
    type: { name: "OnOffLightDevice", deviceType: 0x100 },
    parts,
  });
  const entityBridge = {
    data: {
      id: "bridge-two",
      name: "Kitchen",
      status: "failed",
      statusReason: "light.kitchen_island stopped responding",
      port: 5541,
      deviceCount: 2,
      commissioning: {
        isCommissioned: true,
        fabrics: [{ fabricIndex: 1, label: "Max's Home", rootVendorId: 4937 }],
      },
      failedEntities: [
        {
          entityId: "switch.garage",
          reason: "Failed to create device switch.garage near light.kitchen",
          name: "Garage Door Opener",
          deviceName: "Shelly Garage",
          areaName: "Garage Area",
        },
      ],
    },
    server: {
      id: "bridge-two",
      number: 0,
      type: { name: "RootNode", deviceType: 0x16 },
      parts: [
        {
          id: "aggregator",
          number: 1,
          type: { name: "Aggregator", deviceType: 0x0e },
          parts: [
            part(
              "light_kitchen",
              "light.kitchen",
              [
                part("light_kitchen_power", undefined),
                part("light_kitchen_temp", undefined),
              ],
              ["sensor.kitchen_power"],
            ),
            part("light_kitchen_island", "light.kitchen_island"),
            // a custom name can be a plain word
            part("Lamp", "light.desk"),
            part("plugin_alarm", undefined),
            part("vacuum_robot", "vacuum.robot"),
            {
              ...part("vacuum_robot_roomsw_16", "vacuum.robot"),
              vacuumEndpointId: "vacuum_robot",
            },
          ],
        },
      ],
    },
    getSessionInfo: () => sessionInfo,
  };
  const service = {
    bridges: [entityBridge],
  } as unknown as BridgeService;
  // HA knows entities no bridge exposes, logs still name them
  const registry = {
    entities: {
      "light.kitchen": { entity_id: "light.kitchen" },
      "cover.attic": { entity_id: "cover.attic" },
    },
    states: { "sensor.porch": { entity_id: "sensor.porch" } },
    devices: {},
  } as unknown as HomeAssistantRegistry;
  const messages = [
    "Isolating entity light.kitchen_island due to runtime error",
    "Error initializing part bridge-two.aggregator.light_kitchen.onOff",
    "Mapped sensor.kitchen_power onto light_kitchen_power",
    "Error initializing part bridge-two.aggregator.switch_garage",
    "Skipped cover.attic and cover_attic, sensor.porch: not in the filter",
    "Lost light.kitchen.",
    "Lampshade stays, Lamp was renamed.",
    "Plugin device plugin_alarm armed",
    "Error initializing part bridge-two.aggregator.Attic_Fan",
    "Error initializing part bridge-two.aggregator.Attic_Fan.Attic_Fan_temp",
  ];

  async function exportReport(query: string) {
    const added = messages.map((message) => ({
      timestamp: "2026-12-16T00:00:00.000Z",
      level: "warn",
      message,
    }));
    logBuffer.entries.push(...added);
    try {
      let report: unknown;
      await withRouter(
        async (baseUrl) => {
          const res = await fetch(`${baseUrl}/diagnostic/export${query}`);
          report = await res.json();
        },
        service,
        registry,
        {
          // a custom name whose endpoint never mounted
          getMappingsForBridge: () => [
            { entityId: "fan.attic", customName: "Attic Fan" },
          ],
        },
      );
      return report as unknown as {
        bridges: {
          statusReason: string;
          commissioning: { fabrics: { label: string; rootVendorId: number }[] };
          failedEntities: Record<string, string>[];
          endpointTree: {
            id: string;
            parts: {
              id: string;
              parts: { id: string; parts: { id: string }[] }[];
            }[];
          };
        }[];
        recentLogs: { message: string }[];
      };
    } finally {
      logBuffer.entries = logBuffer.entries.filter((e) => !added.includes(e));
    }
  }

  it("masks entity and endpoint ids everywhere and drops the HA names", async () => {
    const report = await exportReport("");
    const [bridge] = report.bridges;
    const dump = JSON.stringify({ bridge, logs: report.recentLogs });
    for (const raw of [
      "kitchen",
      "garage",
      "attic",
      "Attic",
      "Max's",
      "porch",
      "Lamp was",
      "Garage Door Opener",
      "Shelly Garage",
      "Garage Area",
    ]) {
      expect(dump).not.toContain(raw);
    }
    expect(Object.keys(bridge.failedEntities[0]).sort()).toEqual([
      "entityId",
      "reason",
    ]);
    // the domain stays readable
    expect(bridge.failedEntities[0].entityId).toMatch(
      /^switch\.gara\*\*\*[0-9a-f]+$/,
    );

    const aggregator = bridge.endpointTree.parts[0];
    expect(aggregator.id).toBe("aggregator");
    const [light, island] = aggregator.parts;
    expect(light.id).toMatch(/^light\.kitc\*\*\*[0-9a-f]+$/);
    expect(island.id).toMatch(/^light\.kitc\*\*\*[0-9a-f]+$/);
    // a prefix of another id does not cut that id
    expect(island.id).not.toBe(light.id);
    expect(light.parts[0].id).toMatch(/^ligh\*\*\*[0-9a-f]+$/);

    // one entity, one masked id: endpoint, logs, reasons and status agree
    const logs = report.recentLogs.map((l) => l.message);
    expect(logs).toContain(
      `Isolating entity ${island.id} due to runtime error`,
    );
    expect(logs).toContain(
      `Error initializing part bridge-two.aggregator.${light.id}.onOff`,
    );
    expect(logs).toContain(
      `Error initializing part bridge-two.aggregator.${bridge.failedEntities[0].entityId}`,
    );
    expect(bridge.failedEntities[0].reason).toContain(light.id);
    expect(bridge.statusReason).toBe(`${island.id} stopped responding`);
  });

  it("masks whole ids only, unexposed entities too", async () => {
    const report = await exportReport("");
    const aggregator = report.bridges[0].endpointTree.parts[0];
    const [light, , lamp, alarm] = aggregator.parts;
    const logs = report.recentLogs.map((l) => l.message);

    // a sentence dot after an id
    expect(logs).toContain(`Lost ${light.id}.`);
    // a plain word id leaves longer words alone
    expect(lamp.id).toMatch(/^light\.desk\*\*\*[0-9a-f]+$/);
    expect(logs).toContain(`Lampshade stays, ${lamp.id} was renamed.`);
    // fixed plugin ids carry no user data
    expect(alarm.id).toBe("plugin_alarm");
    expect(logs).toContain("Plugin device plugin_alarm armed");
    // a room switch and a composed child keep their suffix on their own
    // parent's mask, so the tree tells them apart
    const [vacuum, roomSwitch] = aggregator.parts.slice(4);
    expect(vacuum.id).toMatch(/^vacuum\.robo\*\*\*[0-9a-f]+$/);
    expect(roomSwitch.id).toBe(`${vacuum.id}_roomsw_16`);
    expect(light.parts[1].id).toBe(`${light.id}_temp`);
    // a custom name id whose endpoint never mounted
    const fan = logs
      .map((l) => /aggregator\.(fan\.atti\*\*\*[0-9a-f]+)$/.exec(l)?.[1])
      .find(Boolean);
    expect(fan).toBeDefined();
    expect(logs).toContain(
      `Error initializing part bridge-two.aggregator.${fan}.${fan}_temp`,
    );
    // fabric labels are user text, the vendor stays
    const [fabric] = report.bridges[0].commissioning.fabrics;
    expect(fabric.label).toMatch(/^\*\*\*[0-9a-f]+$/);
    expect(fabric.rootVendorId).toBe(4937);
    // entities no bridge exposes, entity and endpoint form alike
    const skipped = logs.find((l) => l.startsWith("Skipped"));
    expect(skipped).toMatch(
      /^Skipped cover\.atti\*\*\*([0-9a-f]+) and cover\.atti\*\*\*\1, sensor\.porc\*\*\*[0-9a-f]+: not in the filter$/,
    );
  });

  it("leaves the export as is without anonymize", async () => {
    const report = await exportReport("?anonymize=false");
    const [bridge] = report.bridges;
    expect(bridge.failedEntities[0]).toEqual({
      entityId: "switch.garage",
      reason: "Failed to create device switch.garage near light.kitchen",
    });
    expect(bridge.endpointTree.parts[0].parts[0].id).toBe("light_kitchen");
    expect(bridge.statusReason).toBe("light.kitchen_island stopped responding");
    expect(report.recentLogs.map((l) => l.message)).toEqual(
      expect.arrayContaining(messages),
    );
  });
});
