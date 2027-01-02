import {
  type EntityCheckVerdict,
  type EntityMappingConfig,
  type EntityNames,
  type FailedEntity,
  type HomeAssistantDomain,
  MAX_SERVER_MODE_DEVICES,
} from "@home-assistant-matter-hub/common";
import type { Logger } from "@matter/general";
import { Service } from "../../core/ioc/service.js";
import {
  duplicateNumberTags,
  setNumberTag,
} from "../../matter/endpoints/duplicate-tags.js";
import {
  createEndpointId,
  type EntityEndpoint,
} from "../../matter/endpoints/entity-endpoint.js";
import { LegacyEndpoint } from "../../matter/endpoints/legacy/legacy-endpoint.js";
import type { ServerModeServerNode } from "../../matter/endpoints/server-mode-server-node.js";
import { ServerModeVacuumEndpoint } from "../../matter/endpoints/server-mode-vacuum-endpoint.js";
import { isHeapUnderPressure } from "../../utils/log-memory.js";
import { resolveNodeLabel } from "../../utils/node-label.js";
import { subscribeEntities } from "../home-assistant/api/subscribe-entities.js";
import type { HomeAssistantClient } from "../home-assistant/home-assistant-client.js";
import type { HomeAssistantStates } from "../home-assistant/home-assistant-registry.js";
import type { EntityIdentityStorage } from "../storage/entity-identity-storage.js";
import type { EntityMappingStorage } from "../storage/entity-mapping-storage.js";
import {
  buildPresentEntityIds,
  buildPresentIdentityKeys,
  stampIdentityPresence,
  stampMappingPresence,
} from "../storage/orphan-cleanup.js";
import type { BridgeDataProvider } from "./bridge-data-provider.js";
import {
  ENDPOINT_REMOVAL_GRACE_MS,
  ENTITY_FAILURE_RETRIES,
  hasAllocatedEndpoint,
  type PendingRemoval,
  removalDue,
} from "./bridge-endpoint-manager.js";
import { type BridgeRegistry, NO_STATE_YET } from "./bridge-registry.js";
import { explainEntity } from "./entity-check.js";
import { EntityMappingSync, fingerprintChange } from "./entity-mapping-sync.js";
import { IdentityResolver } from "./identity-resolver.js";
import {
  bumpConfigurationVersion,
  TopologyTracker,
} from "./topology-tracker.js";

interface ManagedEndpoint {
  endpoint: EntityEndpoint;
  fingerprint: string;
  // Common Number tag it was built with, see duplicateNumberTags
  tag?: number;
  // contact a lock was built with, it only reads it and claims nothing
  doorPositionEntity?: string;
}

/**
 * ServerModeEndpointManager manages the device endpoints for server mode.
 * Unlike BridgeEndpointManager which uses an AggregatorEndpoint, this manager
 * adds devices directly to the ServerNode. One node can carry several flat
 * sibling endpoints (#301); the primary entity (first include matcher) drives
 * the node identity and the advertised device type.
 */
export class ServerModeEndpointManager extends Service {
  private entityIds: string[] = [];
  private unsubscribe?: () => void;
  private observingRequested = false;
  private _failedEntities: FailedEntity[] = [];
  private _refreshIncomplete = false;
  private _refreshDeferred = false;
  private _waitingForAllocatedEndpointState = false;
  private _allocatedEndpointFailed = false;
  // last create or add failure per entity and how often it repeated in a row
  private readonly createFailures = new Map<
    string,
    { reason: string; count: number }
  >();
  private readonly endpoints = new Map<string, ManagedEndpoint>();
  // Identity inputs of the primary entity as last pushed to the root node,
  // so a rename re-runs it and an unchanged refresh does not (#467).
  private lastServerNodeIdentity?: string;
  private readonly mappingSync: EntityMappingSync;
  // Same grace as the aggregator manager: server mode deleted on the FIRST
  // refresh an entity was absent, so one partial HA snapshot re-minted the
  // device (#438).
  private readonly pendingRemovals = new Map<string, PendingRemoval>();
  private removalRecheckTimer: ReturnType<typeof setTimeout> | null = null;
  // endpoint id -> entity that closed but may come back (disable). Its number
  // is still parked, so nobody else may mount on that id (#438).
  private readonly parkedEndpointIds = new Map<string, string>();
  // Bumped on every stop, so a refresh that was already running cannot arm a
  // timer on a bridge that has since stopped.
  private lifecycle = 0;
  // the root PartsList moves with the devices, so does ConfigurationVersion
  private readonly topology: TopologyTracker;
  private entitiesReconciled = false;
  // a compare during a refresh would see a half applied set
  private refreshing = false;

