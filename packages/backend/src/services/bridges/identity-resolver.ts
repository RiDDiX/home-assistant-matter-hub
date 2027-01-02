import type {
  EntityMappingConfig,
  HomeAssistantEntityRegistry,
} from "@home-assistant-matter-hub/common";
import type { Logger } from "@matter/general";
import { orderBy } from "lodash-es";
import { createEndpointId } from "../../matter/endpoints/entity-endpoint.js";
import type {
  EntityIdentityStorage,
  IdentityRecord,
} from "../storage/entity-identity-storage.js";
import type { EntityMappingStorage } from "../storage/entity-mapping-storage.js";

// Only entity_id and the registry are needed to key an identity.
export interface IdentityEntity {
  entity_id: string;
  registry?: HomeAssistantEntityRegistry;
}

export interface ResolvedIdentity {
  endpointId: string;
  anchorEntityId: string;
  protected: boolean;
  // set when a FLOW 1 rename was detected, so the caller can move its in-memory
  // fingerprint entry from the old entity id to the new one.
  renamedFrom?: string;
}

export interface ResolveOptions {
  stableIdentity: boolean;
  // true when a DIFFERENT identity already claims this endpoint id in the
  // current build pass. A keyless entity (key null) only yields to a keyed
  // one.
  isEndpointIdTaken(endpointId: string, key: string | null): boolean;
  // resolveIdentities re-keyed the whole pass already, a second move per
  // entity would carry a mapping on into a slot the batch just freed
  mappingsRekeyed?: boolean;
  // the endpoint id the entity_id is mounted at now
  mountedId?: string;
}

// NUL separates the parts so an entity_id or platform value can never forge
// another entity's key.
const SEP = "\u0000";

// Stable key for an entity: the HA entity registry unique_id scoped by platform
// and domain. Returns null when the entity has no registry unique_id/platform,
// which keeps such entities on the legacy entity_id derivation (FLOW 3).
export function identityKey(entity: IdentityEntity): string | null {
  const uniqueId = entity.registry?.unique_id;
  const platform = entity.registry?.platform;
  if (!uniqueId || !platform) {
    return null;
  }
  const domain = entity.entity_id.split(".")[0];
  return platform + SEP + domain + SEP + uniqueId;
}

// endpoint id -> the entity that gets it in this pass
type Owners = Map<string, { key: string | null; entityId: string }>;

const isLive = (r: IdentityRecord) => r.missingSince == null;

export const lastEntityId = (r: IdentityRecord) =>
  r.lastEntityId ?? r.anchorEntityId;

const createdAt = (r: IdentityRecord) => r.createdAt ?? "";

function freeAnchor(
  anchorEntityId: string,
  entityId: string,
  others: IdentityRecord[],
): string {
  const held = new Set(others.map((r) => r.anchorEntityId));
  let free = anchorEntityId;
  // no entity_id has a #, light.a_2 could be another device
  for (let n = 2; held.has(free); n++) free = `${entityId}#${n}`;
  return free;
}

/**
 * The mappings that go with a rename. One stays when the new entity_id has a
 * mapping already, unless that one moves away in the same batch.
 */
export function mappingMoves(
  renames: [string, string][],
  getMapping: (entityId: string) => EntityMappingConfig | undefined,
) {
  let moves = renames.flatMap(([from, to]) => {
    const old = from === to ? undefined : getMapping(from);
    return old ? [{ from, to, old }] : [];
  });
  for (let changed = true; changed; ) {
    const freed = new Set(moves.map((m) => m.from));
    const kept = moves.filter((m) => freed.has(m.to) || !getMapping(m.to));
    changed = kept.length !== moves.length;
    moves = kept;
  }
  return moves;
}

/**
 * Resolves the stable endpoint id and identity anchor for an entity.
 *
 * Seeding is unconditional: even with stableIdentity off, the first sighting of
 * a keyed entity writes a record capturing today's derivation, and while off the
 * record is kept in lock-step with the live legacy derivation (re-seeded on a
 * rename or customName change). Consumption of the frozen identity, and the
 * mapping re-key that goes with it, are gated behind the flag, so flipping it on
 * later works off a fully seeded map and never re-mints an existing device.
 */
