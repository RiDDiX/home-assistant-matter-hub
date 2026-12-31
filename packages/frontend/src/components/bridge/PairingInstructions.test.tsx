import type { BridgeDataWithMetadata } from "@home-assistant-matter-hub/common";
import { fireEvent, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderWithProviders } from "../../test/render.tsx";
import { BridgeDetails } from "./BridgeDetails.tsx";
import { PairingInstructions } from "./PairingInstructions.tsx";

vi.mock("./ControllerIcon.tsx", () => ({ ControllerIcon: () => null }));
vi.mock("../fabric/FabricIcon.tsx", () => ({ FabricIcon: () => null }));
vi.mock("../../routes.tsx", () => ({ navigation: {} }));
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("PairingInstructions", () => {
  it("lists all three hubs on an unpaired bridge", () => {
    renderWithProviders(<PairingInstructions alreadyPaired={false} />);

    expect(screen.getByText("Apple Home")).toBeInTheDocument();
    expect(screen.getByText("Google Home")).toBeInTheDocument();
    expect(screen.getByText("Alexa")).toBeInTheDocument();
    expect(
      screen.queryByText(/Add Another Controller/i),
    ).not.toBeInTheDocument();
  });

  it("mentions Add Another Controller when already paired", () => {
    renderWithProviders(<PairingInstructions alreadyPaired />);

    expect(screen.getByText(/Add Another Controller/i)).toBeInTheDocument();
    expect(screen.getByText("Apple Home")).toBeInTheDocument();
    expect(screen.getByText("Google Home")).toBeInTheDocument();
    expect(screen.getByText("Alexa")).toBeInTheDocument();
  });

  // the dialog covers the card, so it needs its own steps
  it("shows the steps in the Add Another Controller dialog", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("{}")),
    );
    const bridge = {
      id: "b1",
      name: "Living Room",
      status: "running",
      filter: { include: [], exclude: [] },
      commissioning: {
        isCommissioned: true,
        qrPairingCode: "MT:X",
        manualPairingCode: "123",
        fabrics: [],
      },
    } as unknown as BridgeDataWithMetadata;
    renderWithProviders(<BridgeDetails bridge={bridge} />);

    fireEvent.click(
      screen.getByRole("button", { name: "Add Another Controller" }),
    );

    const dialog = within(await screen.findByRole("dialog"));
    expect(dialog.getByText("Tap Add, then Device.")).toBeInTheDocument();
    expect(dialog.queryByText(/already paired/)).not.toBeInTheDocument();
  });
});
