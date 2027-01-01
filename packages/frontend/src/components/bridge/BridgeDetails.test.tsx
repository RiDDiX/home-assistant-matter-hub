import type { BridgeDataWithMetadata } from "@home-assistant-matter-hub/common";
import { screen, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { renderWithProviders } from "../../test/render.tsx";
import { BridgeDetails, FailedEntities } from "./BridgeDetails.tsx";

vi.mock("../../routes.tsx", () => ({ navigation: {} }));
vi.mock("./ControllerIcon.tsx", () => ({ ControllerIcon: () => null }));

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

it("shows a refused pairing in the pairing card until it is cleared", () => {
  const bridge = {
    id: "b1",
    name: "Living Room",
    filter: { include: [], exclude: [] },
    commissioning: {
      isCommissioned: false,
      qrPairingCode: "MT:X",
      manualPairingCode: "1234",
      fabrics: [],
    },
  } as unknown as BridgeDataWithMetadata;
  const at = "2027-01-01T10:00:00.000Z";

  const { rerender } = renderWithProviders(
    <BridgeDetails bridge={{ ...bridge, pairingRefusedAt: at }} />,
  );

  const alert = screen.getByRole("alert");
  expect(alert).toHaveTextContent(new Date(at).toLocaleString());
  expect(alert).toHaveTextContent(/only accepts CSA certified products/);
  expect(alert).toHaveTextContent(/pairing was cancelled/);
  expect(alert).toHaveClass("MuiAlert-colorWarning");
  expect(within(alert).getByRole("link")).toHaveAttribute(
    "href",
    "https://riddix.github.io/home-assistant-matter-hub/guides/connectivity-issues#controllers-that-only-pair-with-csa-certified-products",
  );

  rerender(<BridgeDetails bridge={bridge} />);
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});
