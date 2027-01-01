import {
  type BridgeDataWithMetadata,
  BridgeStatus,
} from "@home-assistant-matter-hub/common";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchBridges } from "../../api/bridges.ts";
import { fetchDevices } from "../../api/devices.ts";
import { fetchEntityCheck } from "../../api/entity-check.ts";
import { fetchEntityMappings } from "../../api/entity-mappings.ts";
import { updateBridgeFromWebSocket } from "../../state/bridges/bridge-actions.ts";
import { store } from "../../state/store.ts";
import { renderWithProviders } from "../../test/render.tsx";
import { DevicesPage } from "./DevicesPage.tsx";

vi.mock("../../api/bridges.ts");
vi.mock("../../api/devices.ts");
vi.mock("../../api/entity-check.ts");
vi.mock("../../api/entity-mappings.ts");

const bridge = {
  id: "b1",
  name: "Living Room",
  status: BridgeStatus.Running,
  deviceCount: 3,
} as BridgeDataWithMetadata;

describe("DevicesPage", () => {
  it("reloads a bridge's devices only when its status changes", async () => {
    vi.mocked(fetchBridges).mockResolvedValue([bridge]);
    vi.mocked(fetchDevices).mockReturnValue(new Promise(() => {}));
    renderWithProviders(<DevicesPage />);
    await waitFor(() => expect(fetchDevices).toHaveBeenCalledTimes(1));

    act(() => {
      store.dispatch(updateBridgeFromWebSocket({ ...bridge, name: "Den" }));
    });
    expect(fetchDevices).toHaveBeenCalledTimes(1);

    act(() => {
      store.dispatch(
        updateBridgeFromWebSocket({ ...bridge, status: BridgeStatus.Starting }),
      );
    });
    expect(fetchDevices).toHaveBeenCalledTimes(2);
  });

  describe("entity check", { timeout: 20_000 }, () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it("leads from a missing device to its mapping", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response('{"entities":[]}')),
      );
      vi.mocked(fetchBridges).mockResolvedValue([bridge]);
      vi.mocked(fetchDevices).mockResolvedValue({
        type: { name: "Aggregator" },
        endpoint: 1,
        parts: [],
      } as never);
      vi.mocked(fetchEntityCheck).mockResolvedValue({
        entityId: "light.desk",
        bridges: [
          {
            bridgeId: "b1",
            bridgeName: "Living Room",
            reason: "mapping_disabled",
          },
        ],
      });
      vi.mocked(fetchEntityMappings).mockResolvedValue({
        bridgeId: "b1",
        mappings: [{ entityId: "light.desk", disabled: true }],
      } as never);
      renderWithProviders(<DevicesPage />);

      // in the header and under "No devices found"
      const buttons = await screen.findAllByRole("button", {
        name: "Device missing?",
      });
      expect(buttons).toHaveLength(2);
      fireEvent.click(buttons[1]);
      fireEvent.change(
        screen.getByRole("combobox", { name: "Home Assistant entity" }),
        { target: { value: "light.desk" } },
      );
      fireEvent.click(screen.getByRole("button", { name: "Check" }));
      fireEvent.click(
        await screen.findByRole("button", { name: "Open mapping" }),
      );

      expect(await screen.findByText("Edit: light.desk")).toBeInTheDocument();
      expect(fetchEntityMappings).toHaveBeenCalledWith("b1");
      await waitFor(() =>
        expect(
          screen.queryByRole("button", { name: "Check" }),
        ).not.toBeInTheDocument(),
      );
    });
  });
});
