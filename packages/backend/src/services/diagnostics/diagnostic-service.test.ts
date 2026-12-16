import { describe, expect, it } from "vitest";
import type { BridgeService } from "../bridges/bridge-service.js";
import { DiagnosticService } from "./diagnostic-service.js";

const part = {
  state: {
    homeAssistantEntity: {
      entity: { entity_id: "lock.front", state: { state: "locked" } },
    },
    doorLock: {},
  },
};

describe("DiagnosticService", () => {
  it("lists the entities of a server mode bridge", () => {
    const bridgeService = {
      bridges: [
        {
          data: { id: "b1", name: "Lock", status: "running", deviceCount: 1 },
          server: { parts: [part] },
          entityNames: (id: string) =>
            id === "lock.front"
              ? { name: "Front Door", deviceName: "Nuki", areaName: "Hall" }
              : {},
        },
      ],
    } as unknown as BridgeService;
    const [bridge] = new DiagnosticService(bridgeService).getSnapshot().bridges;
    expect(bridge.entities.map((e) => e.entityId)).toEqual(["lock.front"]);
    expect(bridge.entities[0].matterClusters).toEqual(["doorLock"]);
    expect(bridge.entities[0]).toMatchObject({
      name: "Front Door",
      deviceName: "Nuki",
      areaName: "Hall",
    });
  });

  it("reports server mode turned on by appleAdaptiveTemperature", () => {
    const bridgeService = {
      bridges: [
        {
          data: {
            id: "b1",
            name: "Thermostat",
            status: "running",
            deviceCount: 1,
            featureFlags: { appleAdaptiveTemperature: true },
          },
          server: { parts: [] },
          entityNames: () => ({}),
        },
      ],
    } as unknown as BridgeService;
    const [bridge] = new DiagnosticService(bridgeService).getSnapshot().bridges;
    expect(bridge.serverMode).toBe(true);
    expect(bridge.featureFlags).toEqual({ appleAdaptiveTemperature: true });
  });
});
