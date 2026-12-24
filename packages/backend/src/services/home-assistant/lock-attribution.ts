import { sendHaMessage } from "../../utils/send-ha-message.js";
import type { HomeAssistantClient } from "./home-assistant-client.js";

/** Optional HA-side protocol; no integration domain or service routing involved. */
export class LockAttribution {
  private generation = -1;
  private capabilities?: Promise<Set<string>>;
  private checkedAt = 0;

  constructor(
    private readonly client: HomeAssistantClient,
    private readonly debug: (message: string) => void = () => {},
  ) {}

  private discover(): Promise<Set<string>> {
    const now = Date.now();
    if (
      this.generation !== this.client.runningSince ||
      now - this.checkedAt > 60_000
    ) {
      this.capabilities = undefined;
      this.generation = this.client.runningSince;
    }
    if (!this.capabilities) {
      this.checkedAt = now;
      this.capabilities = sendHaMessage<{
        version: number;
        entities: string[];
      }>(
        this.client.connection,
        { type: "lock_attribution/capabilities", version: 1 },
        Math.min(this.client.messageTimeoutMs, 5000),
      )
        .then((result) => {
          if (result?.version !== 1 || !Array.isArray(result.entities)) {
            this.debug("Lock attribution capabilities missing or incompatible");
            return new Set<string>();
          }
          return new Set(
            result.entities.filter(
              (id) => typeof id === "string" && id.startsWith("lock."),
            ),
          );
        })
        .catch(() => {
          this.debug("Lock attribution capabilities unavailable");
          return new Set<string>();
        });
    }
    return this.capabilities;
  }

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
    if (!(await this.discover()).has(entityId)) {
      this.debug(`Lock attribution capability not advertised for ${entityId}`);
      return false;
    }
    // Retry metadata only when the receiver explicitly identifies a pending
    // exact operation. A rejection, timeout or replacement session is final.
    const deadline = Date.now() + 30_000;
    const sameSession = () =>
      available() &&
      generation === this.client.runningSince &&
      connection === this.client.connection;
    const payload = {
      type: "lock_attribution/report",
      version: 1,
      entity_id: entityId,
      action,
      context_id: contextId,
      source: source.trim(),
    };
    while (sameSession() && Date.now() < deadline) {
      const response = await sendHaMessage<{
        accepted: boolean;
        pending?: boolean;
      }>(
        connection,
        payload,
        Math.min(this.client.messageTimeoutMs, 5000, deadline - Date.now()),
      );
      if (!sameSession()) return false;
      if (
        response?.accepted === true &&
        (response.pending === undefined || response.pending === false)
      )
        return true;
      if (response?.accepted !== false || response.pending !== true) {
        this.debug(`Lock attribution report not accepted for ${entityId}`);
        return false;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await new Promise<void>((resolve) =>
        setTimeout(resolve, Math.min(500, remaining)),
      );
    }
    this.debug(`Lock attribution confirmation wait ended for ${entityId}`);
    return false;
  }
}
