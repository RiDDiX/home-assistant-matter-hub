import { act, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import {
  loadBridges,
  setBridgesFromWebSocket,
} from "../../state/bridges/bridge-actions.ts";
import { store } from "../../state/store.ts";
import { renderWithProviders } from "../../test/render.tsx";
import { EditBridgePage } from "./EditBridgePage.tsx";

vi.mock("../../routes.tsx", () => ({ navigation: {} }));
// Pulls in codemirror-json-schema, which does not load under vitest.
vi.mock("../../components/bridge/BridgeConfigEditor.tsx", () => ({
  BridgeConfigEditor: () => null,
}));

const loadFailed = loadBridges.rejected(new Error("HTTP 403"), "", undefined);

// Runs first, the shared store has no bridge list yet.
it("shows the load error instead of not found when the list failed to load", () => {
  store.dispatch(loadFailed);
  renderWithProviders(<EditBridgePage />);
  expect(
    screen.getByText("Could not load bridges: HTTP 403"),
  ).toBeInTheDocument();
  expect(screen.queryByText("Page not found")).not.toBeInTheDocument();
  expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
});

it("shows not found for a bridge missing from a loaded list, also after a failed reload", () => {
  store.dispatch(setBridgesFromWebSocket([]));
  renderWithProviders(<EditBridgePage />);
  expect(screen.getByText("Page not found")).toBeInTheDocument();
  act(() => {
    store.dispatch(loadFailed);
  });
  expect(screen.getByText("Page not found")).toBeInTheDocument();
});
