import crypto from "node:crypto";
import { Logger } from "@matter/general";
import {
  type Connection,
  type Context,
  getCollection,
  type HassEntities,
  type UnsubscribeFunc,
} from "home-assistant-js-websocket";
import type { Store } from "home-assistant-js-websocket/dist/store.js";
import { atLeastHaVersion } from "home-assistant-js-websocket/dist/util.js";
import { haErrorText } from "../../../utils/send-ha-message.js";
import { HA_RUNNING_EVENT } from "../home-assistant-client.js";

const logger = Logger.get("SubscribeEntities");

// COPIED FROM home-assistant-js-websocket/lib/entities.ts

interface EntityState {
  /** state */
  s: string;
  /** attributes */
  a: { [key: string]: object };
  /** context */
  c: Context | string;
  /** last_changed; if set, also applies to lu */
  lc: number;
  /** last_updated */
  lu: number;
}

interface EntityStateRemove {
  /** attributes */
  a: string[];
}

interface EntityDiff {
  /** additions */
  "+"?: Partial<EntityState>;
  /** subtractions */
  "-"?: EntityStateRemove;
}

interface StatesUpdates {
  /** add */
  a?: Record<string, EntityState>;
  /** remove */
  r?: string[]; // remove
  /** change */
  c?: Record<string, EntityDiff>;
}

function processEvent(store: Store<HassEntities>, updates: StatesUpdates) {
  const state = { ...store.state };

  if (updates.a) {
    for (const entityId in updates.a) {
      const newState = updates.a[entityId];
      const last_changed = new Date(newState.lc * 1000).toISOString();
      state[entityId] = {
        entity_id: entityId,
        state: newState.s,
        attributes: newState.a,
        context:
          typeof newState.c === "string"
            ? { id: newState.c, parent_id: null, user_id: null }
            : newState.c,
        last_changed: last_changed,
        last_updated: newState.lu
          ? new Date(newState.lu * 1000).toISOString()
          : last_changed,
      };
    }
  }

  if (updates.r) {
    for (const entityId of updates.r) {
      delete state[entityId];
    }
  }

  if (updates.c) {
    for (const entityId in updates.c) {
      let entityState = state[entityId];

      if (!entityState) {
        logger.warn("Received state update for unknown entity", entityId);
        continue;
      }

      entityState = { ...entityState };

      const { "+": toAdd, "-": toRemove } = updates.c[entityId];
      const attributesChanged = toAdd?.a || toRemove?.a;
      const attributes = attributesChanged
        ? { ...entityState.attributes }
        : entityState.attributes;

      if (toAdd) {
        if (toAdd.s !== undefined) {
          entityState.state = toAdd.s;
        }
        if (toAdd.c) {
          if (typeof toAdd.c === "string") {
            entityState.context = { ...entityState.context, id: toAdd.c };
          } else {
            entityState.context = { ...entityState.context, ...toAdd.c };
          }
        }
        if (toAdd.lc) {
          entityState.last_updated = entityState.last_changed = new Date(
            toAdd.lc * 1000,
          ).toISOString();
        } else if (toAdd.lu) {
          entityState.last_updated = new Date(toAdd.lu * 1000).toISOString();
        }
        if (toAdd.a) {
          Object.assign(attributes, toAdd.a);
        }
      }
      if (toRemove?.a) {
        for (const key of toRemove.a) {
          delete attributes[key];
        }
      }
      if (attributesChanged) {
        entityState.attributes = attributes;
      }
      state[entityId] = entityState;
    }
  }

  store.setState(state, true);
}

// A template or YAML reload removes its entities and adds them right back.
const REMOVAL_GRACE_MS = 5_000;

