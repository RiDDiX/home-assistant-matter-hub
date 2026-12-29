import { describe, expect, it, vi } from "vitest";

import type { HomeAssistantClient } from "./home-assistant-client.js";
import { HomeAssistantConfig } from "./home-assistant-config.js";

describe("HomeAssistantConfig", () => {
  it.each([
    true,
    false,
  ])("follows a unit system change and a reconnect (connected %s)", async (connected) => {
    const listeners: Record<string, () => void> = {};
    let onConfigUpdated: (() => void) | undefined;
    const sendMessagePromise = vi.fn();
    const connection = {
      connected,
      sendMessagePromise,
      addEventListener: (event: string, cb: () => void) => {
        listeners[event] = cb;
      },
      subscribeMessage: vi.fn((cb: () => void) => {
        onConfigUpdated = cb;
        return new Promise(() => {});
      }),
    };
    const config = new HomeAssistantConfig({
      connection,
      initialConfig: { unit_system: { temperature: "°C" } },
    } as unknown as HomeAssistantClient);
    await config.construction;
    expect(config.unitSystem.temperature).toBe("°C");
    expect(sendMessagePromise).not.toHaveBeenCalled();
    expect(connection.subscribeMessage).toHaveBeenCalledTimes(
      connected ? 1 : 0,
    );

    // a watch made before the reconnect is gone with the old socket
    sendMessagePromise.mockResolvedValueOnce({
      unit_system: { temperature: "°F" },
    } as never);
    onConfigUpdated = undefined;
    listeners.ready();
    await vi.waitFor(() => expect(config.unitSystem.temperature).toBe("°F"));
    expect(connection.subscribeMessage).toHaveBeenLastCalledWith(
      expect.any(Function),
      { type: "subscribe_events", event_type: "core_config_updated" },
      { resubscribe: false },
    );

    sendMessagePromise.mockResolvedValueOnce({
      unit_system: { temperature: "°C" },
    } as never);
    (onConfigUpdated as (() => void) | undefined)?.();
    await vi.waitFor(() => expect(config.unitSystem.temperature).toBe("°C"));
  });
});
