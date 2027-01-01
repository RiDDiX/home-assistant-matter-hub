import {
  type ControllerKey,
  classifyController,
  type IgnoredController,
  ignoredControllerKey,
} from "@home-assistant-matter-hub/common";

// Subscriptions exist but no peer traffic for this long: a stale link. The
// bridge keepalive only lands every ~48-56s (60s max interval), so this must
// clear two cycles to avoid flagging a healthy but quiet controller.
export const FABRIC_STALE_MS = 120_000;

export interface FabricInput {
  fabricIndex: number;
  rootVendorId: number;
  label: string;
}

// Mirror of the backend SubscriptionSummary, only the fields the scope line
// needs. Kept local like the other health API shapes the frontend re-declares.
export interface SubscriptionScopeInput {
  scope: "wildcard" | "endpoint-specific" | "unknown";
  endpointIds: number[];
}

export interface SessionInput {
  fabricIndex: number | null;
  subscriptionCount: number;
  subscriptions?: SubscriptionScopeInput[];
  lastActiveMsAgo?: number | null;
  isPeerActive?: boolean;
}

// What the fabric's subscriptions watch, rolled up across its sessions.
export type SubscriptionScope =
  | { kind: "wildcard" }
  | { kind: "endpoint-specific"; endpointIds: number[] }
  | { kind: "unknown" };

export interface FabricHealth {
  fabricIndex: number;
  rootVendorId: number;
  label: string;
  ecosystem?: ControllerKey;
  connected: boolean;
  stale: boolean;
  subscriptions: number;
  sessions: number;
  lastActiveMsAgo: number | null;
  subscriptionScope: SubscriptionScope | null;
}

// Mirror of the backend LastCommandInfo. A controller without an entry sent no
// command since HAMH started.
export interface LastCommandInput {
  fabricIndex: number;
  peerNodeId: string;
  lastCommandMsAgo: number;
}

// Age of the newest command of a fabric, or of one controller of it.
export function newestCommandMsAgo(
  commands: LastCommandInput[],
  fabricIndex: number,
  nodeId?: string,
): number | null {
  const ages = commands
    .filter(
      (c) =>
        c.fabricIndex === fabricIndex &&
        (nodeId === undefined || c.peerNodeId === nodeId),
    )
    .map((c) => c.lastCommandMsAgo);
  return ages.length ? Math.min(...ages) : null;
}

// Roll a fabric's subscription summaries into a single scope. A wildcard on
// any subscription covers the whole node, so it wins; an unknown next; only
// then the union of concrete endpoints. Returns null when nothing to describe.
export function describeSubscriptionScope(
  summaries: SubscriptionScopeInput[],
): SubscriptionScope | null {
  if (summaries.length === 0) {
    return null;
  }
  if (summaries.some((s) => s.scope === "wildcard")) {
    return { kind: "wildcard" };
  }
  if (summaries.some((s) => s.scope === "unknown")) {
    return { kind: "unknown" };
  }
  const endpointIds = [
    ...new Set(summaries.flatMap((s) => s.endpointIds)),
  ].sort((a, b) => a - b);
  if (endpointIds.length === 0) {
    return null;
  }
  return { kind: "endpoint-specific", endpointIds };
}

// One health row per fabric, tagged with the controller ecosystem.
export function summarizeFabricHealth(
  fabrics: FabricInput[],
  sessions: SessionInput[],
): FabricHealth[] {
  return fabrics.map((fabric) => {
    const own = sessions.filter((s) => s.fabricIndex === fabric.fabricIndex);
    const subscriptions = own.reduce((n, s) => n + s.subscriptionCount, 0);
    const actives = own
      .map((s) => s.lastActiveMsAgo)
      .filter((v): v is number => v != null);
    const lastActiveMsAgo = actives.length ? Math.min(...actives) : null;
    const stale =
      subscriptions > 0 &&
      lastActiveMsAgo != null &&
      lastActiveMsAgo > FABRIC_STALE_MS;
    const subscriptionScope = describeSubscriptionScope(
      own.flatMap((s) => s.subscriptions ?? []),
    );
    return {
      fabricIndex: fabric.fabricIndex,
      rootVendorId: fabric.rootVendorId,
      label: fabric.label,
      ecosystem: classifyController(fabric.rootVendorId),
      connected: own.length > 0,
      stale,
      subscriptions,
      sessions: own.length,
      lastActiveMsAgo,
      subscriptionScope,
    };
  });
}