const subscribeUpdates = async (
  conn: Connection,
  store: Store<HassEntities>,
  entityIds: string[],
) => {
  if (entityIds && entityIds.length === 0) {
    return async () => {};
  }

  // After a reconnect HA lists every entity it has, but never names one that
  // vanished meanwhile. A starting HA may still add the ids it left out, so
  // they are only dropped once it runs. The list may come before or after that.
  let resubscribed = false;
  let running = false;
  const missing = new Set<string>();
  const dropMissing = () => {
    if (missing.size === 0) return;
    const removed = [...missing];
    missing.clear();
    processEvent(store, { r: removed });
  };
  const removals = new Map<string, NodeJS.Timeout>();
  const cancelRemoval = (id: string) => {
    clearTimeout(removals.get(id));
    removals.delete(id);
  };
  const removeLater = (id: string) => {
    cancelRemoval(id);
    const timer = setTimeout(() => {
      removals.delete(id);
      processEvent(store, { r: [id] });
    }, REMOVAL_GRACE_MS);
    removals.set(id, timer);
  };
  const cancelRemovals = () => [...removals.keys()].forEach(cancelRemoval);
  const onReady = () => {
    cancelRemovals();
    resubscribed = true;
    running = false;
    missing.clear();
    subscribe();
  };
  const onRunning = () => {
    running = true;
    dropMissing();
  };

  // Sent from here on every ready event: the library's own resubscribe loses a
  // subscription made while the socket is down and revives one dropped there.
  let unsubscribe: Promise<() => Promise<void>> | undefined;
  const subscribe = () => {
    unsubscribe = conn.subscribeMessage<StatesUpdates>(
      (ev) => {
        if (resubscribed) {
          resubscribed = false;
          for (const id in store.state ?? {}) missing.add(id);
        }
        for (const id in ev.a ?? {}) {
          missing.delete(id);
          cancelRemoval(id);
        }
        if (ev.a || ev.c) processEvent(store, { a: ev.a, c: ev.c });
        ev.r?.forEach(removeLater);
        if (running) dropMissing();
      },
      {
        type: "subscribe_entities",
        entity_ids: entityIds,
      },
      { resubscribe: false },
    );
    unsubscribe = unsubscribe.catch((e) => {
      logger.warn(`Subscribing to entity states failed: ${haErrorText(e)}`);
      return async () => {};
    });
  };
  if (conn.connected) subscribe();
  conn.addEventListener("ready", onReady);
  conn.addEventListener(HA_RUNNING_EVENT, onRunning);
  return async () => {
    conn.removeEventListener("ready", onReady);
    conn.removeEventListener(HA_RUNNING_EVENT, onRunning);
    cancelRemovals();
    // A last event can still come in meanwhile. A drop cuts this off, but the
    // subscription is gone with the socket.
    await (await unsubscribe)?.().then(cancelRemovals, cancelRemovals);
  };
};

function createEntitiesHash(entityIds: string[]): string {
  return crypto
    .createHash("sha256")
    .update(entityIds.join(","))
    .digest("hex")
    .substring(0, 16);
}

export const entitiesColl = (conn: Connection, entityIds: string[]) => {
  if (atLeastHaVersion(conn.haVersion, 2022, 4, 0)) {
    return getCollection(
      conn,
      `_ent_${createEntitiesHash(entityIds)}`,
      undefined,
      (conn: Connection, store: Store<HassEntities>) =>
        subscribeUpdates(conn, store, entityIds),
    );
  }
  throw new Error(`Home Assistant version ${conn.haVersion} is not supported`);
};

// processEvent shallow-copies the state map and only swaps the object ref
// for entities the HA diff actually touched, so a per-entity reference
// compare yields the exact changed set in O(n) pointer checks. undefined
// prev (first emit) returns null = "treat as all"; a reconnect rebuilds the
// ref of every entity HA still has, a vanished one follows once HA runs.
export function diffEntityRefs(
  prev: HassEntities | undefined,
  next: HassEntities,
): Set<string> | null {
  if (!prev) return null;
  const changed = new Set<string>();
  for (const id in next) {
    if (next[id] !== prev[id]) changed.add(id);
  }
  for (const id in prev) {
    if (!(id in next)) changed.add(id);
  }
  return changed;
}

export const subscribeEntities = (
  conn: Connection,
  onChange: (state: HassEntities, changed: ReadonlySet<string> | null) => void,
  entityIds: string[],
): UnsubscribeFunc => {
  let prev: HassEntities | undefined;
  return entitiesColl(conn, entityIds).subscribe((state) => {
    const changed = diffEntityRefs(prev, state);
    prev = state;
    onChange(state, changed);
  });
};
