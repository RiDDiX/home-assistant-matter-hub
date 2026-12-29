import type {
  ComposedSubEntity,
  EntityMappingConfig,
  HomeAssistantEntityInformation,
  HomeAssistantEntityState,
} from "@home-assistant-matter-hub/common";
import { Logger } from "@matter/general";
import { Endpoint, type EndpointType } from "@matter/main";
import { FixedLabelServer } from "@matter/main/behaviors";
import { BridgedNodeEndpoint } from "@matter/main/endpoints";
import type { BridgeRegistry } from "../../../services/bridges/bridge-registry.js";
import type { HomeAssistantStates } from "../../../services/home-assistant/home-assistant-registry.js";
import { trimToLength } from "../../../utils/trim-to-length.js";
import { BasicInformationServer } from "../../behaviors/basic-information-server.js";
import { HomeAssistantEntityBehavior } from "../../behaviors/home-assistant-entity-behavior.js";
import { IdentifyServer } from "../../behaviors/identify-server.js";
import {
  DefaultPowerSourceServer,
  withoutWiredPowerSource,
} from "../../behaviors/power-source-server.js";
import { duplicateNumberTags, setNumberTag } from "../duplicate-tags.js";
import {
  createEndpointId,
  getMappedEntityIds,
  mappedNonSubStateChanged,
} from "../entity-endpoint.js";
import {
  createLegacyEndpointType,
  resolveCleaningModeOptions,
} from "../legacy/create-legacy-endpoint-type.js";
import {
  type VacuumEffectiveConfig,
  withResolvedRooms,
} from "../legacy/vacuum/behaviors/vacuum-service-area-server.js";
import { ComposedEndpoint } from "./composed-endpoint.js";

const logger = Logger.get("UserComposedEndpoint");

/**
 * Strip BridgedDeviceBasicInformation from an endpoint type.
 * Sub-endpoints in a composed device must not carry their own BasicInfo;
 * only the parent BridgedNodeEndpoint provides it. With the device battery on
 * the parent, the wired default PowerSource goes too.
 */
function stripBasicInformation(
  type: EndpointType,
  parentBattery: boolean,
): EndpointType {
  if (parentBattery) {
    type = withoutWiredPowerSource(type);
  }
  const behaviors = { ...type.behaviors };
  delete (behaviors as Record<string, unknown>).bridgedDeviceBasicInformation;
  return { ...type, behaviors };
}

// createLegacyEndpointType returns the bare EndpointType union, which has no
// with()/set(), so the parent is cast back when it needs either.
type MutableEndpointType = EndpointType & {
  with(...behaviors: unknown[]): EndpointType;
  set(state: Record<string, unknown>): EndpointType;
};

function buildEntityPayload(
  registry: BridgeRegistry,
  entityId: string,
): HomeAssistantEntityInformation | undefined {
  const state = registry.initialStateIncludingUnfiltered(entityId);
  if (!state) return undefined;
  const entity = registry.entityIncludingUnfiltered(entityId);
  const deviceRegistry = registry.deviceOfIncludingUnfiltered(entityId);
  return {
    entity_id: entityId,
    state,
    registry: entity,
    deviceRegistry,
  };
}

export interface UserComposedConfig {
  registry: BridgeRegistry;
  primaryEntityId: string;
  // The state to build the primary from, with the rooms HAMH resolved for a
  // vacuum. Falls back to the registry.
  primaryState?: HomeAssistantEntityState;
  mapping?: EntityMappingConfig;
  composedEntities: ComposedSubEntity[];
  customName?: string;
  areaName?: string;
  // Resolved stable endpoint id (keyed on the primary entity). Falls back to the
  // entity_id derivation when unset (#404).
  endpointId?: string;
  // Identity anchor (the primary's seed entity_id) so the parent freezes
  // uniqueId/serialNumber across a rename of the primary (#404).
  identityAnchor?: string;
}

/**
 * A user-defined composed endpoint that groups arbitrary HA entities
 * into a single Matter device.
 *
 * Structure:
 *   BridgedNodeEndpoint (parent - basic info)
 *     ├── PrimaryDevice (sub-endpoint from primary entity)
 *     ├── SubDevice1 (sub-endpoint from composed entity 1)
 *     └── SubDevice2 (sub-endpoint from composed entity 2)
 *
 * With composedPrimaryOnParent the primary is the parent instead (#469):
 *   PrimaryDevice (parent - basic info, primary clusters)
 *     ├── SubDevice1 (sub-endpoint from composed entity 1)
 *     └── SubDevice2 (sub-endpoint from composed entity 2)
 */
export class UserComposedEndpoint extends ComposedEndpoint {
  private readonly lastSources = new Map<string, string>();

