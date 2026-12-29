import {
  type Connection,
  createConnection,
  createLongLivedTokenAuth,
  ERR_CANNOT_CONNECT,
  ERR_INVALID_AUTH,
  getUser,
  type HassConfig,
  type HaWebSocket,
} from "home-assistant-js-websocket";
import type { BetterLogger, LoggerService } from "../../core/app/logger.js";
import { Service } from "../../core/ioc/service.js";
import { haErrorText, sendHaMessage } from "../../utils/send-ha-message.js";

// Treat DNS / routing / TLS hiccups the same as ERR_CANNOT_CONNECT: log and
// retry instead of crashing startup. The HA WS library only emits
// ERR_CANNOT_CONNECT for its own connect-phase failures; Node raises its own
// error codes (ENOTFOUND, ECONNRESET, etc.) on the underlying socket.
const TRANSIENT_CONNECT_ERROR_CODES = new Set<string>([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EPIPE",
]);
export function isTransientConnectError(reason: unknown): boolean {
  if (reason === ERR_CANNOT_CONNECT) return true;
  const code = (reason as NodeJS.ErrnoException | undefined)?.code;
  if (code && TRANSIENT_CONNECT_ERROR_CODES.has(code)) return true;
  const msg = reason instanceof Error ? reason.message : String(reason);
  return (
    msg.includes("socket hang up") || msg.includes("tls") || msg.includes("TLS")
  );
}

// The library has no heartbeat, a peer that vanished without a close (HA host
// powered off, NAT drop) would leave the socket open and silent.
const PING_INTERVAL_MS = 30_000;
const PONG_TIMEOUT_MS = 10_000;

const NOT_RUNNING_WARN_MS = 10 * 60_000;

// Fired on the connection when HA runs again after a reconnect, listeners must
// not trust an entity to be gone before that (#438). The library types only
// its own event names, hence the cast.
export const HA_RUNNING_EVENT = "hamh-running" as "ready";

export interface HomeAssistantClientProps {
  readonly url: string;
  readonly accessToken: string;
  readonly refreshInterval: number;
  readonly messageTimeoutMs: number;
}

export class HomeAssistantClient extends Service {
  static Options = Symbol.for("HomeAssistantClientProps");

  private _connection!: Connection;
  private _initialConfig!: HassConfig;
  private readonly log: BetterLogger;
  private _haRunning = false;
  private _runningSince = 0;
  private runningPollGeneration = 0;
  private heartbeat?: ReturnType<typeof setInterval>;
  private missedPongs = 0;
  private userLookupGeneration = 0;
  private _isAdmin: boolean | undefined;

  get connection(): Connection {
    return this._connection;
  }

  get initialConfig(): HassConfig {
    return this._initialConfig;
  }

  // False during HA's own startup and after any WS drop, true only once
  // getConfig reports RUNNING again. Endpoint managers use this to not trust
  // partial registry snapshots (#438).
  get haRunning(): boolean {
    return this._haRunning;
  }

  // When HA last reached RUNNING. The removal grace has to outlast HA's own
  // start, so it counts from here, not from wall time (#438).
  get runningSince(): number {
    return this._runningSince;
  }

  // HA refuses fire_event and vacuum/get_segments for non-admin users (#548).
  // Undefined until the user lookup answered.
  get isAdmin(): boolean | undefined {
    return this._isAdmin;
  }

  get baseUrl(): string {
    return this.options.url.trim().replace(/\/+$/, "");
  }

  get accessToken(): string {
    return this.options.accessToken;
  }

  get messageTimeoutMs(): number {
    return this.options.messageTimeoutMs;
  }

  constructor(
    logger: LoggerService,
    private readonly options: HomeAssistantClientProps,
  ) {
    super("HomeAssistantClient");
    this.log = logger.get(this);
  }

  protected override async initialize() {
    this._connection = await this.createConnection(this.options);
    // Listeners first: a drop between the RUNNING check and this line would
    // otherwise never be seen. connected covers that same window.
    this.watchRunningState(this._connection);
    this.setRunning(this._connection.connected ?? true);
    this.startHeartbeat(this._connection);
    await this.lookupUser(this._connection);
  }

