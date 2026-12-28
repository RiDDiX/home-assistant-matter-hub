import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as bridgesApi from "../../api/bridges.ts";
import { NotificationsProvider } from "../../components/notifications/notifications-provider.tsx";
import i18n from "../../i18n/index.ts";
import { renderWithProviders } from "../../test/render.tsx";
import { DashboardPage } from "./DashboardPage.tsx";

vi.mock("../../api/bridges.ts");
vi.mock("../../routes.tsx", () => ({
  navigation: { bridge: (id: string) => `/bridges/${id}` },
}));

const health = {
  status: "healthy",
  version: "1.0.0",
  uptime: 60,
  services: {
    homeAssistant: { connected: true },
    bridges: { total: 1, running: 1, stopped: 0, failed: 0 },
  },
  bridgeDetails: [
    {
      id: "b1",
      name: "Living Room",
      status: "running",
      deviceCount: 3,
      fabricCount: 1,
      failedEntityCount: 0,
      priority: 100,
    },
  ],
};

function stubHealth(status: number, body = JSON.stringify(health)) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) =>
      url === "api/health/detailed"
        ? new Response(body, { status })
        : { ok: false, status: 404, json: async () => ({}) },
    ),
  );
}

// Full page render, past 5 s under full suite load.
describe("DashboardPage", { timeout: 20_000 }, () => {
  afterEach(async () => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    await i18n.changeLanguage("en");
  });

  it("shows an error instead of the first-run onboarding when health fails", async () => {
    stubHealth(500, "");
    renderWithProviders(<DashboardPage />);

    expect(
      await screen.findByText(
        "Unable to load health status: Request failed (HTTP 500)",
      ),
    ).toBeInTheDocument();
    expect(
      screen.queryByText("Welcome to Home Assistant Matter Hub"),
    ).not.toBeInTheDocument();
  });

  it("shows the text of a 403 until a refresh succeeds", async () => {
    const text = "Configure HTTP authentication to access HAMH remotely.";
    stubHealth(403, text);
    renderWithProviders(<DashboardPage />);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      `Unable to load health status: Request failed (HTTP 403: ${text})`,
    );

    stubHealth(200);
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(
      await screen.findByRole("button", { name: "Stop All" }),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Unable to load/)).not.toBeInTheDocument();
  });

  it("keeps the loaded data when a background refresh fails", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    stubHealth(200);
    renderWithProviders(<DashboardPage />);
    await screen.findByRole("button", { name: "Stop All" });

    stubHealth(500, "");
    await act(async () => {
      vi.advanceTimersByTime(15_000);
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    expect(fetch).toHaveBeenCalledWith("api/health/detailed");
    expect(
      screen.getByRole("button", { name: "Stop All" }),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Unable to load/)).not.toBeInTheDocument();
  });

  it("asks before stopping every bridge", async () => {
    stubHealth(200);
    vi.mocked(bridgesApi.stopAllBridges).mockResolvedValue({
      success: true,
      count: 1,
    });
    renderWithProviders(<DashboardPage />);

    fireEvent.click(await screen.findByRole("button", { name: "Stop All" }));
    expect(bridgesApi.stopAllBridges).not.toHaveBeenCalled();

    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Stop all bridges?");
    const stopButtons = screen.getAllByRole("button", { name: "Stop All" });
    fireEvent.click(stopButtons[stopButtons.length - 1]);

    await waitFor(() =>
      expect(bridgesApi.stopAllBridges).toHaveBeenCalledTimes(1),
    );
  });

  it.each([
    ["en", "Start All", "Start failed"],
    ["de", "Alle starten", "Starten fehlgeschlagen"],
  ])("names a failed bulk action in %s", async (lng, button, message) => {
    await i18n.changeLanguage(lng);
    stubHealth(200);
    vi.mocked(bridgesApi.startAllBridges).mockRejectedValue("no error object");
    renderWithProviders(
      <NotificationsProvider>
        <DashboardPage />
      </NotificationsProvider>,
    );

    fireEvent.click(await screen.findByRole("button", { name: button }));

    expect(await screen.findByText(message)).toBeInTheDocument();
  });

  it("still renders when site storage is blocked", async () => {
    stubHealth(200);
    const getItem = vi
      .spyOn(Storage.prototype, "getItem")
      .mockImplementation(() => {
        throw new DOMException("blocked", "SecurityError");
      });
    try {
      renderWithProviders(<DashboardPage />);
      expect(
        await screen.findByRole("button", { name: "Stop All" }),
      ).toBeInTheDocument();
    } finally {
      getItem.mockRestore();
    }
  });
});
