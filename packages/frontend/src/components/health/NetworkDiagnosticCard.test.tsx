import { screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { renderWithProviders } from "../../test/render.tsx";
import { NetworkDiagnosticCard } from "./NetworkDiagnosticCard.tsx";

afterEach(() => {
  vi.unstubAllGlobals();
});

it("shows an info check in blue and does not count it as a warning", async () => {
  const body = {
    timestamp: "2027-01-01T00:00:00.000Z",
    interfaces: [],
    checks: [
      { name: "external_interface", status: "pass", message: "ok" },
      { name: "global_ipv6", status: "info", message: "global IPv6" },
      { name: "host_networking", status: "warn", message: "no host network" },
    ],
    matterConfig: { boundInterface: null, ipv4Enabled: true },
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify(body))),
  );

  renderWithProviders(<NetworkDiagnosticCard />);

  expect(await screen.findByText("1 warning")).toBeInTheDocument();
  const [info, warning] = screen.getAllByRole("alert");
  expect(info).toHaveTextContent("global IPv6");
  expect(info).toHaveClass("MuiAlert-colorInfo");
  expect(warning).toHaveTextContent("no host network");
  expect(warning).toHaveClass("MuiAlert-colorWarning");
});