  get failedEntities(): FailedEntity[] {
    return this._failedEntities.map((f) => ({
      ...f,
      ...this.entityNames(f.entityId),
    }));
  }

  /** The UI names of an entity: custom name, then its HA names (#589, #580). */
  entityNames(entityId: string): EntityNames {
    return this.registry.entityNames(
      entityId,
      this.getEntityMapping(entityId)?.customName,
    );
  }

  /** Whether an entity is mounted here, and if not, why. */
  explainEntity(entityId: string): EntityCheckVerdict {
    const verdict = explainEntity(entityId, {
      registry: this.registry,
      mappingOf: (id) => this.getEntityMapping(id),
      endpoints: this.devices,
      failedEntities: this.failedEntities,
      claimedBy: this.claimantOf(entityId),
      refreshDeferred: this.refreshDeferred,
    });
    // The node stands for the devices it has, anything else belongs on
    // another bridge.
    const primary = this.devices[0]?.entityId;
    return primary && verdict.reason === "not_included"
      ? { reason: "server_mode_occupied", device: { entityId: primary } }
      : verdict;
  }

  // The entity that exposes this one through its mapped entities, e.g. the
  // vacuum auto-claims its battery and mode selects.
  private claimantOf(entityId: string): string | undefined {
    return [...this.endpoints].find(
      ([id, entry]) =>
        id !== entityId &&
        entry.doorPositionEntity !== entityId &&
        entry.endpoint.mappedEntityIds.includes(entityId),
    )?.[0];
  }

  /** All device endpoints, primary first. */
  get devices(): EntityEndpoint[] {
    return [...this.endpoints.values()].map((entry) => entry.endpoint);
  }

  private readonly identityResolver: IdentityResolver;

  constructor(
    private readonly serverNode: ServerModeServerNode,
    private readonly client: HomeAssistantClient,
    private readonly registry: BridgeRegistry,
    private readonly mappingStorage: EntityMappingStorage,
    private readonly identityStorage: EntityIdentityStorage,
    private readonly dataProvider: BridgeDataProvider,
    private readonly log: Logger,
  ) {
    super("ServerModeEndpointManager");
    this.identityResolver = new IdentityResolver(
      identityStorage,
      mappingStorage,
    );
    this.mappingSync = new EntityMappingSync(
      registry,
      (entityId) => this.getEntityMapping(entityId),
      log,
      false,
    );
    this.topology = new TopologyTracker(
      serverNode,
      () =>
        this.entitiesReconciled &&
        !this.refreshing &&
        // a partial set waits for its retries, not past them
        (!this._refreshIncomplete || this.registry.refreshRetriesSpent),
      log,
    );
    this.topology.handler = bumpConfigurationVersion(serverNode, log);
  }

  private getEntityMapping(entityId: string): EntityMappingConfig | undefined {
    return this.mappingStorage.getMapping(this.dataProvider.id, entityId);
  }

  async startObserving(): Promise<void> {
    // Only the subscription resets here. stopObserving is the lifecycle stop
    // and would take the removal timer with it (#438).
    this.clearSubscription();
    // Wanting to observe and holding a subscription differ: a node started
    // while HA was down has no entities yet, and only this flag gets it
    // subscribed once the first trusted refresh brings them in.
    this.observingRequested = true;

    if (!this.entityIds.length) {
      return;
    }

    const subscriptionIds = this.collectSubscriptionEntityIds();
    this.unsubscribe = subscribeEntities(
      this.client.connection,
      (e, changed) =>
        this.updateStates(e, changed).catch((err) =>
          this.log.warn("State update failed:", err),
        ),
      subscriptionIds,
    );
  }

  private collectSubscriptionEntityIds(): string[] {
    const ids = new Set(this.entityIds);
    for (const entry of this.endpoints.values()) {
      for (const mappedId of entry.endpoint.mappedEntityIds) {
        ids.add(mappedId);
      }
    }
    for (const id of this.mappingSync.candidateSensorIds()) {
      ids.add(id);
    }
    return [...ids];
  }