export class IdentityResolver {
  constructor(
    private readonly identityStorage: EntityIdentityStorage,
    private readonly mappingStorage: EntityMappingStorage,
  ) {}

  /** Reads the current endpoint id without seeding or re-keying identity. */
  peekEndpointId(
    bridgeId: string,
    entity: HomeAssistantEntityRegistry,
    stableIdentity: boolean,
  ): string | undefined {
    const entityId = entity.entity_id;
    const key = stableIdentity
      ? identityKey({ entity_id: entityId, registry: entity })
      : null;
    const record =
      key == null ? undefined : this.identityStorage.getIdentity(bridgeId, key);
    const previousEntityId = record?.lastEntityId ?? record?.anchorEntityId;
    const mapping =
      this.mappingStorage.getMapping(bridgeId, entityId) ??
      (previousEntityId && previousEntityId !== entityId
        ? this.mappingStorage.getMapping(bridgeId, previousEntityId)
        : undefined);
    if (mapping?.disabled) return undefined;
    return (
      record?.endpointId ?? createEndpointId(entityId, mapping?.customName)
    );
  }

  // Resolves one build pass in the given order. With the flag on, every id
  // frozen for an entity of this pass is reserved up front (the entity mounted
  // at it wins, else the first record in order), then every other stored id,
  // so neither a new key nor a keyless entity takes it whatever the order.
  // mounted maps entity_id to the endpoint id it is mounted at now, returned has
  // the keys that were gone until this pass, they still have their tombstone.
  async resolveIdentities(
    bridgeId: string,
    entities: IdentityEntity[],
    getMapping: (entityId: string) => EntityMappingConfig | undefined,
    stableIdentity: boolean,
    log: Logger,
    mounted?: ReadonlyMap<string, string>,
    returned: ReadonlySet<string> = new Set(),
  ): Promise<Map<string, ResolvedIdentity>> {
    const owners: Owners = new Map();
    const frozenIds = new Map<string | null, string>();
    const keys = new Map(entities.map((e) => [e.entity_id, identityKey(e)]));
    // entity_ids that still have the entity of an earlier pass
    const settled = new Set<string>();
    // without a record what is mounted counts, unless a record holds the id
    const unrecorded: Owners = new Map();
    if (stableIdentity) {
      const held = new Set<string>();
      for (const [key, r] of this.identityStorage.getBridgeIdentities(
        bridgeId,
      )) {
        frozenIds.set(key, r.endpointId);
        if (isLive(r) || returned.has(key)) held.add(r.endpointId);
      }
      const renames: [string, string][] = [];
      for (const [entityId, key] of keys) {
        const existing = key && this.identityStorage.getIdentity(bridgeId, key);
        const id = mounted?.get(entityId);
        if (existing) {
          const from = lastEntityId(existing);
          if (from !== entityId) renames.push([from, entityId]);
          else if (!returned.has(key)) settled.add(from);
        } else if (id && !held.has(id)) {
          unrecorded.set(id, { key, entityId });
          settled.add(entityId);
        }
      }
      // The mapping of a settled entity_id stays when the entity before it gets
      // a new one.
      await this.rekeyMappings(
        bridgeId,
        renames.filter(([from]) => !settled.has(from)),
      );
    }
    // No record changes before that write went through, the next pass or the next
    // start repeats it with the same result.
    for (const key of returned) {
      this.identityStorage.clearIdentityMissing(bridgeId, key);
    }
    if (stableIdentity) {
      this.splitAnchors(bridgeId, entities, getMapping, returned, mounted);
      // One that returns must not take a shared id from the one in use.
      for (const entity of orderBy(entities, (e) =>
        returned.has(identityKey(e) ?? ""),
      )) {
        const key = identityKey(entity);
        const existing =
          key == null
            ? undefined
            : this.identityStorage.getIdentity(bridgeId, key);
        if (key == null || !existing) continue;
        // The mounted entity keeps a shared id, else the file and the node
        // disagree and the two swap numbers on the next restart (#543).
        if (
          !owners.has(existing.endpointId) ||
          mounted?.get(entity.entity_id) === existing.endpointId
        ) {
          owners.set(existing.endpointId, { key, entityId: entity.entity_id });
        }
      }
      // An entity still in HA but outside this pass keeps its id reserved, so
      // it gets its own number back when it returns. A gone one leaves it to a
      // re-pair on its entity_id.
      for (const [key, r] of this.identityStorage.getBridgeIdentities(
        bridgeId,
      )) {
        if (isLive(r) && !owners.has(r.endpointId)) {
          owners.set(r.endpointId, { key, entityId: lastEntityId(r) });
        }
      }
      for (const [id, owner] of unrecorded) owners.set(id, owner);
      this.takeOver(bridgeId, keys, owners, mounted);
    }
    const resolved = new Map<string, ResolvedIdentity>();
    for (const entity of entities) {
      const res = await this.resolveIdentity(
        bridgeId,
        entity,
        getMapping(entity.entity_id),
        {
          stableIdentity,
          isEndpointIdTaken: (id, key) =>
            owners.has(id) && owners.get(id)?.key !== key,
          mappingsRekeyed: true,
          mountedId: mounted?.get(entity.entity_id),
        },
      );
      if (settled.has(res.renamedFrom ?? "")) res.renamedFrom = undefined;
      resolved.set(entity.entity_id, res);
      const frozen = frozenIds.get(identityKey(entity));
      if (frozen != null && res.endpointId !== frozen) {
        log.warn(
          `${entity.entity_id} shares endpoint id ${frozen} with ${owners.get(frozen)?.entityId}, moved it to ${res.endpointId}`,
        );
      }
      if (!owners.has(res.endpointId)) {
        owners.set(res.endpointId, {
          key: identityKey(entity),
          entityId: entity.entity_id,
        });
      }
    }
    // Entities without a record step aside from every anchor in use, so last.
    if (stableIdentity) {
      const live = this.records(bridgeId).filter(isLive);
      for (const [entityId, res] of resolved) {
        if (!res.protected) {
          res.anchorEntityId = freeAnchor(entityId, entityId, live);
        }
      }
    }
    return resolved;
  }