  private startHeartbeat(connection: Connection) {
    this.heartbeat = setInterval(() => {
      if (!connection.connected) return;
      const socket = connection.socket;
      sendHaMessage(connection, { type: "ping" }, PONG_TIMEOUT_MS).then(
        () => {
          this.missedPongs = 0;
        },
        () => {
          // the ping went down with an earlier socket
          if (connection.socket !== socket) return;
          // one slow answer from a busy HA is no reason to drop the socket
          if (++this.missedPongs < 2) return;
          this.missedPongs = 0;
          this.log.warnCtx("Home Assistant stopped answering, reconnecting", {
            url: this.options.url,
          });
          connection.reconnect(true);
        },
      );
    }, PING_INTERVAL_MS);
  }

  private setRunning(running: boolean) {
    if (running && !this._haRunning) {
      this._runningSince = Date.now();
    }
    this._haRunning = running;
  }

  override async dispose() {
    this.runningPollGeneration++;
    clearInterval(this.heartbeat);
    this.connection?.close();
  }

  // The websocket library reconnects on its own after a drop and nothing
  // re-checks HA's lifecycle state, so a core restart resumed registry reads
  // mid-boot (#438). Force false on every drop and only flip back once a
  // fresh getConfig poll sees RUNNING. The generation counter kills stale
  // polls from an older reconnect.
  private watchRunningState(connection: Connection) {
    connection.addEventListener("disconnected", () => {
      this.runningPollGeneration++;
      this.setRunning(false);
    });
    connection.addEventListener("ready", () => {
      this.missedPongs = 0;
      // the token may belong to another user after a reconnect
      void this.lookupUser(connection);
      const generation = ++this.runningPollGeneration;
      this.setRunning(false);
      this.confirmRunning(connection, generation).catch((e) => {
        this.log.warnCtx("HA running state check failed", {
          reason: e instanceof Error ? e.message : String(e),
        });
      });
    });
    // The library stops retrying after an auth_invalid on reconnect.
    connection.addEventListener("reconnect-error", () => {
      this.runningPollGeneration++;
      this.setRunning(false);
      this.log.errorCtx(
        "Home Assistant refused the reconnect, one more attempt in 5 s",
        new Error("Invalid authentication credentials"),
        { url: this.options.url },
      );
      this.redial(connection);
    });
  }

