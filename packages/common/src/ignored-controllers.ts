// A controller the bridges turn away (#565), for example an older Echo that
// struggles with bigger bridges while newer Echos of the same fabric work.
// Matter has no way for a node to refuse one controller of its own fabric,
// the ACL belongs to the fabric admin, so this is a local policy of the
// bridge: it closes the controller's sessions and serves it nothing.
//
// fabricId plus the controller's operational node id is the key. Both are
// 64-bit, so they travel as decimal strings, a JSON number would round them.
// The fabric id, unlike the fabric index, is the same on every bridge the
// fabric commissioned, so one entry covers all of them.
export interface IgnoredController {
  readonly fabricId: string;
  readonly nodeId: string;
  readonly label?: string;
}

export const IGNORED_CONTROLLERS_MAX = 64;
export const IGNORED_CONTROLLER_LABEL_MAX_LENGTH = 64;

const MAX_ID = BigInt("0xFFFFFFFFFFFFFFFF");

// Decimal or 0x-prefixed hex in, canonical decimal out. 0 is the unspecified
// node and no valid fabric id.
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

export function ignoredControllerKey(fabricId: string, nodeId: string): string {
  return `${fabricId}:${nodeId}`;
}

// Checks a list from the API or from storage. Ids are normalized, labels
// trimmed, and a repeated controller keeps its first entry.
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
    if (entry == null || typeof entry !== "object") {
      return { error: "Each controller needs a fabricId and a nodeId" };
    }
    const raw = entry as Record<string, unknown>;
    const fabricId = normalizeMatterId(raw.fabricId);
    const nodeId = normalizeMatterId(raw.nodeId);
    if (fabricId === undefined || nodeId === undefined) {
      return {
        error:
          "fabricId and nodeId must be positive 64-bit ids, decimal or 0x hex",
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
    const key = ignoredControllerKey(fabricId, nodeId);
    if (seen.has(key)) continue;
    seen.add(key);
    value.push(label ? { fabricId, nodeId, label } : { fabricId, nodeId });
  }
  return { value };
}