  async resolveIdentity(
    bridgeId: string,
    entity: IdentityEntity,
    mapping: EntityMappingConfig | undefined,
    opts: ResolveOptions,
  ): Promise<ResolvedIdentity> {
    const entityId = entity.entity_id;
    const key = identityKey(entity);

    // FLOW 3: no stable key, keep today's entity_id derivation, no record.
    // With the flag on it still steps aside from an id a keyed entity holds.
    if (key == null) {
      const desired = createEndpointId(entityId, mapping?.customName);
      let endpointId = desired;
      let n = 2;
      while (opts.stableIdentity && opts.isEndpointIdTaken(endpointId, null)) {
        endpointId = `${desired}_${n++}`;
      }
      return {
        endpointId,
        anchorEntityId: entityId,
        protected: false,
      };
    }

    const existing = this.identityStorage.getIdentity(bridgeId, key);

    // FLOW 1: a record exists. With the flag on the frozen identity is consumed;
    // with it off the live legacy derivation is returned and the record is kept
    // in lock-step with it, so a later flip-on is always a no-op.
    if (existing) {
      const renamedFrom =
        existing.lastEntityId !== entityId
          ? (existing.lastEntityId ?? existing.anchorEntityId)
          : undefined;

      if (opts.stableIdentity) {
        // Another record can already hold the same frozen id; this one then
        // moves to the next free suffix so both devices mount.
        let endpointId = existing.endpointId;
        let n = 2;
        while (opts.isEndpointIdTaken(endpointId, key)) {
          endpointId = `${existing.endpointId}_${n++}`;
        }
        // A rename records the new entity_id and carries the mapping across; the
        // endpoint id and anchor stay frozen. Re-key first: a failed write then
        // leaves the record on the old entity_id and the next pass retries.
        if (renamedFrom && !opts.mappingsRekeyed) {
          await this.rekeyMappings(bridgeId, [[renamedFrom, entityId]]);
        }
        if (renamedFrom || endpointId !== existing.endpointId) {
          this.identityStorage.setIdentity(bridgeId, key, {
            ...existing,
            endpointId,
            lastEntityId: entityId,
          });
        }
        return {
          endpointId,
          anchorEntityId: existing.anchorEntityId,
          protected: true,
          renamedFrom,
        };
      }

      // Flag off: controllers see today's legacy derivation, so the record must
      // track it. Re-seed whenever it diverges (a rename, or a customName change
      // that moves the endpoint id), else a later flip-on would consume a stale
      // record and re-mint the live device.
      const liveEndpointId = createEndpointId(entityId, mapping?.customName);
      if (
        existing.endpointId !== liveEndpointId ||
        existing.anchorEntityId !== entityId ||
        existing.lastEntityId !== entityId
      ) {
        this.identityStorage.setIdentity(bridgeId, key, {
          ...existing,
          endpointId: liveEndpointId,
          anchorEntityId: entityId,
          lastEntityId: entityId,
        });
      }
      return {
        endpointId: liveEndpointId,
        anchorEntityId: entityId,
        protected: false,
        renamedFrom,
      };
    }

    // FLOW 2: first sight of a keyed entity, seed a record from today's
    // derivation. This is the migration: the first build after upgrade records
    // the current ids, so nothing re-mints.
    const desired = createEndpointId(entityId, mapping?.customName);
    let endpointId = desired;
    let anchorEntityId = entityId;
    if (opts.stableIdentity) {
      // Only make unique when the frozen id will actually be used, so a record
      // seeded while the flag is off stays identical to today's derivation.
      let n = 2;
      while (opts.isEndpointIdTaken(endpointId, key)) {
        endpointId = `${desired}_${n++}`;
      }
      // It was there without a unique_id before, maybe on a suffixed id.
      if (opts.mountedId && !opts.isEndpointIdTaken(opts.mountedId, key)) {
        endpointId = opts.mountedId;
      }
      // A renamed entity keeps its old anchor, a gone one may come back to it.
      // Only with one that this entity replaces is it shared.
      anchorEntityId = freeAnchor(
        entityId,
        entityId,
        this.records(bridgeId).filter(
          (r) =>
            isLive(r) ||
            (lastEntityId(r) !== entityId && r.endpointId !== endpointId),
        ),
      );
    }
    const record: IdentityRecord = {
      endpointId,
      anchorEntityId,
      lastEntityId: entityId,
      createdAt: new Date().toISOString(),
    };
    this.identityStorage.setIdentity(bridgeId, key, record);

    if (opts.stableIdentity) {
      return {
        endpointId: record.endpointId,
        anchorEntityId: record.anchorEntityId,
        protected: true,
      };
    }
    return {
      endpointId: desired,
      anchorEntityId: entityId,
      protected: false,
    };
  }

