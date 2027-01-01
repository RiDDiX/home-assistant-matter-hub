import type {
  EntityCheckVerdict,
  EntityMappingConfig,
  FailedEntity,
} from "@home-assistant-matter-hub/common";
import { ComposedEndpoint } from "../../matter/endpoints/composed/composed-endpoint.js";
import type { EntityEndpoint } from "../../matter/endpoints/entity-endpoint.js";
import { createLegacyEndpointType } from "../../matter/endpoints/legacy/create-legacy-endpoint-type.js";
import { type BridgeRegistry, NO_STATE_YET } from "./bridge-registry.js";

interface EntityCheckSource {
  registry: BridgeRegistry;
  mappingOf: (entityId: string) => EntityMappingConfig | undefined;
  endpoints: readonly EntityEndpoint[];
  failedEntities: readonly FailedEntity[];
  /** The entity whose endpoint carries this one. */
  claimedBy?: string;
  /** The last refresh waits for Home Assistant, so nothing new is mounted. */
  refreshDeferred: boolean;
  pluginDomainMappings?: Map<string, string>;
}

/** Why an entity has no device of its own, in the order a refresh decides. */
export function explainEntity(
  entityId: string,
  source: EntityCheckSource,
): EntityCheckVerdict {
  const { registry, mappingOf, endpoints, claimedBy, refreshDeferred } = source;
  const failure = source.failedEntities.find((f) => f.entityId === entityId);
  // an add that threw after attaching leaves its endpoint mounted
  if (!failure && endpoints.some((e) => e.entityId === entityId)) {
    return { reason: "exposed" };
  }

  // Before the filter: a claimed entity gets no device of its own even if a
  // rule matches it.
  const state = registry.initialStateIncludingUnfiltered(entityId);
  if (state && claimedBy && isShownBy(entityId, claimedBy, source)) {
    return { reason: "grouped", device: { entityId: claimedBy } };
  }
  // without a device: reserved for one that is not mounted or does not take it
  if (state && !refreshDeferred && isClaimed(registry, entityId)) {
    return { reason: "grouped" };
  }

  const leftOut = registry.explainLeftOut(entityId);
  if (leftOut) return leftOut;
  if (mappingOf(entityId)?.disabled) return { reason: "mapping_disabled" };
  if (state && !hasMatterType(entityId, source)) {
    return { reason: "unsupported" };
  }
  if (failure) return { reason: "failed", detail: failure.reason };
  if (!state) return { reason: "failed", detail: NO_STATE_YET };
  if (refreshDeferred) {
    return { reason: "failed", detail: "Home Assistant is not ready yet" };
  }
  return { reason: "unknown" };
}

// A flat endpoint claims the composed entities of its mapping as well, but only
// a composed device shows them.
function isShownBy(
  entityId: string,
  owner: string,
  { mappingOf, endpoints }: EntityCheckSource,
): boolean {
  return (
    !mappingOf(owner)?.composedEntities?.some((c) => c.entityId === entityId) ||
    endpoints.some((e) => e.entityId === owner && e instanceof ComposedEndpoint)
  );
}

// the two gates LegacyEndpoint.create skips an entity for
function isClaimed(registry: BridgeRegistry, entityId: string): boolean {
  return (
    (registry.isAutoComposedDevicesEnabled() &&
      registry.isComposedSubEntityUsed(entityId)) ||
    (registry.isAutoBatteryMappingEnabled() &&
      registry.isBatteryEntityUsed(entityId))
  );
}

function hasMatterType(
  entityId: string,
  { registry, mappingOf, pluginDomainMappings }: EntityCheckSource,
): boolean {
  try {
    return (
      createLegacyEndpointType(
        {
          entity_id: entityId,
          state: registry.initialStateIncludingUnfiltered(entityId),
          registry: registry.entityIncludingUnfiltered(entityId),
          deviceRegistry: registry.deviceOfIncludingUnfiltered(entityId),
        },
        mappingOf(entityId),
        undefined,
        { pluginDomainMappings },
      ) !== undefined
    );
  } catch {
    // it has one that cannot be built, the failure carries the reason
    return true;
  }
}
