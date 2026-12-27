import { screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { loadBridges } from "../../state/bridges/bridge-actions.ts";
import { store } from "../../state/store.ts";
import { renderWithProviders } from "../../test/render.tsx";
import { CreateBridgePage } from "./CreateBridgePage.tsx";

vi.mock("../../routes.tsx", () => ({ navigation: { faq: {} } }));
// Pulls in codemirror-json-schema, which does not load under vitest.
vi.mock("../../components/bridge/BridgeConfigEditor.tsx", () => ({
  BridgeConfigEditor: () => <form aria-label="bridge" />,
}));

it("shows the load error, no form and no spinner when the used ports are unknown", () => {
  store.dispatch(loadBridges.rejected(new Error("HTTP 403"), "", undefined));
  renderWithProviders(<CreateBridgePage />);
  expect(
    screen.getByText("Could not load bridges: HTTP 403"),
  ).toBeInTheDocument();
  expect(screen.queryByRole("form")).not.toBeInTheDocument();
  expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
});
