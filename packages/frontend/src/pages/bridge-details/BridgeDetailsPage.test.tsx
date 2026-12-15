import type {
  BridgeDataWithMetadata,
  EndpointData,
} from "@home-assistant-matter-hub/common";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { renderWithProviders } from "../../test/render.tsx";
import { ServerModeRecommendation } from "./BridgeDetailsPage.tsx";

vi.mock("../../components/bridge/ControllerIcon.tsx", () => ({
  ControllerIcon: () => null,
}));
vi.mock("../../routes.tsx", () => ({ navigation: {} }));
afterEach(() => {
  vi.unstubAllGlobals();
});

it("offers an app restart after saving server mode and waits for the user", async () => {
  const fetch = vi.fn(async () => new Response("{}"));
  vi.stubGlobal("fetch", fetch);
  const bridge = {
    id: "vacuum",
    name: "Vacuum",
    port: 5540,
    filter: { include: [], exclude: [] },
    featureFlags: {},
  } as unknown as BridgeDataWithMetadata;
  const devices = {
    type: { name: "Aggregator" },
    parts: [{ type: { name: "RoboticVacuumCleaner" }, parts: [] }],
  } as unknown as EndpointData;
  const { rerender } = renderWithProviders(
    <ServerModeRecommendation bridge={bridge} devices={devices} />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Enable Server Mode" }));
  await screen.findByText(/Restart the entire HAMH application/);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledWith(
    "api/matter/bridges/vacuum",
    expect.objectContaining({
      method: "PUT",
      body: expect.stringContaining('"serverMode":true'),
    }),
  );
  rerender(
    <ServerModeRecommendation
      bridge={{ ...bridge, featureFlags: { serverMode: true } }}
      devices={devices}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Restart Now" }));
  await waitFor(() =>
    expect(fetch).toHaveBeenCalledWith("api/backup/restart", {
      method: "POST",
    }),
  );
});
