import type {
  CleanAreaRoom,
  CustomServiceArea,
  EntityMappingConfig,
  HomeAssistantEntityState,
  VacuumDeviceAttributes,
  VacuumRoom,
} from "@home-assistant-matter-hub/common";
import { Logger } from "@matter/general";
import type { ServiceArea } from "@matter/main/clusters";
import {
  trimToLength,
  uniqueLabels,
} from "../../../../../utils/trim-to-length.js";
import {
  ServiceAreaServer,
  ServiceAreaServerWithMaps,
} from "../../../../behaviors/service-area-server.js";
import {
  hasRoomAttributes,
  parseVacuumRooms,
  toAreaId,
} from "../utils/parse-vacuum-rooms.js";

const logger = Logger.get("VacuumServiceAreaServer");

// Matter caps map names at 64 and area names at 128 UTF-8 bytes, else the
// endpoint fails.
function mapNameOf(name: string): string {
  return trimToLength(name, 64, "") ?? name;
}

// AreaInfo must differ per map, or overall without maps, so a repeated name
// gets a number within its scope.
function locationNames(names: string[], scopes?: string[]): string[] {
  return uniqueLabels(names, 128, scopes);
}

// Matter: map on every area or none, names at most 64 bytes (#506).
function customMapNames(customAreas: CustomServiceArea[]): string[] {
  return customAreas.map((a) =>
    typeof a.mapName === "string"
      ? (trimToLength(a.mapName.trim(), 64, "") ?? "")
      : "",
  );
}

// The floor number is part of AreaInfo too.
function customAreaNames(customAreas: CustomServiceArea[]): string[] {
  const mapNames = customMapNames(customAreas);
  const mapped = mapNames.every((name) => name.length > 0);
  return locationNames(
    customAreas.map((area) => area.name),
    customAreas.map((area, index) =>
      JSON.stringify([
        mapped ? mapNames[index] : "",
        toFloorNumber(area.floorNumber),
      ]),
    ),
  );
}

/**
 * Extract unique maps (floors) from rooms that have mapName set.
 * Returns an empty array when no rooms carry floor info.
 */
function extractMaps(rooms: { mapName?: string }[]): ServiceArea.Map[] {
  const seen = new Map<string, number>();
  for (const room of rooms) {
    const name = room.mapName ? mapNameOf(room.mapName) : undefined;
    if (name && !seen.has(name)) {
      seen.set(name, seen.size + 1);
    }
  }
  return Array.from(seen.entries()).map(([name, mapId]) => ({ mapId, name }));
}

/**
 * Convert VacuumRoom array to Matter ServiceArea.Area array.
 * When maps are provided, each area's mapId is set to link it to its floor.
 */
function roomsToAreas(
  rooms: VacuumRoom[],
  maps: ServiceArea.Map[] = [],
): ServiceArea.Area[] {
  const mapLookup = new Map<string, number>();
  for (const m of maps) {
    mapLookup.set(m.name, m.mapId);
  }

  const names = locationNames(
    rooms.map((room) => room.name),
    rooms.map((room) => (room.mapName ? mapNameOf(room.mapName) : "")),
  );
  return rooms.map((room, index) => ({
    areaId: toAreaId(room.id),
    mapId: room.mapName
      ? (mapLookup.get(mapNameOf(room.mapName)) ?? null)
      : null,
    areaInfo: {
      locationInfo: {
        locationName: names[index],
        floorNumber: null,
        areaType: null,
      },
      landmarkInfo: null,
    },
  }));
}

/**
 * Build a lookup map from segment number to room name using room_mapping.
 * room_mapping format: [[segmentId, cloudRoomId, roomName], ...]
 */
function buildRoomNameLookup(
  attributes?: VacuumDeviceAttributes,
): Map<number, string> {
  const lookup = new Map<number, string>();
  const mapping = attributes?.room_mapping;
  if (!Array.isArray(mapping)) return lookup;

  for (const entry of mapping) {
    if (
      Array.isArray(entry) &&
      entry.length >= 3 &&
      (typeof entry[0] === "number" || typeof entry[0] === "string") &&
      typeof entry[2] === "string"
    ) {
      const segId =
        typeof entry[0] === "number"
          ? entry[0]
          : Number.parseInt(String(entry[0]), 10);
      if (!Number.isNaN(segId)) {
        lookup.set(segId, entry[2]);
      }
    }
  }
  return lookup;
}

/**
 * Convert button entity IDs to VacuumRoom array.
 * First tries to resolve names from room_mapping (Roborock segment -> name mapping),
 * then falls back to parsing the entity ID.
 * Example: "button.roborock_s6_6b8e_segment_18" + room_mapping -> { id: "...", name: "Badrum" }
 */