  static async create(
    config: UserComposedConfig,
  ): Promise<UserComposedEndpoint | undefined> {
    const { registry, primaryEntityId, composedEntities } = config;

    const primaryPayload = buildEntityPayload(registry, primaryEntityId);
    if (!primaryPayload) return undefined;
    if (config.primaryState) primaryPayload.state = config.primaryState;

    // Auto-mapped or explicit battery lives on the parent so controllers show
    // the device battery, not on a random sub-endpoint. Skipped when
    // disableBatteryMapping is set (#427), even if a batteryEntity is also
    // (contradictorily) configured.
    const hasParentBattery =
      !!config.mapping?.batteryEntity && !config.mapping?.disableBatteryMapping;

    const endpointId =
      config.endpointId ?? createEndpointId(primaryEntityId, config.customName);
    const parts: Endpoint[] = [];
    const subEndpointMap = new Map<string, Endpoint>();
    const composedStates = new Map<string, HomeAssistantEntityState>();

    // Primary entity type. The parent owns the device battery, so drop
    // batteryEntity from the mapping and the battery/battery_level attributes
    // from the payload. Domain factories pick a WithBattery variant from either
    // one, and a sub PowerSource would duplicate the parent. Shallow copies
    // only, the payload, state and attributes belong to the BridgeRegistry.
    let primaryMapping = config.mapping;
    let primarySubPayload = primaryPayload;
    if (config.mapping?.batteryEntity) {
      primaryMapping = { ...config.mapping, batteryEntity: undefined };
      const attributes = { ...primaryPayload.state.attributes };
      delete (attributes as Record<string, unknown>).battery;
      delete (attributes as Record<string, unknown>).battery_level;
      primarySubPayload = {
        ...primaryPayload,
        state: { ...primaryPayload.state, attributes },
      };
    }
    const vacuumOnOff = registry.isVacuumOnOffEnabled();
    const primaryType = createLegacyEndpointType(
      primarySubPayload,
      primaryMapping,
      config.areaName,
      {
        vacuumOnOff,
        cleaningModeOptions: resolveCleaningModeOptions(
          registry,
          primaryPayload,
          primaryMapping,
        ),
      },
    );
    if (!primaryType) {
      logger.warn(
        `Cannot create endpoint type for primary entity ${primaryEntityId}`,
      );
      return undefined;
    }

    // With composedPrimaryOnParent the primary IS the parent: its endpoint type
    // already carries BasicInformationServer, Identify and the room label, and
    // matter.js adds BridgedNode (0x0013) from the BridgedDeviceBasicInformation
    // behavior, so the parent goes on the wire as [<app device type>, 0x0013],
    // the same shape an uncomposed entity has. A bare BridgedNodeEndpoint parent
    // carries no application device type at all, which leaves Apple Home to pick
    // the accessory category from one of the children (#469). Off by default,
    // it changes the endpoint tree of an already commissioned device.
    const primaryOnParent = registry.isComposedPrimaryOnParentEnabled();
    let parentType = (
      primaryOnParent
        ? primaryType
        : BridgedNodeEndpoint.with(
            BasicInformationServer,
            IdentifyServer,
            HomeAssistantEntityBehavior,
          )
    ) as MutableEndpointType;

    // The merged parent already got the room label from createLegacyEndpointType.
    if (!primaryOnParent && config.areaName) {
      const truncatedName =
        trimToLength(config.areaName, 16, "") ?? config.areaName;
      parentType = parentType.with(
        FixedLabelServer.set({
          labelList: [{ label: "room", value: truncatedName }],
        }),
      ) as MutableEndpointType;
    }

    // A merged parent can already own a PowerSource, a vacuum always does, and
    // .with() would replace it by behavior id and lose the domain's own charge
    // state. The bare BridgedNodeEndpoint parent never has one. The wired
    // default of a type without a battery gives way to the device battery.
    if (hasParentBattery) {
      parentType = withoutWiredPowerSource(parentType) as MutableEndpointType;
      if (!("powerSource" in parentType.behaviors)) {
        parentType = parentType.with(
          DefaultPowerSourceServer,
        ) as MutableEndpointType;
      }
    }

    const vacuumEffective = primaryEntityId.startsWith("vacuum.")
      ? { mapping: config.mapping, state: primaryPayload.state }
      : undefined;
    if (!primaryOnParent) {
      // the run mode reads the rooms off the endpoint it sits on
      const primarySub = Object.assign(
        new Endpoint(stripBasicInformation(primaryType, hasParentBattery), {
          id: `${endpointId}_primary`,
        }),
        { vacuumEffective },
      );
      parts.push(primarySub);
      subEndpointMap.set(primaryEntityId, primarySub);
    }

    // Composed sub-entity endpoints
    for (let i = 0; i < composedEntities.length; i++) {
      const sub = composedEntities[i];
      if (!sub.entityId) continue;

      // A repeated entity would mount a second endpoint that no state update
      // ever reaches, subEndpointMap is keyed by entity id so only the last
      // wins. Later subs keep their _sub_<i> ids, so valid configs keep the
      // tree they were paired with.
      if (
        sub.entityId === primaryEntityId ||
        subEndpointMap.has(sub.entityId)
      ) {
        logger.warn(
          `Composed sub-entity ${sub.entityId} of ${primaryEntityId} is the ` +
            `primary itself or listed twice, skipping the duplicate`,
        );
        continue;
      }

      const subPayload = buildEntityPayload(registry, sub.entityId);
      if (!subPayload) {
        logger.warn(
          `Cannot find state for composed sub-entity ${sub.entityId}, ` +
            `it does not exist in Home Assistant (removed or renamed?)`,
        );
        continue;
      }
      composedStates.set(sub.entityId, subPayload.state);

      const subMapping: EntityMappingConfig = {
        entityId: sub.entityId,
        matterDeviceType: sub.matterDeviceType,
      };

      const subType = createLegacyEndpointType(
        subPayload,
        subMapping,
        config.areaName,
        {
          vacuumOnOff,
          cleaningModeOptions: resolveCleaningModeOptions(
            registry,
            subPayload,
            subMapping,
          ),
        },
      );
      if (!subType) {
        logger.warn(
          `Cannot create endpoint type for composed sub-entity ${sub.entityId}`,
        );
        continue;
      }

      const subEndpoint = new Endpoint(
        stripBasicInformation(subType, hasParentBattery),
        {
          id: `${endpointId}_sub_${i}`,
        },
      );
      parts.push(subEndpoint);
      subEndpointMap.set(sub.entityId, subEndpoint);
    }

    // Without the primary sub-endpoint one grouped entity is enough for a
    // composed device, with it the primary itself is the first part.
    const minParts = primaryOnParent ? 1 : 2;
    if (parts.length < minParts) {
      logger.warn(
        `User composed device ${primaryEntityId}: no sub-entity endpoint could ` +
          `be built, need at least one. Falling back to standalone.`,
      );
      return undefined;
    }

    // same type parts (a 3 gang switch) need a TagList, numbered in config order
    for (const [part, tag] of duplicateNumberTags(parts)) {
      setNumberTag(part, tag);
    }

    // Create parent endpoint with sub-endpoints as parts
    const parentTypeWithState = parentType.set({
      homeAssistantEntity: {
        entity: primaryPayload,
        customName: config.customName,
        mapping: config.mapping,
        identityAnchor: config.identityAnchor,
      },
    });

    const endpoint = new UserComposedEndpoint(
      parentTypeWithState,
      primaryEntityId,
      endpointId,
      parts,
      // subscribed even when they are out of the bridge filter
      [
        ...new Set([
          ...getMappedEntityIds(config.mapping),
          ...composedStates.keys(),
        ]),
      ],
      composedStates,
      getMappedEntityIds(
        config.mapping && { ...config.mapping, composedEntities: undefined },
      ),
      vacuumEffective,
    );

    endpoint.subEndpoints = subEndpointMap;

    const labels = [
      primaryEntityId,
      ...[...subEndpointMap.keys()].filter((id) => id !== primaryEntityId),
    ]
      .map((id) => id.split(".")[0])
      .join("+");

    logger.info(
      `Created user composed device ${primaryEntityId}: ${parts.length} sub-endpoint(s) [${labels}]`,
    );

    return endpoint;
  }

