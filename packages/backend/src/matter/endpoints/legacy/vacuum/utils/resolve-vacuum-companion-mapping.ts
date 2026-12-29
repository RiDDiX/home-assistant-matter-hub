import type {
  EntityMappingConfig,
  HomeAssistantEntityState,
  VacuumDeviceAttributes,
} from "@home-assistant-matter-hub/common";
import type { Logger } from "@matter/general";
import type { BridgeRegistry } from "../../../../../services/bridges/bridge-registry.js";
import { hasRoomAttributes, toRoomsAttribute } from "./parse-vacuum-rooms.js";

/** Select entities, CLEAN_AREA rooms, then Valetudo or Roborock rooms into state. */
export async function resolveVacuumCompanionMapping(
  registry: BridgeRegistry,
  entityId: string,
  deviceId: string,
  state: HomeAssistantEntityState,
  mapping: EntityMappingConfig | undefined,
  logger: Logger,
  logRooms: (message: string) => void,
): Promise<{
  mapping: EntityMappingConfig | undefined;
  state: HomeAssistantEntityState;
}> {
  let effectiveMapping = mapping;
  const vacuumEntities = registry.findVacuumSelectEntities(deviceId);
  if (
    !effectiveMapping?.cleaningModeEntity &&
    vacuumEntities.cleaningModeEntity
  ) {
    effectiveMapping = {
      ...effectiveMapping,
      entityId: effectiveMapping?.entityId ?? entityId,
      cleaningModeEntity: vacuumEntities.cleaningModeEntity,
    };
    logger.info(
      `Auto-assigned cleaningMode ${vacuumEntities.cleaningModeEntity} to ${entityId}`,
    );
  }
  if (
    !effectiveMapping?.suctionLevelEntity &&
    vacuumEntities.suctionLevelEntity
  ) {
    effectiveMapping = {
      ...effectiveMapping,
      entityId: effectiveMapping?.entityId ?? entityId,
      suctionLevelEntity: vacuumEntities.suctionLevelEntity,
    };
    logger.info(
      `Auto-assigned suctionLevel ${vacuumEntities.suctionLevelEntity} to ${entityId}`,
    );
  }
  if (
    !effectiveMapping?.mopIntensityEntity &&
    vacuumEntities.mopIntensityEntity
  ) {
    effectiveMapping = {
      ...effectiveMapping,
      entityId: effectiveMapping?.entityId ?? entityId,
      mopIntensityEntity: vacuumEntities.mopIntensityEntity,
    };
    logger.info(
      `Auto-assigned mopIntensity ${vacuumEntities.mopIntensityEntity} to ${entityId}`,
    );
  }
  if (
    !effectiveMapping?.currentRoomEntity &&
    vacuumEntities.currentRoomEntity
  ) {
    effectiveMapping = {
      ...effectiveMapping,
      entityId: effectiveMapping?.entityId ?? entityId,
      currentRoomEntity: vacuumEntities.currentRoomEntity,
    };
    logger.info(
      `Auto-assigned currentRoom ${vacuumEntities.currentRoomEntity} to ${entityId}`,
    );
  }
  if (
    !effectiveMapping?.selectedMapEntity &&
    vacuumEntities.selectedMapEntity
  ) {
    effectiveMapping = {
      ...effectiveMapping,
      entityId: effectiveMapping?.entityId ?? entityId,
      selectedMapEntity: vacuumEntities.selectedMapEntity,
    };
    logger.info(
      `Auto-assigned selectedMap ${vacuumEntities.selectedMapEntity} to ${entityId}`,
    );
  }

  // HA 2026.3 CLEAN_AREA: when supported and area_mapping is configured, it
  // takes priority over all vendor-specific room detection. Custom service
  // areas are the user's own list and replace detected rooms, HA areas too.
  const supportedFeatures =
    (state.attributes as VacuumDeviceAttributes).supported_features ?? 0;
  const cleanAreaRooms = mapping?.customServiceAreas?.length
    ? []
    : await registry.resolveCleanAreaRooms(entityId, supportedFeatures);
  if (cleanAreaRooms.length > 0) {
    effectiveMapping = {
      ...effectiveMapping,
      entityId: effectiveMapping?.entityId ?? entityId,
      cleanAreaRooms,
    };
    logger.info(
      `Using ${cleanAreaRooms.length} HA areas via CLEAN_AREA for ${entityId}`,
    );
  }

  // Auto-detect rooms when no rooms in attributes and no CLEAN_AREA mapping
  if (
    cleanAreaRooms.length === 0 &&
    !hasRoomAttributes(state.attributes as VacuumDeviceAttributes)
  ) {
    // Valetudo map segments sensor (sensor.*_map_segments on same device),
    // then the Roborock integration service call
    let source = "Valetudo segments";
    let rooms = registry.findValetudoMapSegments(deviceId);
    if (rooms.length === 0) {
      source = "Roborock rooms";
      rooms = await registry.resolveRoborockRooms(entityId);
      if (rooms.length === 0) rooms = registry.knownRoborockRooms(entityId);
    }
    if (rooms.length > 0) {
      state = {
        ...state,
        attributes: {
          ...state.attributes,
          rooms: toRoomsAttribute(rooms),
        } as typeof state.attributes,
      };
      logRooms(`Auto-detected ${rooms.length} ${source} for ${entityId}`);
    }
  }

  return { mapping: effectiveMapping, state };
}
