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
    // Never deliver an old operation through a replacement HA session.
    if (
      !available() ||
      generation !== this.client.runningSince ||
      connection !== this.client.connection
    )
      return false;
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
    const accepted = response?.accepted === true;
    if (!accepted)
      this.debug(`Lock attribution report not accepted for ${entityId}`);
    return accepted;
  }
}