  private records(bridgeId: string): IdentityRecord[] {
    return [...this.identityStorage.getBridgeIdentities(bridgeId).values()];
  }

  // A new entity on the entity_id of a gone one is its re-pair and takes over
  // endpoint id and anchor, whatever a rename or custom name makes of today's
  // derivation. Up front, so that no other new entity on an older name of the
  // gone one gets them. Nothing that is mounted moves for it: not the entity
  // itself, which only got its unique_id later, and no other without a record.
  private takeOver(
    bridgeId: string,
    keys: ReadonlyMap<string, string | null>,
    owners: Owners,
    mounted?: ReadonlyMap<string, string>,
  ): void {
    // After a restore all of them are gone since the same moment, and one that
    // was renamed outside the bridge still names its old entity_id. The newer
    // record is right more often then.
    for (const r of orderBy(
      this.records(bridgeId).filter((r) => !isLive(r)),
      ["missingSince", createdAt],
      ["desc", "desc"],
    )) {
      const entityId = lastEntityId(r);
      const key = keys.get(entityId);
      const owner = owners.get(r.endpointId);
      if (
        key == null ||
        this.identityStorage.getIdentity(bridgeId, key) ||
        (owner && owner.key !== key) ||
        (mounted?.get(entityId) ?? r.endpointId) !== r.endpointId
      ) {
        continue;
      }
      owners.set(r.endpointId, { key, entityId });
      this.identityStorage.setIdentity(bridgeId, key, {
        endpointId: r.endpointId,
        anchorEntityId: freeAnchor(
          r.anchorEntityId,
          entityId,
          this.records(bridgeId).filter(isLive),
        ),
        lastEntityId: entityId,
        createdAt: new Date().toISOString(),
      });
    }
  }

