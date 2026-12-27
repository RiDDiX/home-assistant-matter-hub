import type { EndpointData } from "@home-assistant-matter-hub/common";
import { screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { renderWithProviders } from "../../test/render.tsx";
import {
  EntityContext,
  endpointMatchesSearch,
  entityContext,
  getEndpointDisplayName,
} from "./EndpointName.tsx";

// #589: a device in the UI traces back to its HA name, device and area
// #580: the backend sends the entity name, the Matter label stays as it is

function endpoint(
  nodeLabel: string,
  opts: { friendlyName?: string; entityName?: string } = {},
): EndpointData {
  return {
    id: { global: "aggregator.light_island", local: "light_island" },
    type: { name: "OnOffLightDevice", id: "0x0100" },
    endpoint: 2,
    areaName: "Kitchen",
    entityName: opts.entityName,
    parts: [],
    state: {
      bridgedDeviceBasicInformation: { nodeLabel },
      homeAssistantEntity: {
        entity: {
          entity_id: "light.island",
          deviceRegistry: {
            id: "d1",
            name: "Hue",
            name_by_user: "Ceiling Hub",
          },
          state: { attributes: { friendly_name: opts.friendlyName } },
        },
      },
    },
  };
}

const LONG = "Kitchen Island Pendant Light Over The Counter";

describe("getEndpointDisplayName", () => {
  it("shows the entity name the backend sends, uncut", () => {
    const cut = `${LONG.slice(0, 29)}...`;
    expect(getEndpointDisplayName(endpoint(cut, { entityName: LONG }))).toBe(
      LONG,
    );
    expect(
      getEndpointDisplayName(
        endpoint("Ceiling Hub Pendant", { entityName: "Pendant" }),
      ),
    ).toBe("Pendant");
  });

  it("keeps the Matter label of an endpoint without its own entity", () => {
    // a room switch or a plugin device
    expect(getEndpointDisplayName(endpoint("Kitchen"))).toBe("Kitchen");
  });

  it("falls back to the endpoint id when the label is empty", () => {
    expect(getEndpointDisplayName(endpoint(""))).toBe("light_island");
  });
});

describe("endpointMatchesSearch", () => {
  const ep = endpoint("Island Pendant", {
    friendlyName: "Island Light",
    entityName: "Pendant",
  });

  it.each([
    ["entity name", "pendant"],
    ["Matter label", "island pend"],
    ["friendly name", "island light"],
    ["entity_id", "light.isl"],
    ["device name", "CEILING"],
    ["area", "kitchen"],
    ["extra field", "living"],
  ])("matches by %s", (_, term) => {
    expect(endpointMatchesSearch(ep, term, "Living Room")).toBe(true);
  });

  it("rejects what matches nothing", () => {
    expect(endpointMatchesSearch(ep, "garage", "Living Room")).toBe(false);
  });
});

describe("entityContext", () => {
  it("joins device and area and leaves out the device when it is the title", () => {
    expect(entityContext("Lamp", "Hue", "Kitchen")).toBe("Hue · Kitchen");
    expect(entityContext("Hue", "Hue", "Kitchen")).toBe("Kitchen");
    expect(entityContext("Lamp", "Hue")).toBe("Hue");
    expect(entityContext("Hue", "Hue")).toBeUndefined();
  });

  it("renders nothing when both are missing", () => {
    const { container } = renderWithProviders(<EntityContext name="Lamp" />);
    expect(container).toBeEmptyDOMElement();
    renderWithProviders(
      <EntityContext name="Lamp" deviceName="Hue" areaName="Kitchen" />,
    );
    expect(screen.getByText("Hue · Kitchen")).toBeInTheDocument();
  });
});