// Mirror of the backend SessionInfo fields the controller list needs.
export interface ControllerSessionInput extends SessionInput {
  peerNodeId: string;
  compressedFabricId?: string | null;
  peerAddress?: string | null;
}

// Mirror of the backend IgnoredPeerInfo: an ignored controller the bridge
// turned away, so it has no session to show.
export interface IgnoredPeerInput {
  peerNodeId: string;
  fabricIndex: number | null;
  compressedFabricId: string;
  peerAddress: string | null;
  lastSeenMsAgo: number;
}

export interface FabricController {
  nodeId: string;
  // null when the backend sent none, such a controller cannot be ignored
  compressedFabricId: string | null;
  peerAddress: string | null;
  label?: string;
  ignored: boolean;
  sessions: number;
  subscriptions: number;
  lastSeenMsAgo: number | null;
}

// One row per controller of a fabric (#565): the connected ones and the
// ignored ones the bridge turned away. A controller on the ignore list shows
// as ignored even while its last session is still closing.
export function summarizeFabricControllers(
  fabricIndex: number,
  sessions: ControllerSessionInput[],
  ignoredPeers: IgnoredPeerInput[],
  ignoreList: IgnoredController[],
): FabricController[] {
  const rows = new Map<string, FabricController>();
  const row = (nodeId: string) => {
    const known = rows.get(nodeId);
    if (known) return known;
    const created: FabricController = {
      nodeId,
      compressedFabricId: null,
      peerAddress: null,
      ignored: false,
      sessions: 0,
      subscriptions: 0,
      lastSeenMsAgo: null,
    };
    rows.set(nodeId, created);
    return created;
  };
  const seen = (r: FabricController, msAgo: number | null | undefined) => {
    if (msAgo != null && (r.lastSeenMsAgo == null || msAgo < r.lastSeenMsAgo)) {
      r.lastSeenMsAgo = msAgo;
    }
  };
  for (const s of sessions) {
    // node 0 is a PASE session of a pairing, no controller to ignore
    if (s.fabricIndex !== fabricIndex || s.peerNodeId === "0") continue;
    const r = row(s.peerNodeId);
    r.sessions++;
    r.subscriptions += s.subscriptionCount;
    r.compressedFabricId = r.compressedFabricId ?? s.compressedFabricId ?? null;
    r.peerAddress = s.peerAddress ?? r.peerAddress;
    seen(r, s.lastActiveMsAgo);
  }
  for (const p of ignoredPeers) {
    if (p.fabricIndex !== fabricIndex) continue;
    const r = row(p.peerNodeId);
    r.compressedFabricId = r.compressedFabricId ?? p.compressedFabricId;
    r.peerAddress = r.peerAddress ?? p.peerAddress;
    seen(r, p.lastSeenMsAgo);
  }
  const listed = new Map(
    ignoreList.map((c) => [
      ignoredControllerKey(c.compressedFabricId, c.nodeId),
      c,
    ]),
  );
  return [...rows.values()]
    .map((r) => {
      const entry = r.compressedFabricId
        ? listed.get(ignoredControllerKey(r.compressedFabricId, r.nodeId))
        : undefined;
      return { ...r, ignored: entry !== undefined, label: entry?.label };
    })
    .sort(
      (a, b) =>
        Number(a.ignored) - Number(b.ignored) ||
        a.nodeId.localeCompare(b.nodeId),
    );
}

// Whether ignoring this controller leaves its fabric without a working one
// (#565): no other controller of the fabric, on any bridge, that is not
// ignored.
export function isLastWorkingController(
  target: FabricController,
  controllers: FabricController[],
): boolean {
  if (!target.compressedFabricId) return false;
  return !controllers.some(
    (c) =>
      c.compressedFabricId === target.compressedFabricId &&
      c.nodeId !== target.nodeId &&
      !c.ignored,
  );
}
