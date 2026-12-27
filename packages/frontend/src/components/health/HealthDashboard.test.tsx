import { act, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderWithProviders } from "../../test/render.tsx";
import { HealthDashboard } from "./HealthDashboard.tsx";

const health = {
  status: "healthy",
  version: "1.2.3",
  uptime: 60,
  services: {
    homeAssistant: { connected: true },
    bridges: { total: 0, running: 0, stopped: 0, failed: 0 },
  },
  bridgeDetails: [],
  recovery: { enabled: true, recoveryCount: 0 },
};

function stubHealth(status: number, body: string) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) =>
      url === "api/health/detailed"
        ? new Response(body, { status })
        : new Response("[]"),
    ),
  );
}

describe("HealthDashboard", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("shows the server's reason when health cannot be loaded", async () => {
    const text = "Configure HTTP authentication to access HAMH remotely.";
    stubHealth(403, text);
    renderWithProviders(<HealthDashboard />);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      `Failed to fetch health status: Request failed (HTTP 403: ${text})`,
    );
  });

  it("keeps the loaded data when a background refresh fails", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    stubHealth(200, JSON.stringify(health));
    renderWithProviders(<HealthDashboard />);
    await screen.findByText("1.2.3");

    stubHealth(500, JSON.stringify({ error: "Internal server error" }));
    act(() => {
      vi.advanceTimersByTime(10_000);
    });

    expect(
      await screen.findByText(
        "Failed to fetch health status: Internal server error",
      ),
    ).toBeInTheDocument();
    expect(screen.getByText("1.2.3")).toBeInTheDocument();
  });
});
