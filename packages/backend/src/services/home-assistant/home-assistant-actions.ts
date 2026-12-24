import { type Logger, Observable } from "@matter/general";
import type { HassServiceTarget } from "home-assistant-js-websocket/dist/types.js";
import type { LoggerService } from "../../core/app/logger.js";
import { Service } from "../../core/ioc/service.js";
import { DebounceContext } from "../../utils/debounce-context.js";
import { CircuitBreaker, withRetry } from "../../utils/retry.js";
import { sendHaMessage } from "../../utils/send-ha-message.js";
import { diagnosticEventBus } from "../diagnostics/diagnostic-event-bus.js";
import type { HomeAssistantClient } from "./home-assistant-client.js";

import { LockAttribution } from "./lock-attribution.js";

export interface HomeAssistantAction {
  /** Controller source derived from the authenticated Matter fabric. */
  source?: string;
  action: string;
  data?: object | undefined;
  /** Optional: Override the target entity ID (defaults to the entity associated with the behavior).
   *  Set to `false` to skip entity targeting entirely (for domain-level services like mqtt.publish). */
  target?: string | false;
}

interface HomeAssistantActionCall extends HomeAssistantAction {
  entityId: string;
  seq: number;
}

export interface HomeAssistantActionsConfig {
  retryAttempts?: number;
  retryBaseDelayMs?: number;
  retryMaxDelayMs?: number;
  circuitBreakerThreshold?: number;
  circuitBreakerResetMs?: number;
}

// Three failures in a row is a broken entity, not a blip.
const TARGET_FAILURE_THRESHOLD = 3;

const individualActions = new Set([
  "volume_up",
  "volume_down",
  "media_next_track",
  "media_previous_track",
  "media_play_pause",
  "toggle",
  "press",
  "send_command",
  "select_next",
  "select_previous",
  "increase_speed",
  "decrease_speed",
  "trigger",
  "publish",
  "increment",
  "decrement",
]);

// An On this soon after a level change is kept, some lights only switch on
// through it (#453).
const RECENT_CHANGE_MS = 2000;

// HA answered and refused the call (a result error with a string code such as
// service_validation_error). Repeating it changes nothing, and counting it in
// the app-wide breaker would let one broken integration block every device.
function isHaRefusal(error: unknown): boolean {
  return (
    !(error instanceof Error) &&
    typeof (error as { code?: unknown } | null)?.code === "string"
  );
}

// light.turn_on takes one color descriptor and HA rejects a call with two, so
// in a debounced batch the last call carrying one wins.
const COLOR_KEYS = [
  "hs_color",
  "rgb_color",
  "rgbw_color",
  "rgbww_color",
  "xy_color",
  "color_temp_kelvin",
  "color_temp",
  "kelvin",
  "color_name",
  "white",
];

function mergeCallData(calls: HomeAssistantAction[]): Record<string, unknown> {
  const data: Record<string, unknown> = {};
  for (const call of calls) {
    const next = (call.data ?? {}) as Record<string, unknown>;
    if (
      call.action === "light.turn_on" &&
      COLOR_KEYS.some((key) => key in next)
    ) {
      for (const key of COLOR_KEYS) delete data[key];
    }
    Object.assign(data, next);
  }
  return data;
}

// Lock PINs from Matter controllers, the HA call gets them, nothing else does.
const SECRET_KEYS = new Set(["code", "usercode", "user_code", "pin"]);
const REDACTED = "[redacted]";

function redactData(data: object | undefined): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(data ?? {}).map(([key, value]) => [
      key,
      SECRET_KEYS.has(key) ? REDACTED : value,
    ]),
  );
}

// HA error text can repeat the rejected value ("Got '1234'").
function redactText(text: string, data: object | undefined): string {
  let result = text;
  for (const [key, value] of Object.entries(data ?? {})) {
    const secret =
      typeof value === "string" || typeof value === "number"
        ? String(value)
        : "";
    if (SECRET_KEYS.has(key) && secret !== "") {
      result = result.replaceAll(secret, REDACTED);
    }
  }
  return result;
}

const defaultConfig: Required<HomeAssistantActionsConfig> = {
  retryAttempts: 3,
  retryBaseDelayMs: 100,
  retryMaxDelayMs: 5000,
  circuitBreakerThreshold: 10,
  circuitBreakerResetMs: 30000,
};

export class HomeAssistantActions extends Service {
  // #446: a Matter command must not report success while HA cannot take the
  // call. Only the transport counts here: the breaker is app-wide, so ten
  // failures from one broken entity would otherwise make every device on
  // every bridge fail.
  get available(): boolean {
    return this.client.haRunning;
  }

  // #446: the issuing entity of a call that failed after its retries. The
  // command already returned success, so its endpoint rolls back to HA state.
  readonly failed =
    Observable<
      [entityId: string, action: string, target: string | undefined]
    >();

  private readonly log: Logger;
  private readonly debounceContext = new DebounceContext(
    this.processAction.bind(this),
  );
  private readonly circuitBreaker: CircuitBreaker;
  private readonly config: Required<HomeAssistantActionsConfig>;
  private consecutiveFailures = 0;
  private readonly lockAttribution: LockAttribution;

