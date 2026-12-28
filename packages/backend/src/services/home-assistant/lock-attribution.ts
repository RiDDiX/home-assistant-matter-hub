import { sendHaMessage } from "../../utils/send-ha-message.js";
import type { HomeAssistantClient } from "./home-assistant-client.js";

/** Optional HA-side protocol; no integration domain or service routing involved. */
export class LockAttribution {
  constructor(
    private readonly client: HomeAssistantClient,
    private readonly debug: (message: string) => void = () => {},
  ) {}

  async report(
    entityId: string,
    action: string,
    contextId: string,
    source: string,
  ): Promise<boolean> {
    const available = () => this.client.haRunning !== false;
    if (!available()) return false;
    const generation = this.client.runningSince;
    const connection = this.client.connection;
    if (
      !["lock.lock", "lock.unlock", "lock.open"].includes(action) ||
      !contextId ||
      !source.trim() ||
      source.length > 128 ||
      [...source].some(
        (char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127,
      )
    )
      return false;
    // Never deliver an old operation through a replacement HA session.
    if (
      generation !== this.client.runningSince ||
      connection !== this.client.connection
    )
      return false;
    try {
      const response = await sendHaMessage<{ accepted: boolean }>(
        connection,
        {
          type: "lock_attribution/report",
          version: 1,
          entity_id: entityId,
          action,
          context_id: contextId,
          source: source.trim(),
        },
        Math.min(this.client.messageTimeoutMs, 5000),
      );
      if (
        !available() ||
        generation !== this.client.runningSince ||
        connection !== this.client.connection
      )
        return false;
      if (response?.accepted === true) return true;
      this.debug(`Lock attribution report not accepted for ${entityId}`);
      return false;
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === "unknown_command") {
        this.debug("Lock attribution receiver unavailable");
        return false;
      }
      throw error;
    }
  }
}
