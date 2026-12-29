import { Logger } from "@matter/general";
import type { HassConfig } from "home-assistant-js-websocket";
import { Service } from "../../core/ioc/service.js";
import { haErrorText, sendHaMessage } from "../../utils/send-ha-message.js";
import type { HomeAssistantClient } from "./home-assistant-client.js";

const logger = Logger.get("HomeAssistantConfig");

export class HomeAssistantConfig extends Service {
  private config!: HassConfig;

  get unitSystem() {
    return this.config.unit_system;
  }

  constructor(private readonly client: HomeAssistantClient) {
    super("HomeAssistantConfig");
  }

  protected override async initialize() {
    const connection = this.client.connection;
    this.config = this.client.initialConfig;
    // A unit system change applies live in HA, setpoints and readings
    // converted with the old one would be off until a restart.
    const reload = () => {
      sendHaMessage<HassConfig>(
        connection,
        { type: "get_config" },
        this.client.messageTimeoutMs,
      )
        .then((config) => {
          this.config = config;
        })
        .catch((e) => logger.warn("Failed to reload HA config:", e));
    };
    // Sent again on every ready, the library loses a subscription made while
    // the socket is down. A missing acknowledgement must not prevent startup.
    const watch = () =>
      void connection
        .subscribeMessage(
          reload,
          { type: "subscribe_events", event_type: "core_config_updated" },
          { resubscribe: false },
        )
        .catch((e) =>
          logger.warn(
            `Cannot watch HA config, unit changes need a reconnect: ${haErrorText(e)}`,
          ),
        );
    connection.addEventListener("ready", () => {
      reload();
      watch();
    });
    if (connection.connected) watch();
  }
}
