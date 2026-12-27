import type { BridgeDataWithMetadata } from "@home-assistant-matter-hub/common";
import { screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { renderWithProviders } from "../../test/render.tsx";
import { FailedEntities } from "./BridgeDetails.tsx";

vi.mock("../../routes.tsx", () => ({ navigation: {} }));

// #589: a failed entity names the HA entity it belongs to
it("lists a failed entity with its name, device, area and entity_id", () => {
  const bridge = {
    id: "b1",
    name: "Living Room",
    failedEntities: [
      {
        entityId: "light.island",
        reason: "Behavior initialization failure",
        name: "Island Light",
        deviceName: "Ceiling Hub",
        areaName: "Kitchen",
      },
      { entityId: "switch.gone", reason: "Not found" },
    ],
  } as unknown as BridgeDataWithMetadata;

  renderWithProviders(<FailedEntities bridge={bridge} />);

  expect(screen.getByText("Island Light (light.island)")).toBeInTheDocument();
  expect(screen.getByText("Ceiling Hub · Kitchen")).toBeInTheDocument();
  expect(screen.getByText("switch.gone")).toBeInTheDocument();
});
