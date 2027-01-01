import type { AddressInfo } from "node:net";
import express from "express";
import { expect, it } from "vitest";
import type { BridgeService } from "../services/bridges/bridge-service.js";
import type { HomeAssistantClient } from "../services/home-assistant/home-assistant-client.js";
import { healthApi } from "./health-api.js";

it("reports the last command of each controller", async () => {
  const lastCommands = [
    { fabricIndex: 1, peerNodeId: "7", lastCommandMsAgo: 5_000 },
  ];
  const bridge = {
    data: { id: "b", name: "Bridge", status: "running", port: 5540 },
    getSessionInfo: () => ({
      sessions: [],
      totalSessions: 0,
      totalSubscriptions: 0,
      fabrics: [],
      ignoredPeers: [],
      lastCommands,
    }),
    getExposedDeviceTypes: () => [],
  };
  const app = express();
  app.use(
    healthApi(
      { bridges: [bridge] } as unknown as BridgeService,
      { connection: { connected: true } } as HomeAssistantClient,
      "1.2.3",
      Date.now(),
    ),
  );
  const server = app.listen(0);
  await new Promise<void>((r) => server.once("listening", r));
  try {
    const { port } = server.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}/detailed`);
    const health = await res.json();
    expect(health.bridgeDetails[0].connectivity.lastCommands).toEqual(
      lastCommands,
    );
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});