  private constructor(
    type: EndpointType,
    entityId: string,
    id: string,
    parts: Endpoint[],
    mappedEntityIds: string[],
    /** The states the grouped entities were built from. */
    readonly composedStates: ReadonlyMap<string, HomeAssistantEntityState>,
    /** Entities the clusters of the primary read besides its own. */
    private readonly primarySources: readonly string[],
    readonly vacuumEffective?: VacuumEffectiveConfig,
  ) {
    super(type, entityId, id, parts, mappedEntityIds);
  }

  protected override effectiveState(
    entityId: string,
    state: HomeAssistantEntityState,
  ) {
    return entityId === this.entityId
      ? withResolvedRooms(state, this.vacuumEffective)
      : state;
  }

  async updateStates(states: HomeAssistantStates): Promise<void> {
    // A change of one of these never touches the primary state, so the dedup
    // would swallow it and the clusters that read it would stay stale. Mirror
    // the standalone path: force the update so HomeAssistantEntityBehavior fires
    // entity$Changed on the parent and the primary. That holds for a source with
    // its own sub-endpoint too, a grouped door contact still drives DoorLock.
    const force = mappedNonSubStateChanged(
      this.primarySources,
      new Map(),
      states,
      this.lastSources,
    );
    this.scheduleUpdate(this, this.entityId, states, force);

    // Update sub-endpoints with their own entity states
    for (const [entityId, sub] of this.subEndpoints) {
      this.scheduleUpdate(
        sub,
        entityId,
        states,
        force && entityId === this.entityId,
      );
    }
  }
}
