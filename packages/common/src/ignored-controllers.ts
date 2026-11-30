// A controller the bridges turn away (#565), for example an older Echo that
// struggles with bigger bridges while newer Echos of the same fabric work.
// Matter has no way for a node to refuse one controller of its own fabric,
// the ACL belongs to the fabric admin, so this is a local policy of the
// bridge: it closes the controller's sessions and serves it nothing.
//
// The key is the compressed fabric id plus the controller's operational node
// id. The compressed fabric id is derived from the fabric's root key and
// fabric id, so it is unique where a fabric id alone is not (SDK defaults
// such as fabric 1 repeat), and it is the same on every bridge the fabric
// commissioned, so one entry covers all of them. It is written as matter.js
// logs it, `fabric: <16 hex digits> (#index)`. The node id travels as a
// decimal string like HAMH logs `peer=`, a JSON number would round it.
export interface IgnoredController {
  readonly compressedFabricId: string;
  readonly nodeId: string;
  readonly label?: string;
}

export const IGNORED_CONTROLLERS_MAX = 64;
export const IGNORED_CONTROLLER_LABEL_MAX_LENGTH = 64;

const MAX_ID = BigInt("0xFFFFFFFFFFFFFFFF");

// Decimal or 0x-prefixed hex in, canonical decimal out. 0 is the unspecified
// node.
export function normalizeMatterId(value: unknown): string | undefined {
  let id: bigint;
  if (typeof value === "bigint") {
    id = value;
  } else if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) return undefined;
    id = BigInt(value);
  } else if (typeof value === "string") {
    const text = value.trim();
    if (!/^(0x[0-9a-f]{1,16}|[0-9]{1,20})$/i.test(text)) return undefined;
    id = BigInt(text);
  } else {
    return undefined;
  }
  if (id <= BigInt(0) || id > MAX_ID) return undefined;
  return id.toString();
}

// Hex with or without 0x (it is a hash, never decimal) or the bigint
// matter.js holds, out as 16 lowercase hex digits like the matter.js log.
export function normalizeCompressedFabricId(
  value: unknown,
): string | undefined {
  let id: bigint;
  if (typeof value === "bigint") {
    id = value;
  } else if (typeof value === "string") {
    const text = value.trim().replace(/^0x/i, "");
    if (!/^[0-9a-f]{1,16}$/i.test(text)) return undefined;
    id = BigInt(`0x${text}`);
  } else {
    return undefined;
  }
  if (id < BigInt(0) || id > MAX_ID) return undefined;
  return id.toString(16).padStart(16, "0");
}

export function ignoredControllerKey(
  compressedFabricId: string,
  nodeId: string,
): string {
  return `${compressedFabricId}:${nodeId}`;
}

// Checks one entry from the API or from storage: ids normalized, label
// trimmed.
export function parseIgnoredController(
  entry: unknown,
): { value: IgnoredController } | { error: string } {
  if (entry == null || typeof entry !== "object") {
    return {
      error: "Each controller needs a compressedFabricId and a nodeId",
    };
  }
  const raw = entry as Record<string, unknown>;
  const compressedFabricId = normalizeCompressedFabricId(
    raw.compressedFabricId,
  );
  if (compressedFabricId === undefined) {
    return {
      error:
        "compressedFabricId must be a 64-bit id in hex, as in the log line 'fabric: <id> (#index)'",
    };
  }
  const nodeId = normalizeMatterId(raw.nodeId);
  if (nodeId === undefined) {
    return {
      error: "nodeId must be a positive 64-bit id, decimal or 0x hex",
    };
  }
  if (raw.label != null && typeof raw.label !== "string") {
    return { error: "label must be a string" };
  }
  const label = raw.label?.trim();
  if (label && label.length > IGNORED_CONTROLLER_LABEL_MAX_LENGTH) {
    return {
      error: `label can have at most ${IGNORED_CONTROLLER_LABEL_MAX_LENGTH} characters`,
    };
  }
  return {
    value: label
      ? { compressedFabricId, nodeId, label }
      : { compressedFabricId, nodeId },
  };
}

// Checks a list from the API or from storage. A repeated controller keeps
// its first entry.
export function parseIgnoredControllers(
  input: unknown,
): { value: IgnoredController[] } | { error: string } {
  if (!Array.isArray(input)) {
    return { error: "Expected a list of controllers" };
  }
  if (input.length > IGNORED_CONTROLLERS_MAX) {
    return {
      error: `At most ${IGNORED_CONTROLLERS_MAX} controllers can be ignored`,
    };
  }
  const value: IgnoredController[] = [];
  const seen = new Set<string>();
  for (const entry of input) {
    const parsed = parseIgnoredController(entry);
    if ("error" in parsed) return parsed;
    const key = ignoredControllerKey(
      parsed.value.compressedFabricId,
      parsed.value.nodeId,
    );
    if (seen.has(key)) continue;
    seen.add(key);
    value.push(parsed.value);
  }
  return { value };
}
