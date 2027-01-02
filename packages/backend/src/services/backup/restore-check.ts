import type {
  BridgeData,
  EntityMappingConfig,
} from "@home-assistant-matter-hub/common";
import { Logger } from "@matter/general";
import { memoize, orderBy } from "lodash-es";
import { createEndpointId } from "../../matter/endpoints/entity-endpoint.js";
import {
  identityKey,
  lastEntityId,
  mappingMoves,
} from "../bridges/identity-resolver.js";
import type { HomeAssistantEntities } from "../home-assistant/home-assistant-registry.js";
import type { IdentityRecord } from "../storage/entity-identity-storage.js";

const log = Logger.get("RestoreCheck");

const NUMBER_FILE = ".__number__";

interface SavedDevices {
  total: number;
  /** The entity_ids of the devices that no entity here takes over. */
  missing: string[];
}

const device = (endpointId: string, anchorEntityId: string) =>
  `${endpointId} ${anchorEntityId}`;

/**
 * Compares the devices of a bridge in a backup with those that the entities
 * here get from IdentityResolver after the restore. It does not look at the
 * bridge filter.
 */
export function checkSavedDevices(
  bridge: BridgeData,
  identities: Record<string, IdentityRecord>,
  mappings: EntityMappingConfig[] | undefined,
  files: string[],
  entities: HomeAssistantEntities,
): SavedDevices | undefined {
  // nothing loaded from Home Assistant yet
  if (Object.keys(entities).length === 0) return undefined;
  try {
    const { stableIdentity, includeHiddenEntities } = bridge.featureFlags ?? {};
    // The order of the resolver turned around, so of several on an entity_id or a
    // device the last one counts. Those still there have no missingSince.
    const records = new Map(
      orderBy(
        Object.entries(identities).filter(
          ([, r]) =>
            typeof r?.endpointId === "string" &&
            typeof lastEntityId(r) === "string",
        ),
        [([, r]) => r.missingSince, ([, r]) => r.createdAt ?? ""],
        ["desc", "desc"],
      ).reverse(),
    );
    const mapped = new Map(mappings?.map((m) => [m.entityId, m]));
    const keyOf = (entity_id: string) =>
      stableIdentity === true
        ? identityKey({ entity_id, registry: entities[entity_id] })
        : null;
    const entityIds = new Map(
      Object.keys(entities).map((id) => [keyOf(id), id]),
    );

    // BridgeRegistry leaves the others out
    const visible = (entityId: string) => {
      const entity = entities[entityId];
      return (
        entity &&
        entity.disabled_by == null &&
        (entity.hidden_by == null || includeHiddenEntities)
      );
    };

    // A new entity takes over the device of a gone one on its last entity_id.
    const gone = new Map<string, IdentityRecord>();
    const renames: [string, string][] = [];
    for (const [key, r] of records) {
      const now = entityIds.get(key);
      if (now == null) gone.set(lastEntityId(r), r);
      else if (visible(now)) renames.push([lastEntityId(r), now]);
    }
    const moves = mappingMoves(renames, (id) => mapped.get(id));
    const moved = new Map(mapped);
    for (const { from } of moves) moved.delete(from);
    for (const { to, old } of moves) moved.set(to, old);

    // once per entity, a made-up file can have a huge custom name
    const deviceOf = memoize((entityId: string) => {
      const mapping = moved.get(entityId);
      if (!visible(entityId) || mapping?.disabled) return undefined;
      const key = keyOf(entityId);
      const r = key && (records.get(key) ?? gone.get(entityId));
      return r
        ? device(r.endpointId, r.anchorEntityId)
        : device(createEndpointId(entityId, mapping?.customName), entityId);
    });

    // Most battery, signal or update sensors never had a device of their own,
    // so the backup has no endpoint number for them.
    const prefix = `identity/${bridge.id}/root.parts.`;
    const numbered = new Set(
      files
        .filter((f) => f.startsWith(prefix) && f.endsWith(NUMBER_FILE))
        .map((f) =>
          decodeURIComponent(
            f.slice(prefix.length, -NUMBER_FILE.length),
          ).replace("aggregator.parts.", ""),
        ),
    );
    const saved = new Map<string, string>();
    const here = new Set<string>();
    // Its own entity is here, turned on or not, so no other one gets the device.
    const own = new Map<string, boolean>();
    for (const [key, r] of records) {
      const from = lastEntityId(r);
      const now = entityIds.get(key);
      const id = device(r.endpointId, r.anchorEntityId);
      if (now != null) {
        // the one in the bridge comes first
        if (visible(now) || !own.has(id)) own.set(id, deviceOf(now) != null);
      } else if (deviceOf(from) === id || deviceOf(r.anchorEntityId) === id) {
        here.add(id);
      }
      if (
        r.missingSince == null &&
        !mapped.get(from)?.disabled &&
        numbered.has(r.endpointId)
      ) {
        saved.set(id, from);
      }
    }
    if (saved.size === 0) return undefined;
    const missing = [...saved]
      .filter(([id]) => !(own.get(id) ?? here.has(id)))
      .map(([, entityId]) => entityId)
      .sort();
    return { total: saved.size, missing };
  } catch (e) {
    log.warn(`Could not compare the devices of bridge ${bridge.name}:`, e);
    return undefined;
  }
}
