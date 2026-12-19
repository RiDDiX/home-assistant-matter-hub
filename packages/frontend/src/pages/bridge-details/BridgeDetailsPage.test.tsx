import type {
  BridgeDataWithMetadata,
  EndpointData,
} from "@home-assistant-matter-hub/common";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  loadBridges,
  setBridgesFromWebSocket,
} from "../../state/bridges/bridge-actions.ts";
import { store } from "../../state/store.ts";
import { renderWithProviders } from "../../test/render.tsx";
import {
  BridgeDetailsPage,
  ServerModeRecommendation,
} from "./BridgeDetailsPage.tsx";

vi.mock("../../components/bridge/ControllerIcon.tsx", () => ({
  ControllerIcon: () => null,
}));
vi.mock("../../routes.tsx", () => ({ navigation: {} }));
beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(() => new Promise(() => {})),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
});

const loadFailed = loadBridges.rejected(new Error("HTTP 403"), "", undefined);

// Runs first, the shared store has no bridge list yet.
it("shows the load error instead of not found when the list failed to load", () => {
  store.dispatch(loadFailed);
  renderWithProviders(<BridgeDetailsPage />);
  expect(
    screen.getByText("Could not load bridges: HTTP 403"),
  ).toBeInTheDocument();
  expect(screen.queryByText("Page not found")).not.toBeInTheDocument();
});

it("shows not found for a bridge missing from a loaded list, also after a failed reload", () => {
  store.dispatch(setBridgesFromWebSocket([]));
  renderWithProviders(<BridgeDetailsPage />);
  expect(screen.getByText("Page not found")).toBeInTheDocument();
  act(() => {
    store.dispatch(loadFailed);
  });
  expect(screen.getByText("Page not found")).toBeInTheDocument();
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
