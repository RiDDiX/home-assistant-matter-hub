import {
  type Connection,
  ERR_CANNOT_CONNECT,
  ERR_CONNECTION_LOST,
  ERR_HASS_HOST_REQUIRED,
  ERR_INVALID_AUTH,
  ERR_INVALID_HTTPS_TO_HTTP,
} from "home-assistant-js-websocket";

export const HA_MESSAGE_TIMEOUT_MS = 60_000;

// The library rejects with bare numbers.
const LIBRARY_ERRORS = new Map<unknown, string>([
  [ERR_CANNOT_CONNECT, "Cannot connect"],
  [ERR_INVALID_AUTH, "Invalid authentication credentials"],
  [ERR_CONNECTION_LOST, "Connection lost"],
  [ERR_HASS_HOST_REQUIRED, "Home Assistant URL required"],
  [ERR_INVALID_HTTPS_TO_HTTP, "Cannot connect from https to http"],
]);

export function haErrorText(reason: unknown): string {
  // A refusal of HA is a plain { code, message }, a command cut off by a drop
  // carries the same as its error.
  const e = reason as
    | { message?: string; error?: { message?: string } }
    | null
    | undefined;
  return (
    LIBRARY_ERRORS.get(reason) ??
    e?.message ??
    e?.error?.message ??
    String(reason)
  );
}

/**
 * Wrap `connection.sendMessagePromise` with a hard timeout so a hung or
 * unresponsive HA instance can't freeze the caller forever.
 */
export function sendHaMessage<T>(
  connection: Connection,
  message: { type: string; [key: string]: unknown },
  timeoutMs: number = HA_MESSAGE_TIMEOUT_MS,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(
        new Error(
          `HA message '${message.type}' timed out after ${timeoutMs}ms`,
        ),
      );
    }, timeoutMs);
  });
  return Promise.race([
    // a synchronous throw must reject here, or the timer outlives the call
    new Promise<T>((resolve) =>
      resolve(connection.sendMessagePromise<T>(message)),
    ).catch((e) => {
      throw typeof e === "number" ? new Error(haErrorText(e)) : e;
    }),
    timeout,
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  }) as Promise<T>;
}