  private clearSubscription(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  stopObserving(): void {
    this.observingRequested = false;
    this.entitiesReconciled = false;
    this.topology.stop();
    this.lifecycle++;
    this.clearSubscription();
    // Bridges stop through this, never through dispose(), so the recheck
    // timer has to die here or it refreshes a stopped node.
    if (this.removalRecheckTimer) {
      clearTimeout(this.removalRecheckTimer);
      this.removalRecheckTimer = null;
    }
    this.mappingSync.cancelRetry();
  }

  /** Primary first (the entity the first include matcher tests true for). */
  private orderEntityIds(ids: string[]): string[] {
    const firstMatcher = this.dataProvider.filter?.include?.[0];
    const primary = firstMatcher
      ? this.registry.firstEntityMatching(firstMatcher)
      : undefined;
    if (!primary || !ids.includes(primary)) {
      return [...ids];
    }
    return [primary, ...ids.filter((id) => id !== primary)];
  }

  private async removeEndpoints(entityIds: string[]): Promise<void> {
    for (const entityId of entityIds) {
      const entry = this.endpoints.get(entityId);
      if (!entry) continue;
      try {
        await entry.endpoint.delete();
      } catch (e) {
        // still attached, keep tracking it like closeEndpoint does
        this.log.warn(`Failed to delete endpoint ${entityId}:`, e);
        continue;
      }
      this.serverNode.forgetDevice(entry.endpoint);
      this.endpoints.delete(entityId);
    }
  }

  // Filtered entities skip #438 grace; close() reserves numbers (#468, #404).
  // Return only ids absent from HA.
  private async closeFilteredOut(candidateIds: string[]): Promise<string[]> {
    const fullEntities = this.registry.fullEntities;
    const absent: string[] = [];
    for (const id of candidateIds) {
      if (fullEntities[id] == null) {
        absent.push(id);
        continue;
      }
      this.log.info(
        `Entity ${id} is no longer exposed by the filter, removing endpoint`,
      );
      await this.closeEndpoint(id);
      this.pendingRemovals.delete(id);
    }
    return absent;
  }

  // Absence-driven removals wait out the grace window AND a fresh successful
  // HA reload, so restarts and stale snapshots never erase numbers (#438).
  // Returns the ids whose absence is confirmed, ready for removeAfterGrace.
  private removableAfterGrace(entityIds: string[]): string[] {
    const now = Date.now();
    const generation = this.registry.snapshotGeneration;
    const ready: string[] = [];
    for (const entityId of entityIds) {
      const entry = this.pendingRemovals.get(entityId);
      if (entry == null) {
        this.pendingRemovals.set(entityId, { since: now, generation });
        continue;
      }
      if (!removalDue(entry, now, this.client.runningSince, generation)) {
        continue;
      }
      ready.push(entityId);
    }
    return ready;
  }

  // Stable Device Identity keeps the number for a return (#543). A failed
  // removal keeps its pending entry, so the next refresh tries again.
  private async removeAfterGrace(entityIds: string[]): Promise<void> {
    const stableIdentity =
      this.dataProvider.featureFlags?.stableIdentity === true;
    for (const id of entityIds) {
      const entry = this.endpoints.get(id);
      if (entry) {
        this.log.info(
          `Removing endpoint ${id} (ep ${entry.endpoint.number}) after the grace window, ${stableIdentity ? "it keeps its number if it returns" : "controllers will see a new number if it returns"}`,
        );
        if (stableIdentity) await this.closeEndpoint(id);
        else await this.removeEndpoints([id]);
      }
      if (!this.endpoints.has(id)) this.pendingRemovals.delete(id);
    }
  }

  // refreshDevices only runs on registry-fingerprint changes, which may not
  // recur, so drive held removals to completion ourselves after the grace.
  private scheduleRemovalRecheck() {
    if (this.removalRecheckTimer) {
      clearTimeout(this.removalRecheckTimer);
      this.removalRecheckTimer = null;
    }
    if (this.pendingRemovals.size === 0) return;
    const lifecycle = this.lifecycle;
    this.removalRecheckTimer = setTimeout(() => {
      this.removalRecheckTimer = null;
      this.refreshDevices().catch((e) => {
        this.log.warn("Endpoint removal recheck failed:", e);
        // A failed refresh must not strand the held removals with no timer,
        // but a bridge that stopped meanwhile gets no new one.
        if (lifecycle === this.lifecycle) this.scheduleRemovalRecheck();
      });
    }, ENDPOINT_REMOVAL_GRACE_MS + 5_000);
  }

  // Like removeEndpoints but close() keeps the persisted number pre-allocated,
  // so a same-id recreate reuses it. Used on rename and same-id recreates (#404).
  private async closeEndpoint(entityId: string): Promise<void> {
    const entry = this.endpoints.get(entityId);
    if (!entry) return;
    try {
      await entry.endpoint.close();
    } catch (e) {
      // Still attached, so keep tracking it: dropping it here would hide the
      // endpoint id from the collision checks and the recreate would clash.
      this.log.warn(`Failed to close endpoint ${entityId}:`, e);
      return;
    }
    this.serverNode.forgetDevice(entry.endpoint);
    this.endpoints.delete(entityId);
  }

  // Overlapping runs both build the device, the second add fails and drops
  // the map entry of the mounted endpoint, so runs queue up like in bridge mode.
  private refreshChain: Promise<unknown> = Promise.resolve();

  // Whether the last run skipped the reconcile because HA was down or the
  // registry empty, unlike the other incomplete runs it mounted nothing.
  get refreshDeferred(): boolean {
    return this._refreshDeferred;
  }

  get allocatedEndpointFailed(): boolean {
    return this._allocatedEndpointFailed;
  }

  get waitingForAllocatedEndpointState(): boolean {
    return this._waitingForAllocatedEndpointState;
  }

  // Resolves false when the run left matching entities unmounted for a reason
  // that only passes with time (HA down, heap pressure, a failed add).
  refreshDevices(checkFilteredReservations = false): Promise<boolean> {
    const next = this.refreshChain.then(async () => {
      let complete = false;
      this.refreshing = true;
      try {
        await this.runRefreshDevices(checkFilteredReservations);
        complete = !this._refreshIncomplete;
      } finally {
        this.refreshing = false;
        // a start, an API refresh or a recheck needs the retry as much as a tick
        if (!complete) {
          // a throw left a partial set too, the gate waits for its retry
          this._refreshIncomplete = true;
          this.registry.markRefreshIncomplete();
          // the run that spends the last retry opens the gate, a deferred one too
          this.topology.reconciled();
        }
      }
      return complete;
    });
    this.refreshChain = next.catch(() => undefined);
    return next;
  }

  private async runRefreshDevices(
    checkFilteredReservations: boolean,
  ): Promise<void> {
    this._refreshIncomplete = false;
    const wasDeferred = this._refreshDeferred;
    this._refreshDeferred = false;
    this._waitingForAllocatedEndpointState = false;
    this._allocatedEndpointFailed = false;

    const lifecycle = this.lifecycle;
    const fullEntities = this.registry.fullEntities;
    const deferred =
      !this.client.haRunning || Object.keys(fullEntities).length === 0;
    if (!deferred) {
      this._waitingForAllocatedEndpointState = this.registry.refresh(
        (entityId) => this.getEntityMapping(entityId),
        checkFilteredReservations
          ? (entity) => {
              const id = this.identityResolver.peekEndpointId(
                this.dataProvider.id,
                entity,
                this.registry.isStableIdentityEnabled(),
              );
              return (
                id !== undefined && hasAllocatedEndpoint(this.serverNode, id)
              );
            }
          : undefined,
        true,
      );
    }
    let reconciled = false;

    try {
      // HA restarting or an empty registry means the snapshot cannot be
      // trusted, not that the device was removed. Deleting erases the Matter
      // number and controllers re-add it as new, losing groups, and stamping
      // tombstones from it would mark live entities missing (#438). Keep the
      // last good entity list and wait for HA.
      if (deferred) {
        this.pendingRemovals.clear();
        const message =
          "HA not running or registry empty, deferring server mode reconcile";
        // once per outage, the start gate retries every few seconds
        if (wasDeferred) this.log.debug(message);
        else this.log.warn(message);
        this._refreshIncomplete = true;
        this._refreshDeferred = true;
        return;
      }

      this._failedEntities = [];
      this.entityIds = this.registry.entityIds;

      // Reconcile orphan tombstones against the FULL HA registry before any
      // early return below, so a node whose only entity was removed still
      // tombstones its stored identity record. Keyed by the rename-stable
      // identity key, so a rename or a filter change never reads as a removal.
      const returned = stampIdentityPresence(
        this.identityStorage,
        this.dataProvider.id,
        buildPresentIdentityKeys(fullEntities),
      );
      // Same reconcile for stray custom mappings, keyed by entity_id: it
      // catches a flag-off rename that left the mapping at the old id and
      // keyless entities that have no identity record.
      stampMappingPresence(
        this.mappingStorage,
        this.dataProvider.id,
        buildPresentEntityIds(fullEntities),
      );

      const orderedIds = this.orderEntityIds(this.entityIds);
      const surplus = orderedIds.splice(MAX_SERVER_MODE_DEVICES);
      for (const entityId of surplus) {
        this._failedEntities.push({
          entityId,
          reason: `Server mode exposes at most ${MAX_SERVER_MODE_DEVICES} devices per node. Remove extra entities or create another standalone device.`,
        });
      }
      if (surplus.length > 0) {
        this.log.warn(
          `Server mode node is capped at ${MAX_SERVER_MODE_DEVICES} devices, ${surplus.length} entities skipped`,
        );
      }

      // Phase 0: resolve stable identities up front so a rename maps to its
      // existing endpoint id and keeps the device number (#404).
      const stableIdentity =
        this.dataProvider.featureFlags?.stableIdentity === true;
      const resolvedByEntity = await this.identityResolver.resolveIdentities(
        this.dataProvider.id,
        orderedIds.map((entityId) => ({
          entity_id: entityId,
          registry: this.registry.entity(entityId),
        })),
        (entityId) => this.getEntityMapping(entityId),
        stableIdentity,
        this.log,
        new Map(
          [...this.endpoints].map(([entityId, e]) => [entityId, e.endpoint.id]),
        ),
        returned,
      );

      if (this.entityIds.length === 0) {
        this.log.warn("Server mode bridge has no entities configured");
        const absent = await this.closeFilteredOut([...this.endpoints.keys()]);
        await this.removeAfterGrace(this.removableAfterGrace(absent));
        // surface the empty node in the UI instead of running silently
        this._failedEntities.push({
          entityId:
            this.dataProvider.filter?.include?.[0]?.value ??
            "(no entity configured)",
          reason:
            "No Home Assistant entity matched this bridge's filter. Check for typos or renamed/removed entities.",
        });
        reconciled = true;
        return;
      }

      const endpointIdToEntity = new Map<string, string>();
      for (const [entityId, resolved] of resolvedByEntity) {
        endpointIdToEntity.set(resolved.endpointId, entityId);
      }

      // drop endpoints whose entity no longer matches the filter. A rename keeps
      // its endpoint id under a different entity, so close() (keep number)
      // instead of delete() (frees number) for those (#404). That includes a
      // protected rename whose old name a new entity took in the same pass.
      const keep = new Set(orderedIds);
      for (const id of keep) {
        this.pendingRemovals.delete(id);
      }
      const removed = [...this.endpoints].flatMap(([id, entry]) => {
        const renamed = resolvedByEntity.get(
          endpointIdToEntity.get(entry.endpoint.id) ?? "",
        );
        return !keep.has(id) ||
          (renamed?.protected && renamed.renamedFrom === id)
          ? [id]
          : [];
      });
      const genuinelyRemoved: string[] = [];
      for (const oldId of removed) {
        const entry = this.endpoints.get(oldId);
        const claimant = entry
          ? endpointIdToEntity.get(entry.endpoint.id)
          : undefined;
        if (entry && claimant != null && claimant !== oldId) {
          await this.closeEndpoint(oldId);
          // the absence resolved as a rename, drop any pending stamp
          this.pendingRemovals.delete(oldId);
        } else {
          genuinelyRemoved.push(oldId);
        }
      }
      const absent = await this.closeFilteredOut(genuinelyRemoved);
      const confirmedRemoved = this.removableAfterGrace(absent);
      let structureChanged =
        removed.length > genuinelyRemoved.length ||
        genuinelyRemoved.length > absent.length ||
        confirmedRemoved.length > 0;
      await this.removeAfterGrace(confirmedRemoved);

      // Reserve every disabled entity's id up front: an active entity that
      // sorts earlier would otherwise mount on it first and inherit its
      // persisted number (#438).
      for (const entityId of orderedIds) {
        const mapping = this.getEntityMapping(entityId);
        if (!mapping?.disabled) continue;
        // Drop this entity's older reservations first: a customName edit
        // while disabled moves the id and the stale one would block others.
        for (const [id, owner] of this.parkedEndpointIds) {
          if (owner === entityId) this.parkedEndpointIds.delete(id);
        }
        this.parkedEndpointIds.set(
          this.endpoints.get(entityId)?.endpoint.id ??
            resolvedByEntity.get(entityId)?.endpointId ??
            createEndpointId(entityId, mapping.customName),
          entityId,
        );
      }

      // endpoint id of each entity built in this pass
      const fresh = new Map<string, string>();
      for (const entityId of orderedIds) {
        const mapping = this.getEntityMapping(entityId);

        if (mapping?.disabled) {
          this.log.warn(
            `Entity in server mode bridge is disabled: ${entityId}`,
          );
          // Disabling is reversible, so close() keeps the number, the way
          // plugin disable does (#439, #438). The id was reserved above.
          if (this.endpoints.has(entityId)) {
            await this.closeEndpoint(entityId);
            structureChanged = true;
          }
          this._failedEntities.push({
            entityId,
            reason: "The configured entity is disabled for this bridge.",
          });
          continue;
        }

        let existing = this.endpoints.get(entityId);

        const claimedBy = this.claimantOf(entityId);
        if (claimedBy) {
          // mounted standalone before the claim, e.g. a battery that was
          // unavailable when the vacuum was built (#498)
          if (existing) {
            await this.removeEndpoints([entityId]);
            structureChanged = true;
          }
          this._failedEntities.push({
            entityId,
            reason: `Already exposed through ${claimedBy} on this node.`,
          });
          continue;
        }

        const resolved = resolvedByEntity.get(entityId);
        // Like bridge mode: another entity had the entity_id before, close()
        // keeps the number for it.
        if (
          existing &&
          stableIdentity &&
          resolved &&
          resolved.endpointId !== existing.endpoint.id &&
          (resolved.protected ||
            this.identityStorage.heldByOtherIdentity(
              this.dataProvider.id,
              existing.endpoint.id,
            ))
        ) {
          this.log.info(
            `Endpoint ${existing.endpoint.id} belongs to another identity, moving ${entityId} to ${resolved.endpointId}`,
          );
          await this.closeEndpoint(entityId);
          if (this.endpoints.has(entityId)) {
            // still mounted at the old id, the next pass tries again
            const reason = `Endpoint ${existing.endpoint.id} did not close`;
            this.logCreateFailure(
              entityId,
              reason,
              `Failed to move ${entityId} to ${resolved.endpointId}:`,
              reason,
            );
            this._failedEntities.push({ entityId, reason });
            continue;
          }
          existing = undefined;
          structureChanged = true;
        }

        const currentFp =
          existing &&
          this.mappingSync.compareFingerprint(
            mapping,
            entityId,
            existing.fingerprint,
          );
        if (existing && existing.fingerprint === currentFp) {
          this.log.debug(`Device endpoint already exists for ${entityId}`);
          continue;
        }
        if (existing) {
          const detail = fingerprintChange(existing.fingerprint, currentFp);
          this.log.info(
            `Mapping changed for ${entityId}, recreating endpoint${detail && ` (${detail})`}`,
          );
          // Keep the number when the id is unchanged (protected entity, or a
          // customName edit that does not move the frozen id) (#404).
          if (resolved && existing.endpoint.id === resolved.endpointId) {
            await this.closeEndpoint(entityId);
          } else {
            await this.removeEndpoints([entityId]);
          }
          structureChanged = true;
        }

        // matter.js rejects duplicate endpoint ids at startup
        const endpointId =
          resolved?.endpointId ??
          createEndpointId(entityId, mapping?.customName);
        const collision = [...this.endpoints.entries()].find(
          ([, entry]) => entry.endpoint.id === endpointId,
        );
        const parkedBy = this.parkedEndpointIds.get(endpointId);
        if (collision || (parkedBy != null && parkedBy !== entityId)) {
          // one with another id by now leaves this id in its own turn, the
          // retry finds it free
          const own = collision && resolvedByEntity.get(collision[0]);
          if (own && own.endpointId !== endpointId) {
            this._refreshIncomplete = true;
          }
          this._failedEntities.push({
            entityId,
            reason: `Endpoint id collides with ${collision?.[0] ?? parkedBy}. Set distinct custom names.`,
          });
          continue;
        }

        if (isHeapUnderPressure()) {
          this._refreshIncomplete = true;
          this.log.error(
            "Memory pressure detected, cannot create device endpoint. " +
              "Reduce entities on other bridges or raise the heap (add-on: heap_size_mb option, container: NODE_OPTIONS=--max-old-space-size=1024).",
          );
          this._failedEntities.push({
            entityId,
            reason:
              "Skipped due to memory pressure, reduce entities or increase heap size",
          });
          continue;
        }

        try {
          const endpoint = await this.createEndpoint(
            entityId,
            mapping,
            resolved?.endpointId,
            resolved?.anchorEntityId,
          );

          if (!endpoint) {
            const hasState = !!this.registry.initialState(entityId);
            this._waitingForAllocatedEndpointState ||=
              !hasState && hasAllocatedEndpoint(this.serverNode, endpointId);
            this._failedEntities.push({
              entityId,
              reason: hasState
                ? "Failed to create endpoint - unsupported device type"
                : NO_STATE_YET,
            });
            continue;
          }

          // added below, once every sibling's device type is known
          this.endpoints.set(entityId, {
            endpoint,
            fingerprint: this.mappingSync.fingerprintAsBuilt(
              mapping,
              entityId,
              endpoint,
            ),
            doorPositionEntity: mapping?.doorPositionEntity,
          });
          fresh.set(entityId, endpointId);
        } catch (e) {
          this._allocatedEndpointFailed ||= hasAllocatedEndpoint(
            this.serverNode,
            endpointId,
          );
          const reason = e instanceof Error ? e.message : String(e);
          this.logCreateFailure(
            entityId,
            reason,
            `Failed to create server mode device ${entityId}:`,
            e,
          );
          this._failedEntities.push({ entityId, reason });
        }
      }

      // Same type siblings need a TagList (#301). It is fixed, so every tag is
      // settled before anything is added, and a mounted sibling whose tag has
      // to change is rebuilt. Sorted by endpoint id so a restart numbers alike.
      const tags = duplicateNumberTags(
        [...this.endpoints.values()]
          .map((entry) => entry.endpoint)
          .sort((a, b) => (a.id < b.id ? -1 : 1)),
      );
      for (const [entityId, entry] of [...this.endpoints]) {
        const tag = tags.get(entry.endpoint);
        // one held through the #438 grace or still without an HA state has
        // nothing to rebuild from, it stays as it is
        if (
          fresh.has(entityId) ||
          entry.tag === tag ||
          !keep.has(entityId) ||
          !this.registry.initialState(entityId)
        ) {
          continue;
        }
        await this.closeEndpoint(entityId);
        if (this.endpoints.has(entityId)) continue;
        structureChanged = true;
        try {
          const mapping = this.getEntityMapping(entityId);
          // same id, so it keeps its number
          const endpoint = await this.createEndpoint(
            entityId,
            mapping,
            entry.endpoint.id,
            resolvedByEntity.get(entityId)?.anchorEntityId,
          );
          if (!endpoint) throw new Error("Failed to rebuild endpoint");
          this.endpoints.set(entityId, {
            endpoint,
            fingerprint: this.mappingSync.fingerprintAsBuilt(
              mapping,
              entityId,
              endpoint,
            ),
            doorPositionEntity: mapping?.doorPositionEntity,
          });
          if (tag !== undefined) tags.set(endpoint, tag);
          fresh.set(entityId, endpoint.id);
        } catch (e) {
          this._allocatedEndpointFailed ||= hasAllocatedEndpoint(
            this.serverNode,
            entry.endpoint.id,
          );
          const reason = e instanceof Error ? e.message : String(e);
          this.logCreateFailure(
            entityId,
            reason,
            `Failed to rebuild server mode device ${entityId}:`,
            e,
          );
          this._failedEntities.push({ entityId, reason });
        }
      }

      for (const [entityId, endpointId] of fresh) {
        const entry = this.endpoints.get(entityId);
        if (!entry) continue;
        const allocated = hasAllocatedEndpoint(this.serverNode, endpointId);
        entry.tag = tags.get(entry.endpoint);
        try {
          if (entry.tag !== undefined) setNumberTag(entry.endpoint, entry.tag);
          await this.serverNode.addDevice(entry.endpoint);
        } catch (e) {
          this._allocatedEndpointFailed ||= allocated;
          this.endpoints.delete(entityId);
          const reason = e instanceof Error ? e.message : String(e);
          this.logCreateFailure(
            entityId,
            reason,
            `Failed to create server mode device ${entityId}:`,
            e,
          );
          this._failedEntities.push({ entityId, reason });
          continue;
        }
        // mounted for real, so nothing this entity parked is reserved any
        // more, not even an id it left behind under an older custom name
        for (const [id, owner] of this.parkedEndpointIds) {
          if (id === endpointId || owner === entityId) {
            this.parkedEndpointIds.delete(id);
          }
        }
        structureChanged = true;
        this.log.info(`Server mode: Added device ${entityId}`);
      }

      // Identity and advertised type follow the primary entity only. Also run
      // when the structure held but the identity itself moved: a device renamed
      // in Home Assistant changes no endpoint, and the root node kept the old
      // name, manufacturer and model until a restart (#467). Server mode has no
      // BridgedDeviceBasicInformation on the child, the identity lives on the
      // root node, so the bridge-mode snapshot refresh does not cover this.
      const primary = orderedIds.find((id) => this.endpoints.has(id));
      if (primary) {
        const primaryMapping = this.getEntityMapping(primary);
        const primaryEndpoint = this.endpoints.get(primary)?.endpoint;
        const identity = JSON.stringify({
          primary,
          device: this.registry.deviceOf(primary),
          nodeLabel: this.nodeLabel(primary, primaryMapping),
          mapping: primaryMapping,
          deviceType: primaryEndpoint?.type?.deviceType,
        });
        if (structureChanged || identity !== this.lastServerNodeIdentity) {
          // Only remember it once it landed. The server node reports a failed
          // update instead of throwing, so recording it regardless would skip
          // the retry on the next poll.
          const pushed = await this.updateServerNodeIdentity(
            primary,
            primaryMapping,
            primaryEndpoint,
          );
          if (pushed) {
            this.lastServerNodeIdentity = identity;
          }
        }
      }
      reconciled = true;
    } finally {
      // a success or an entity that left the pass starts its count over
      for (const id of this.createFailures.keys()) {
        if (!this._failedEntities.some((f) => f.entityId === id)) {
          this.createFailures.delete(id);
        }
      }
      // A stop that landed mid-refresh wins: no timer on a stopped bridge.
      if (lifecycle === this.lifecycle) {
        this.scheduleRemovalRecheck();
        if (reconciled) {
          this.entitiesReconciled = true;
          // the set is applied, reconciled() has to be able to arm
          this.refreshing = false;
          this.topology.reconciled();
        }
      }
      this.mappingSync.rebuildCandidates(
        [...this.endpoints].map(
          ([entityId, entry]) =>
            [entityId, entry.fingerprint] as [string, string],
        ),
      );
      if (reconciled) this.mappingSync.warnMissing();
      // re-subscribe on every path so mapped-entity subscriptions stay fresh
      if (this.observingRequested) {
        this.startObserving().catch((e) =>
          this.log.warn("Failed to subscribe to entity states:", e),
        );
      }
    }
  }

  async updateStates(
    states: HomeAssistantStates,
    changed: ReadonlySet<string> | null = null,
  ): Promise<void> {
    // Merge subscription states into registry so EntityStateProvider
    // reads fresh values for mapped entities (battery, humidity, etc.)
    this.registry.mergeExternalStates(states, changed);

    // While HA is not running a refresh only defers. The registry tick after it
    // is back refreshes and compares every entity.
    this.mappingSync.maybeRetry(
      states,
      changed,
      () => this.observingRequested && this.client.haRunning,
      () => this.refreshDevices().then(() => undefined),
    );

    for (const [entityId, entry] of this.endpoints) {
      try {
        await entry.endpoint.updateStates(states);
      } catch (e) {
        this.log.warn(
          `State update failed for server mode endpoint ${entityId}:`,
          e,
        );
      }
    }
  }

  // same chain as BasicInformationServer in bridge mode (#276)
  private nodeLabel(
    entityId: string,
    mapping: EntityMappingConfig | undefined,
  ): string {
    return resolveNodeLabel(
      mapping?.customName,
      this.registry.entity(entityId),
      this.registry.initialState(entityId)?.attributes?.friendly_name,
      entityId,
      this.dataProvider.featureFlags,
    );
  }

  private async updateServerNodeIdentity(
    entityId: string,
    mapping: EntityMappingConfig | undefined,
    endpoint: EntityEndpoint | undefined,
  ): Promise<boolean> {
    let ok = await this.serverNode.updateDeviceIdentity(
      entityId,
      this.registry.deviceOf(entityId),
      mapping,
      this.nodeLabel(entityId, mapping),
    );
    const deviceType = endpoint?.type?.deviceType;
    if (deviceType != null) {
      ok = (await this.serverNode.updateAdvertisedDeviceType(deviceType)) && ok;
    }
    return ok;
  }

  private logCreateFailure(
    entityId: string,
    reason: string,
    message: string,
    e: unknown,
  ): void {
    const last = this.createFailures.get(entityId);
    const count = last?.reason === reason ? last.count + 1 : 1;
    this.createFailures.set(entityId, { reason, count });
    // a failure that keeps coming back stops costing every registry change
    // its full retry budget
    if (count <= ENTITY_FAILURE_RETRIES) this._refreshIncomplete = true;
    if (count === 1) {
      this.log.error(message, e);
    } else {
      this.log.debug(message, e);
    }
  }

  // Vacuums use ServerModeVacuumDevice (no bridgedDeviceBasicInformation) so
  // they appear standalone, which Apple Siri and Alexa require.
  private createEndpoint(
    entityId: string,
    mapping: EntityMappingConfig | undefined,
    endpointId: string | undefined,
    anchorEntityId: string | undefined,
  ): Promise<EntityEndpoint | undefined> {
    const domain = entityId.split(".")[0] as HomeAssistantDomain;
    return domain === "vacuum"
      ? this.createServerModeVacuumEndpoint(entityId, mapping, endpointId)
      : LegacyEndpoint.create(
          this.registry,
          entityId,
          mapping,
          undefined,
          true,
          endpointId,
          anchorEntityId,
        );
  }

  /**
   * Creates a Server Mode Vacuum endpoint without BridgedDeviceBasicInformation.
   * This makes the vacuum appear as a standalone Matter device, which is required
   * for Apple Home Siri voice commands and Alexa discovery.
   */
  private async createServerModeVacuumEndpoint(
    entityId: string,
    mapping?: EntityMappingConfig,
    endpointId?: string,
  ): Promise<EntityEndpoint | undefined> {
    return ServerModeVacuumEndpoint.create(
      this.registry,
      entityId,
      mapping,
      endpointId,
    );
  }
}