function buttonEntitiesToRooms(
  entityIds: string[],
  attributes?: VacuumDeviceAttributes,
): VacuumRoom[] {
  const nameLookup = buildRoomNameLookup(attributes);

  return entityIds.map((entityId) => {
    // Try to extract segment number and look up in room_mapping
    const segmentMatch = entityId.match(/segment[_-]?(\d+)$/);
    if (segmentMatch && nameLookup.size > 0) {
      const segId = Number.parseInt(segmentMatch[1], 10);
      const name = nameLookup.get(segId);
      if (name) {
        return { id: entityId, name };
      }
    }

    // Fallback: extract name from entity ID
    const parts = entityId.split(".");
    const lastPart = parts[parts.length - 1] || entityId;
    // Remove common prefixes like "roborock_clean_", "vacuum_", etc.
    const cleanName = lastPart
      .replace(/^(roborock_|vacuum_|clean_|room_)+/i, "")
      .replace(/_/g, " ")
      .split(" ")
      .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
      .join(" ");

    return {
      id: entityId, // Use full entity ID as room ID for button press
      name: cleanName || lastPart,
    };
  });
}

/**
 * Create a VacuumServiceAreaServer with initial supportedAreas.
 * The areas MUST be provided at creation time for Matter.js initialization.
 * All state is set at creation time.
 *
 * Note: selectAreas only stores selected areas. Actual cleaning starts when
 * RvcRunMode.changeToMode(Cleaning) is called - the RvcRunModeServer reads
 * the selectedAreas from ServiceArea state and triggers the appropriate
 * vacuum service (dreame_vacuum.vacuum_clean_segment or vacuum.send_command).
 *
 * @param attributes - Vacuum device attributes
 * @param roomEntities - Optional array of button entity IDs for room-based cleaning (Roborock)
 * @param includeUnnamedRooms - If true, includes rooms with generic names like "Room 7". Default: false
 */
export function createVacuumServiceAreaServer(
  attributes: VacuumDeviceAttributes,
  roomEntities?: string[],
  includeUnnamedRooms = false,
) {
  let rooms: VacuumRoom[];

  // Prefer button entities if provided (Roborock integration)
  if (roomEntities && roomEntities.length > 0) {
    rooms = buttonEntitiesToRooms(roomEntities, attributes);
    logger.info(
      `Using ${rooms.length} button entities as rooms: ${rooms.map((r) => r.name).join(", ")}`,
    );
  } else {
    // Fallback to parsing rooms from vacuum attributes (Dreame, Xiaomi Miot, etc.)
    rooms = parseVacuumRooms(attributes, includeUnnamedRooms);
    if (rooms.length > 0) {
      logger.info(
        `Using ${rooms.length} rooms from attributes: ${rooms.map((r) => r.name).join(", ")}`,
      );
    }
  }

  const maps = extractMaps(rooms);
  const supportedAreas = roomsToAreas(rooms, maps);

  if (maps.length > 0) {
    return ServiceAreaServerWithMaps({
      supportedAreas,
      supportedMaps: maps,
      selectedAreas: [],
      currentArea: null,
    });
  }

  return ServiceAreaServer({
    supportedAreas,
    selectedAreas: [],
    currentArea: null,
  });
}

/**
 * Create a default ServiceAreaServer with a single "Home" area.
 * Used when no rooms are available from vacuum attributes or entity mapping.
 */
export function createDefaultServiceAreaServer() {
  return ServiceAreaServer({
    supportedAreas: [
      {
        areaId: 1,
        mapId: null,
        areaInfo: {
          locationInfo: {
            locationName: "Home",
            floorNumber: null,
            areaType: null,
          },
          landmarkInfo: null,
        },
      },
    ],
    selectedAreas: [],
    currentArea: null,
  });
}

// FloorNumber is a nullable int16, else the endpoint fails.
function toFloorNumber(floor: unknown): number | null {
  return typeof floor === "number" &&
    Number.isInteger(floor) &&
    Math.abs(floor) <= 32767
    ? floor
    : null;
}

/**
 * Create a ServiceAreaServer from user-defined custom service areas.
 * Each area maps to a custom HA service call (e.g., script.mow_zone_1).
 * Area IDs are assigned sequentially starting from 1.
 *
 * @param customAreas - Array of custom service area definitions from entity mapping config
 */
