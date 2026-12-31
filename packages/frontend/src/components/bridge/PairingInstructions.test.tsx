import { screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { renderWithProviders } from "../../test/render.tsx";
import { PairingInstructions } from "./PairingInstructions.tsx";

vi.mock("./ControllerIcon.tsx", () => ({ ControllerIcon: () => null }));

describe("PairingInstructions", () => {
  it("lists all three hubs on an unpaired bridge", () => {
    renderWithProviders(<PairingInstructions alreadyPaired={false} />);

    expect(screen.getByText("Apple Home")).toBeInTheDocument();
    expect(screen.getByText("Google Home")).toBeInTheDocument();
    expect(screen.getByText("Alexa")).toBeInTheDocument();
    expect(screen.queryByText(/Add Another Controller/i)).not.toBeInTheDocument();
  });

  it("mentions Add Another Controller when already paired", () => {
    renderWithProviders(<PairingInstructions alreadyPaired />);

    expect(screen.getByText(/Add Another Controller/i)).toBeInTheDocument();
    expect(screen.getByText("Apple Home")).toBeInTheDocument();
    expect(screen.getByText("Google Home")).toBeInTheDocument();
    expect(screen.getByText("Alexa")).toBeInTheDocument();
  });
});