  constructor(
    logger: LoggerService,
    private readonly client: HomeAssistantClient,
    config?: HomeAssistantActionsConfig,
  ) {
    super("HomeAssistantActions");
    this.log = logger.get(this);
    this.config = { ...defaultConfig, ...config };
    this.lockAttribution = new LockAttribution(client, (message) =>
      this.log.debug(message),
    );
    this.circuitBreaker = new CircuitBreaker(
      this.config.circuitBreakerThreshold,
      this.config.circuitBreakerResetMs,
    );
  }

  // Per entity, not app wide: the shared breaker would let one broken entity
  // make every device on every bridge fail (#446).
  private readonly targetFailures = new Map<
    string,
    { count: number; blockedUntil: number }
  >();

  // A target that just failed repeatedly is reported as unavailable, so the
  // controller sees the failure on that device instead of a false success.
  isTargetBlocked(entityId: string): boolean {
    const entry = this.targetFailures.get(entityId);
    return entry != null && Date.now() < entry.blockedUntil;
  }

  private recordTargetResult(entityId: string | undefined, failed: boolean) {
    if (!entityId) return;
    if (!failed) {
      this.targetFailures.delete(entityId);
      return;
    }
    const count = (this.targetFailures.get(entityId)?.count ?? 0) + 1;
    this.targetFailures.set(entityId, {
      count,
      blockedUntil:
        count >= TARGET_FAILURE_THRESHOLD
          ? Date.now() + this.config.circuitBreakerResetMs
          : 0,
    });
  }

  // bare Ons that may start an on-then-level pair (#491)
  private readonly leadingOn = new Set<string>();
  private readonly lastChangeAt = new Map<string, number>();
  // calls per issuing entity, only the latest one may roll back (#446)
  private readonly callSeq = new Map<string, number>();

  // a light.turn_on with data hit this light within RECENT_CHANGE_MS
  lightChangedRecently(entityId: string): boolean {
    const at = this.lastChangeAt.get(`${entityId}-light.turn_on`);
    return at != null && Date.now() - at < RECENT_CHANGE_MS;
  }

  private processAction(key: string, calls: HomeAssistantActionCall[]) {
    this.leadingOn.delete(key);
    // target === false means skip entity targeting (domain-level services like mqtt.publish)
    const skipTarget = calls[0].target === false;
    const entity_id = skipTarget
      ? undefined
      : calls[0].target || calls[0].entityId;
    const action = calls[0].action;
    // A merged lock command must retain one complete caller payload: do not
    // inherit an earlier PIN while attributing the last caller's source.
    const data = action.startsWith("lock.")
      ? { ...(calls.at(-1)?.data ?? {}) }
      : mergeCallData(calls);
    const [domain, actionName] = action.split(".");
    const target = entity_id ? { entity_id } : {};
    // Keyed by the entity that issued the action, not by the target it hit:
    // that is what the command guard asks about, and an action can target a
    // sibling entity (identify button, vacuum select).
    const origin = calls[0].entityId;
    const seq = calls.reduce(
      (max, c) => (c.entityId === origin ? Math.max(max, c.seq) : max),
      0,
    );
    const commandGeneration = this.client.runningSince;
    const commandConnection = this.client.connection;
    this.callAction<{ context?: { id?: string } }>(
      domain,
      actionName,
      data,
      target,
      false,
    )
      .then((result) => {
        this.recordTargetResult(origin, false);
        const source = calls.at(-1)?.source;
        if (
          entity_id &&
          source &&
          result?.context?.id &&
          commandGeneration === this.client.runningSince &&
          commandConnection === this.client.connection
        ) {
          void this.lockAttribution
            .report(entity_id, action, result.context.id, source)
            .catch(() =>
              this.log.warn(
                `Lock attribution delivery failed for ${entity_id}`,
              ),
            );
        }
      })
      .catch((error) => {
        // a refusal proves HA is reachable, it resets the count like a success
        this.recordTargetResult(origin, !isHaRefusal(error));
        const errorMsg = this.formatError(error, data);
        this.log.error(
          `Failed to call action '${action}' for entity '${entity_id ?? "(no target)"}': ${errorMsg}`,
        );
        // A timeout can land a minute later. A newer call owns the
        // attributes by then, rolling back would undo its write.
        if (this.callSeq.get(origin) !== seq) return;
        try {
          this.failed.emit(origin, action, entity_id);
        } catch (e) {
          this.log.debug(`Rollback for '${origin}' failed: ${e}`);
        }
      });
    const shownData = redactData(data);
    diagnosticEventBus.emit(
      "command_received",
      `Action ${action} for ${entity_id ?? "(no target)"}`,
      {
        entityId: entity_id ?? calls[0].entityId,
        details: { action, data: shownData },
      },
    );
    this.fireEvent("hamh_action", {
      entity_id: entity_id ?? calls[0].entityId,
      action,
      data: shownData,
      source: "matter_controller",
    });
  }