export function createCustomServiceAreaServer(
  customAreas: CustomServiceArea[],
) {
  const mapNames = customMapNames(customAreas);
  const mapped = mapNames.every((name) => name.length > 0);
  if (!mapped && mapNames.some((name) => name.length > 0)) {
    logger.warn(
      "Custom service areas: mapName ignored, set it on every area or on none",
    );
  }
  const maps = mapped
    ? extractMaps(mapNames.map((mapName) => ({ mapName })))
    : [];

  const names = customAreaNames(customAreas);
  const supportedAreas: ServiceArea.Area[] = customAreas.map((area, index) => ({
    areaId: index + 1,
    mapId: maps.find((m) => m.name === mapNames[index])?.mapId ?? null,
    areaInfo: {
      locationInfo: {
        locationName: names[index],
        floorNumber: toFloorNumber(area.floorNumber),
        areaType: null,
      },
      landmarkInfo: null,
    },
  }));

  logger.info(
    `Using ${customAreas.length} custom service areas: ${customAreas.map((a) => a.name).join(", ")}`,
  );

  if (maps.length > 0) {
    return ServiceAreaServerWithMaps({
      supportedAreas,
      supportedMaps: maps,
      selectedAreas: [],
      currentArea: null,
    });
  }

  return ServiceAreaServer({
    supportedAreas,
    selectedAreas: [],
    currentArea: null,
  });
}

/**
 * Create a ServiceAreaServer from HA areas resolved via CLEAN_AREA mapping.
 * Each area corresponds to an HA area that the user has mapped vacuum segments to.
 * When cleaning is triggered, the RvcRunModeServer calls vacuum.clean_area
 * with the corresponding HA area IDs.
 */
export function createCleanAreaServiceAreaServer(
  cleanAreaRooms: CleanAreaRoom[],
) {
  const names = locationNames(cleanAreaRooms.map((room) => room.name));
  const supportedAreas: ServiceArea.Area[] = cleanAreaRooms.map(
    (room, index) => ({
      areaId: room.areaId,
      mapId: null,
      areaInfo: {
        locationInfo: {
          locationName: names[index],
          floorNumber: null,
          areaType: null,
        },
        landmarkInfo: null,
      },
    }),
  );

  logger.info(
    `Using ${cleanAreaRooms.length} HA areas via CLEAN_AREA: ${cleanAreaRooms.map((r) => r.name).join(", ")}`,
  );

  return ServiceAreaServer({
    supportedAreas,
    selectedAreas: [],
    currentArea: null,
  });
}

/** A single service area exposed to Matter: its numeric id and display name. */
export interface VacuumArea {
  areaId: number;
  name: string;
}

/**
 * The mapping and state a vacuum endpoint actually built its clusters from,
 * after auto-resolution (CLEAN_AREA, Valetudo/Roborock room injection). The
 * room switches (#355) must consume exactly this, never the raw storage, or
 * they drift into a different area id space than the ServiceArea cluster.
 */
export interface VacuumEffectiveConfig {
  mapping?: EntityMappingConfig;
  state: HomeAssistantEntityState;
}

/**
 * Rooms HAMH resolved itself (Valetudo segments, roborock.get_maps) exist only
 * in the build snapshot. Put them back on every HA update, else the run modes
 * are rebuilt without them and controllers see only Idle and Cleaning (#497).
 */
export function withResolvedRooms(
  state: HomeAssistantEntityState,
  effective?: VacuumEffectiveConfig,
): HomeAssistantEntityState {
  const rooms = (effective?.state.attributes as VacuumDeviceAttributes)?.rooms;
  const live = state.attributes as VacuumDeviceAttributes | undefined;
  if (!rooms || !live || hasRoomAttributes(live)) {
    return state;
  }
  return {
    ...state,
    attributes: { ...state.attributes, rooms } as typeof state.attributes,
  };
}

/**
 * Single source of truth for the service areas a vacuum exposes. Reproduces the
 * exact branch order and area ids/names used to build the ServiceArea cluster in
 * vacuum/index.ts, so the room switches (#355) cannot drift from the cluster.
 *
 * Returns [] for the default single "Home" area (no per-area switches there) and
 * whenever no rooms are configured.
 */
export function getVacuumServiceAreas(
  attributes: VacuumDeviceAttributes,
  mapping?: EntityMappingConfig,
): VacuumArea[] {
  const cleanAreaRooms = mapping?.cleanAreaRooms;
  if (cleanAreaRooms && cleanAreaRooms.length > 0) {
    const names = locationNames(cleanAreaRooms.map((room) => room.name));
    return cleanAreaRooms.map((room, index) => ({
      areaId: room.areaId,
      name: names[index],
    }));
  }

  const customAreas = mapping?.customServiceAreas;
  if (customAreas && customAreas.length > 0) {
    return customAreaNames(customAreas).map((name, index) => ({
      areaId: index + 1,
      name,
    }));
  }

  const roomEntities = mapping?.roomEntities;
  const rooms =
    roomEntities && roomEntities.length > 0
      ? buttonEntitiesToRooms(roomEntities, attributes)
      : parseVacuumRooms(attributes);
  if (rooms.length > 0) {
    return roomsToAreas(rooms).map((area) => ({
      areaId: area.areaId,
      name: area.areaInfo.locationInfo?.locationName ?? "",
    }));
  }

  return [];
}
