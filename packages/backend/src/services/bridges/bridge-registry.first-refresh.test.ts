import { HomeAssistantMatcherType } from "@home-assistant-matter-hub/common";
import { describe, expect, it } from "vitest";
import type { HomeAssistantRegistry } from "../home-assistant/home-assistant-registry.js";
import type { BridgeDataProvider } from "./bridge-data-provider.js";
import { BridgeRegistry } from "./bridge-registry.js";

// A throwing first refresh kept the bridge from being built at all.

describe("BridgeRegistry constructor", () => {
  it("survives a filter that times out on the first refresh", () => {
    const id = `sensor.${"a".repeat(37)}x`;
    expect(id).toHaveLength(45);
    const create = () =>
      new BridgeRegistry(
        {
          areas: new Map(),
          devices: {},
          entities: { [id]: { entity_id: id } },
          labels: [],
          states: {},
        } as unknown as HomeAssistantRegistry,
        {
          name: "Test",
          featureFlags: {},
          filter: {
            include: [
              { type: HomeAssistantMatcherType.Regex, value: "(a+)+$" },
            ],
            exclude: [],
            includeMode: "any",
          },
        } as unknown as BridgeDataProvider,
      );

    expect(create).not.toThrow();
  }, 15_000);
});