  // Two live devices on one anchor would share uniqueId and serialNumber. One of
  // this pass keeps it, rather not one that just returned. Of two that an older
  // version left like that one that is not disabled, then the newer one, it took
  // the place of the other.
  private splitAnchors(
    bridgeId: string,
    entities: IdentityEntity[],
    getMapping: (entityId: string) => EntityMappingConfig | undefined,
    returned: ReadonlySet<string>,
    mounted?: ReadonlyMap<string, string>,
  ): void {
    const here = new Map(
      entities.map((e) => [identityKey(e), getMapping(e.entity_id)?.disabled]),
    );
    const holders = new Map<string, IdentityRecord>();
    for (const [key, r] of orderBy(
      [...this.identityStorage.getBridgeIdentities(bridgeId)],
      [
        ([key]) => here.has(key),
        ([key]) => !returned.has(key),
        ([key]) => !here.get(key),
        ([, r]) => createdAt(r),
      ],
      ["desc", "desc", "desc", "desc"],
    )) {
      if (!isLive(r)) continue;
      const holder = holders.get(r.anchorEntityId);
      if (!holder) {
        holders.set(r.anchorEntityId, r);
        continue;
      }
      const all = this.records(bridgeId);
      let endpointId = r.endpointId;
      if (endpointId === holder.endpointId) {
        const held = new Set(all.map((o) => o.endpointId));
        for (const id of mounted?.values() ?? []) held.add(id);
        for (let n = 2; held.has(endpointId); n++) {
          endpointId = `${r.endpointId}_${n}`;
        }
      }
      this.identityStorage.setIdentity(bridgeId, key, {
        ...r,
        endpointId,
        anchorEntityId: freeAnchor(r.anchorEntityId, lastEntityId(r), all),
      });
    }
  }

  // Carry mappings from the old entity_ids to the new ones on rename. anchorEntityId
  // never changes, only the mapping key. A manual mapping under the new id is never
  // clobbered. All old mappings are read before any write, so two entities swapping
  // entity_ids keep their own.
  private async rekeyMappings(
    bridgeId: string,
    renames: [string, string][],
  ): Promise<void> {
    const moves = mappingMoves(renames, (entityId) =>
      this.mappingStorage.getMapping(bridgeId, entityId),
    );
    const written = new Set(moves.map((m) => m.to));
    const before = [...new Set(moves.flatMap((m) => [m.from, m.to]))].map(
      (entityId) =>
        [entityId, this.mappingStorage.getMapping(bridgeId, entityId)] as const,
    );
    try {
      for (const { to, old } of moves) {
        await this.mappingStorage.setMapping({
          ...old,
          bridgeId,
          entityId: to,
        });
      }
      for (const { from } of moves) {
        if (!written.has(from)) {
          await this.mappingStorage.deleteMapping(bridgeId, from);
        }
      }
    } catch (e) {
      // The storage changes its memory before the file write that failed, so a
      // half done swap would be swapped back by the retry. Put every slot back.
      for (const [entityId, mapping] of before) {
        await (mapping
          ? this.mappingStorage.setMapping({ ...mapping, bridgeId, entityId })
          : this.mappingStorage.deleteMapping(bridgeId, entityId)
        ).catch(() => {});
      }
      throw e;
    }
  }
}