  call(action: HomeAssistantAction, entityId: string) {
    // Use the actual target entity for the debounce key so that actions
    // targeting different entities (e.g. suction level vs cleaning mode)
    // are debounced independently instead of being merged incorrectly.
    const target =
      action.target === false ? entityId : (action.target ?? entityId);
    const base = `${target}-${action.action}`;
    const hasData = Object.keys(action.data ?? {}).length > 0;
    const key = `${base}-${hasData ? "adjust" : "command"}`;
    if (action.action === "light.turn_on") {
      const commandKey = `${base}-command`;
      if (hasData) {
        // A bare On here restores the old brightness and flashes (#491).
        this.lastChangeAt.set(base, Date.now());
        if (this.leadingOn.delete(commandKey)) {
          this.debounceContext.get(commandKey, 100).unregister();
        }
      } else if (
        !this.lightChangedRecently(target) &&
        !this.debounceContext.isPending(commandKey)
      ) {
        // no recent level change, this On may start a pair
        this.leadingOn.add(commandKey);
      }
    }
    const seq = (this.callSeq.get(entityId) ?? 0) + 1;
    this.callSeq.set(entityId, seq);
    const call = { ...action, entityId, seq };
    // Every relative action counts, even inside the debounce window.
    if (
      individualActions.has(action.action.split(".")[1]) ||
      action.action === "script.turn_on"
    ) {
      this.processAction(key, [call]);
      return;
    }
    this.debounceContext.get(key, 100)(call);
  }

  async callAction<T = void>(
    domain: string,
    action: string,
    data: object | undefined,
    target: HassServiceTarget,
    returnResponse?: boolean,
  ): Promise<T> {
    const actionKey = `${domain}.${action}`;
    const targetStr = JSON.stringify(target);

    this.log.debug(
      `Calling action '${actionKey}' for target ${targetStr} with data ${JSON.stringify(redactData(data))}`,
    );

    try {
      const result = await this.circuitBreaker.execute(
        () =>
          withRetry(
            async () => {
              // sendHaMessage, not callService: the library call never times
              // out, so a socket that stays open but never answers would park
              // the retry chain and the breaker would never see a failure.
              const res = await sendHaMessage<T>(
                this.client.connection,
                {
                  type: "call_service",
                  domain,
                  service: action,
                  service_data: data,
                  target,
                  return_response: returnResponse,
                },
                this.client.messageTimeoutMs,
              );
              return res as T;
            },
            {
              maxAttempts: this.config.retryAttempts,
              baseDelayMs: this.config.retryBaseDelayMs,
              maxDelayMs: this.config.retryMaxDelayMs,
              // A timeout does not mean HA ignored the call, it may have run it.
              // Repeating a button press or a script would be worse than failing.
              shouldRetry: (error) =>
                !isHaRefusal(error) &&
                !(
                  error instanceof Error && error.message.includes("timed out")
                ),
              onRetry: (attempt, error, delayMs) => {
                const errorMsg = this.formatError(error, data);
                this.log.warn(
                  `Retrying action '${actionKey}' for ${targetStr} (attempt ${attempt}): ${errorMsg}. Next retry in ${delayMs}ms`,
                );
              },
            },
          ),
        (error) => !isHaRefusal(error),
      );

      this.onActionSuccess();
      return result;
    } catch (error) {
      this.onActionFailure(actionKey, targetStr, error, data);
      throw error;
    }
  }

  private onActionSuccess(): void {
    this.consecutiveFailures = 0;
  }

  private formatError(error: unknown, data?: object): string {
    return redactText(this.errorText(error), data);
  }

  private errorText(error: unknown): string {
    if (error instanceof Error) {
      return error.message;
    }
    if (typeof error === "object" && error !== null) {
      // Handle HA WebSocket error responses which are plain objects
      const errObj = error as Record<string, unknown>;
      if (errObj.message) return String(errObj.message);
      if (errObj.code) return `Code: ${errObj.code}`;
      try {
        return JSON.stringify(error);
      } catch {
        return "[Complex object]";
      }
    }
    return String(error);
  }

  private onActionFailure(
    action: string,
    target: string,
    error: unknown,
    data: object | undefined,
  ): void {
    this.consecutiveFailures++;
    const errorMsg = this.formatError(error, data);

    if (this.circuitBreaker.isOpen) {
      this.log.error(
        `Circuit breaker OPEN after ${this.consecutiveFailures} consecutive failures. ` +
          `Action '${action}' for ${target} blocked. Last error: ${errorMsg}`,
      );
    } else {
      this.log.error(
        `Action '${action}' for ${target} failed after retries: ${errorMsg}`,
      );
    }
  }

  fireEvent(eventType: string, eventData?: Record<string, unknown>): void {
    // HA allows fire_event for admins only (#548)
    if (this.client.isAdmin === false) return;
    sendHaMessage(this.client.connection, {
      type: "fire_event",
      event_type: eventType,
      event_data: eventData,
    }).catch((error) => {
      const errorMsg = this.formatError(error);
      this.log.warn(`Failed to fire event '${eventType}': ${errorMsg}`);
    });
  }

  override async dispose(): Promise<void> {
    this.debounceContext.unregisterAll();
  }
}