  // Dials on the same connection: every subscription and listener on it
  // comes back with the new socket, a fresh Connection would lose them.
  private async redial(connection: Connection) {
    for (let attempt = 1; !connection.closeRequested; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 5000));
      if (connection.closeRequested) return;
      try {
        const socket = await connection.options.createSocket({
          ...connection.options,
          setupRetry: 0,
        });
        // the library's own reconnect path, it fires ready
        (
          connection as unknown as { _setSocket(socket: HaWebSocket): void }
        )._setSocket(socket);
        return;
      } catch (reason: unknown) {
        if (!isTransientConnectError(reason)) {
          this.log.errorCtx(
            "Reconnect to Home Assistant failed, restart after checking the access token",
            new Error(haErrorText(reason)),
            { url: this.options.url },
          );
          return;
        }
        this.log.warnCtx("Unable to reconnect to Home Assistant, retrying...", {
          url: this.options.url,
          attempt,
          retryDelayMs: 5000,
          reason: haErrorText(reason),
        });
      }
    }
  }

  // A failed lookup keeps the old value, it never fails the connect.
  private async lookupUser(connection: Connection) {
    const generation = ++this.userLookupGeneration;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const user = await Promise.race([
        getUser(connection),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("auth/current_user timed out")),
            this.options.messageTimeoutMs,
          );
        }),
      ]);
      // a flapping reconnect can answer out of order, only the newest counts
      if (generation !== this.userLookupGeneration) return;
      if (user.is_admin === false && this._isAdmin !== false) {
        this.log.info(
          `Home Assistant user "${user.name}" is not an admin, hamh_action events and the vacuum segment lookup stay off`,
        );
      }
      this._isAdmin = user.is_admin;
    } catch (e) {
      this.log.debugCtx("Home Assistant user lookup failed", {
        reason: haErrorText(e),
      });
    } finally {
      clearTimeout(timer);
    }
  }

  private async confirmRunning(connection: Connection, generation: number) {
    while (this.runningPollGeneration === generation) {
      // Timed out, not raw getConfig: an HA that holds the socket open but
      // never answers would park this loop and freeze every reconcile.
      const config = await sendHaMessage<{ state?: string }>(
        connection,
        { type: "get_config" },
        this.options.messageTimeoutMs,
      ).catch(() => undefined);
      if (this.runningPollGeneration !== generation) return;
      if (config?.state === "RUNNING") {
        this.setRunning(true);
        this.log.infoCtx("Home Assistant is up and running again", {});
        connection.fireEvent(HA_RUNNING_EVENT);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
  }

  private async createConnection(
    props: HomeAssistantClientProps,
  ): Promise<Connection> {
    const maxConnectAttempts = 60; // 5 minutes with 5s delay
    for (let attempt = 1; attempt <= maxConnectAttempts; attempt++) {
      try {
        const connection = await createConnection({
          auth: createLongLivedTokenAuth(this.baseUrl, props.accessToken),
        });
        try {
          await this.waitForHomeAssistantToBeUpAndRunning(connection);
        } catch (e) {
          connection.close();
          throw e;
        }
        return connection;
      } catch (reason: unknown) {
        if (reason === ERR_INVALID_AUTH) {
          this.log.errorCtx(
            "Authentication failed",
            new Error("Invalid authentication credentials"),
            { url: props.url },
          );
          throw new Error(
            "Authentication failed while connecting to home assistant",
          );
        }
        if (isTransientConnectError(reason)) {
          this.log.warnCtx("Unable to connect to Home Assistant, retrying...", {
            url: props.url,
            attempt,
            maxAttempts: maxConnectAttempts,
            retryDelayMs: 5000,
            reason: haErrorText(reason),
          });
          await new Promise((resolve) => setTimeout(resolve, 5000));
          continue;
        }
        throw new Error(
          `Unable to connect to home assistant: ${haErrorText(reason)}`,
        );
      }
    }
    throw new Error(
      `Failed to connect to Home Assistant at ${props.url} after ${maxConnectAttempts} attempts (5 minutes)`,
    );
  }

  private async waitForHomeAssistantToBeUpAndRunning(
    connection: Connection,
  ): Promise<void> {
    this.log.infoCtx("Waiting for Home Assistant to be up and running", {
      message: "Application will be available once connection is established",
    });

    let state: string | undefined;
    const warning = setInterval(() => {
      this.log.warnCtx("Still waiting for Home Assistant to be running", {
        state: state ?? "unknown",
      });
    }, NOT_RUNNING_WARN_MS);
    // The library stops retrying after an auth_invalid on reconnect, the poll
    // would go on against a dead connection.
    let refused = false;
    const onRefused = () => {
      refused = true;
    };
    connection.addEventListener("reconnect-error", onRefused);
    try {
      while (!refused) {
        await new Promise((resolve) => setTimeout(resolve, 5000));
        try {
          const config = await sendHaMessage<HassConfig>(
            connection,
            { type: "get_config" },
            this.options.messageTimeoutMs,
          );
          state = config.state;
          this.log.debugCtx("Home Assistant state update", { state });
          if (state === "RUNNING") {
            this._initialConfig = config;
            this.log.infoCtx("Home Assistant is up and running", { state });
            return;
          }
        } catch (error) {
          this.log.debugCtx("Retrying Home Assistant state check", {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      throw ERR_INVALID_AUTH;
    } finally {
      clearInterval(warning);
      connection.removeEventListener("reconnect-error", onRefused);
    }
  }
}
