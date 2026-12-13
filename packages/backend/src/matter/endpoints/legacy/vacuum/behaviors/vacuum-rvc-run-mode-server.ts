import {
  type CleanAreaRoom,
  type CustomServiceArea,
  type EntityMappingConfig,
  type HomeAssistantEntityState,
  type VacuumDeviceAttributes,
  VacuumState,
} from "@home-assistant-matter-hub/common";
import { Logger } from "@matter/general";
import type { Agent } from "@matter/main";
import { ServiceAreaBehavior } from "@matter/main/behaviors";
import { RvcRunMode } from "@matter/main/clusters";
import { EntityStateProvider } from "../../../../../services/bridges/entity-state-provider.js";
import type { HomeAssistantAction } from "../../../../../services/home-assistant/home-assistant-actions.js";
import { isSentinelState } from "../../../../../utils/sentinel-state.js";
import { trimToLength } from "../../../../../utils/trim-to-length.js";
import { HomeAssistantEntityBehavior } from "../../../../behaviors/home-assistant-entity-behavior.js";
import {
  type CleaningSession,
  getSession,
  newCleaningSession,
  ROOM_MODE_BASE,
  RvcRunModeServer,
  RvcSupportedRunMode,
} from "../../../../behaviors/rvc-run-mode-server.js";
import {
  getRoomModes,
  isDreameVacuum,
  isEcovacsVacuum,
  isRoborockVacuum,
  isXiaomiMiotVacuum,
  parseVacuumRooms,
  toAreaId,
} from "../utils/parse-vacuum-rooms.js";
import { getVacuumJobRunMode } from "./vacuum-job-lifecycle.js";
import { getVacuumStartError } from "./vacuum-readiness.js";
import { vacuumPause } from "./vacuum-rvc-operational-state-server.js";
import {
  getVacuumServiceAreas,
  type VacuumEffectiveConfig,
} from "./vacuum-service-area-server.js";

const logger = Logger.get("VacuumRvcRunModeServer");

// A renamed Valetudo entity keeps working through the mapped identifier
export function isValetudoVacuum(
  entityId: string,
  mapping: EntityMappingConfig | undefined,
): boolean {
  return (
    !!mapping?.valetudoIdentifier?.trim() ||
    entityId.startsWith("vacuum.valetudo_")
  );
}

/**
 * Build an mqtt.publish action for Valetudo segment cleaning.
 * Valetudo uses MQTT (not vacuum.send_command) for segment-based cleaning.
 *
 * If valetudoIdentifier is set in the entity mapping, it is used directly.
 * Otherwise the identifier is extracted from the HA entity ID (lowercase).
 * HA normalizes entity IDs to lowercase, but the Valetudo MQTT topic uses
 * the original identifier case, set valetudoIdentifier in the mapping if
 * they don't match.
 */
function buildValetudoSegmentAction(
  vacuumEntityId: string,
  segmentIds: (string | number)[],
  valetudoIdentifier?: string,
) {
  const identifier =
    valetudoIdentifier?.trim() ||
    vacuumEntityId.replace(/^vacuum\.valetudo_/, "");
  const topic = `valetudo/${identifier}/MapSegmentationCapability/clean/set`;
  logger.info(
    `Valetudo: mqtt.publish to ${topic}, segments: ${segmentIds.join(", ")}`,
  );
  return {
    action: "mqtt.publish",
    target: false as const,
    data: {
      topic,
      payload: JSON.stringify({
        action: "start_segment_action",
        segment_ids: segmentIds.map(String),
        iterations: 1,
        customOrder: true,
      }),
    },
  };
}

type RoomModeSource = { name: string; mapName?: string };

// The named room behind a room mode, resolved like buildSupportedModes builds it
function findRoomForMode(attributes: VacuumDeviceAttributes, mode: number) {
  const modes = getRoomModes(parseVacuumRooms(attributes, true));
  return parseVacuumRooms(attributes).find(
    (r) => modes.get(toAreaId(r.id)) === mode,
  );
}

// Mode labels must be unique and at most 64 bytes, or the endpoint fails.
// Repeated names get their map appended (#506). Unique short names stay.
export function customAreaModeLabels(
  sorted: RoomModeSource[],
  reserved = ["Idle", "Cleaning"],
): string[] {
  const names = new Set(sorted.map((a) => a.name));
  const used = new Set(reserved);
  return sorted.map((area, i) => {
    // a made up label must not take another area's real name
    const free = (label: string) =>
      Buffer.byteLength(label) <= 64 &&
      !used.has(label) &&
      (label === area.name || !names.has(label));
    const mapName = typeof area.mapName === "string" ? area.mapName.trim() : "";
    let label = area.name;
    if (!free(label) && mapName) label = `${area.name} (${mapName})`;
    for (let n = i + 1; !free(label); n++) {
      label = `${trimToLength(area.name, 58, "") ?? area.name} ${n}`;
    }
    used.add(label);
    return label;
  });
}

// Areas or rooms as room modes, in label order. The mode list and cleanRoom
// both index into this, and Apple Home picks modes by alphabetical position.
export function customAreaModes<T extends RoomModeSource>(
  customAreas: T[],
): { area: T; label: string }[] {
  const byName = [...customAreas].sort((a, b) => a.name.localeCompare(b.name));
  const labels = customAreaModeLabels(byName);
  return byName
    .map((area, i) => ({ area, label: labels[i] }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

/**
 * Build supported modes from vacuum attributes.
 * This includes base modes (Idle, Cleaning) plus room-specific modes if available.
 *
 * @param attributes - Vacuum device attributes
 * @param includeUnnamedRooms - If true, includes rooms with generic names like "Room 7". Default: false
 */
export function buildSupportedModes(
  attributes: VacuumDeviceAttributes,
  includeUnnamedRooms = false,
  customAreas?: CustomServiceArea[],
  disableRoomModes = false,
): RvcRunMode.ModeOption[] {
  const modes: RvcRunMode.ModeOption[] = [
    {
      label: "Idle",
      mode: RvcSupportedRunMode.Idle,
      modeTags: [{ value: RvcRunMode.ModeTag.Idle }],
    },
    {
      label: "Cleaning",
      mode: RvcSupportedRunMode.Cleaning,
      modeTags: [{ value: RvcRunMode.ModeTag.Cleaning }],
    },
  ];
  // Apple Home sends selectAreas([]) for all rooms and then starts with a
  // room mode, which cleans that one room (#367, #511). Without room modes it
  // has to use the ServiceArea selection.
  if (disableRoomModes) return modes;

  // Room modes in RvcRunMode are a fallback for controllers that don't use
  // ServiceArea.selectAreas. Apple Home does call selectAreas (see #317
  // logs), so both paths are registered and resolved independently.
  //
  // IMPORTANT: Sort rooms/areas alphabetically by name. Apple Home displays
  // modes sorted alphabetically but uses positional indexing into the
  // original mode array when calling changeToMode, so registration order
  // must match.

  if (customAreas && customAreas.length > 0) {
    // Custom service areas replace parsed rooms for mode generation.
    // Modes use ROOM_MODE_BASE + (1-based alphabetical index); cleanRoom
    // resolves them back the same way. ServiceArea areaIds instead follow
    // config order (createCustomServiceAreaServer), the two numbering
    // schemes are independent and resolved per path.
    const sorted = customAreaModes(customAreas);
    for (let i = 0; i < sorted.length; i++) {
      const modeValue = ROOM_MODE_BASE + i + 1;
      if (modeValue > 255) {
        logger.warn(`Custom area "${sorted[i].label}" gets no run mode`);
        continue;
      }
      modes.push({
        label: sorted[i].label,
        mode: modeValue,
        modeTags: [{ value: RvcRunMode.ModeTag.Cleaning }],
      });
    }
  } else {
    // Regular room modes from vacuum attributes (Dreame, Roborock, etc.)
    const rooms = parseVacuumRooms(attributes, includeUnnamedRooms);
    const roomModes = getRoomModes(parseVacuumRooms(attributes, true));
    for (const { area: room, label } of customAreaModes(rooms)) {
      const modeValue = roomModes.get(toAreaId(room.id));
      if (modeValue === undefined) continue;
      modes.push({
        label,
        mode: modeValue,
        modeTags: [{ value: RvcRunMode.ModeTag.Cleaning }],
      });
    }
  }

  return modes;
}

/**
 * Build the primary action for custom service areas and queue the rest
 * for sequential dispatch. Custom areas use 1-based IDs matching
 * createCustomServiceAreaServer.
 *
 * When any matched area has batchDispatch === true, a single combined call
 * is fired instead of sequential per-area calls (opt-in, for integrations
 * like Xiaomi Home that accept all room IDs in one call).
 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Combine the per-area values stored under one data key into a single batch
 * value, without ever dropping a room id:
 * - all equal: keep one
 * - all arrays: concatenate
 * - all plain objects: merge key by key (recurses, so nested room lists like
 *   data.params.segments are concatenated instead of collapsed to the first)
 * - all primitives: comma-join
 * - mixed array/scalar: flatten into one array (room ids survive)
 *
 * The previous else-branch returned values[0], which silently kept only the
 * first selected room when the room-bearing key was a nested object or a
 * mixed array/scalar (#367).
 */
function mergeBatchValues(values: unknown[]): unknown {
  if (values.length === 1) {
    return values[0];
  }
  if (
    values.every((value) => JSON.stringify(value) === JSON.stringify(values[0]))
  ) {
    return values[0];
  }
  if (values.every(Array.isArray)) {
    return values.flat();
  }
  if (values.every(isPlainObject)) {
    const keys = new Set(values.flatMap((value) => Object.keys(value)));
    const merged: Record<string, unknown> = {};
    for (const key of keys) {
      const nested = values
        .map((value) => value[key])
        .filter((value) => value !== undefined);
      if (nested.length > 0) {
        merged[key] = mergeBatchValues(nested);
      }
    }
    return merged;
  }
  if (
    values.every(
      (value) =>
        typeof value === "string" ||
        typeof value === "number" ||
        typeof value === "boolean",
    )
  ) {
    return values.join(",");
  }
  // Mixed array/scalar (or otherwise incompatible): flatten into one array so
  // every room id is preserved instead of dropping all but the first.
  return values.flatMap((value) => (Array.isArray(value) ? value : [value]));
}

function mergeBatchData(areas: CustomServiceArea[]) {
  const dataEntries = areas.map((area) => area.data ?? {});
  const keys = new Set(dataEntries.flatMap((data) => Object.keys(data)));
  const data: Record<string, unknown> = {};

  for (const key of keys) {
    const values = dataEntries
      .map((entry) => entry[key])
      .filter((value) => value !== undefined);

    if (values.length === 0) continue;
    data[key] = mergeBatchValues(values);
  }

  return data;
}

export function handleCustomServiceAreas(
  selectedAreas: number[],
  customAreas: CustomServiceArea[],
  session: CleaningSession,
) {
  const matched = selectedAreas
    .map((areaId) => ({ areaId, area: customAreas[areaId - 1] }))
    .filter((m): m is { areaId: number; area: CustomServiceArea } => !!m.area);

  if (matched.length === 0) {
    logger.warn(
      `Custom service areas: no match for selected IDs ${selectedAreas.join(", ")}, not cleaning`,
    );
    return undefined;
  }

  // Batch dispatch: one call for all selected areas, injecting combined data.
  const batchArea = matched.find(({ area }) => area.batchDispatch === true);
  if (batchArea) {
    logger.info(
      `Custom service areas (batch): single call for ${matched.length} room(s): ${matched.map(({ area }) => area.name).join(", ")}`,
    );
    session.pendingDispatches = [];
    const template = batchArea.area;
    const areas = matched.map(({ area }) => area);
    const areaIds = matched.map(({ areaId }) => areaId);
    const areaNames = matched.map(({ area }) => area.name);
    return {
      action: template.service,
      target: template.target,
      data: {
        ...mergeBatchData(areas),
        selected_area_ids: areaIds,
        selected_area_ids_csv: areaIds.join(","),
        selected_area_names: areaNames,
        selected_area_names_csv: areaNames.join(","),
        selected_area_data: areas.map((area) => area.data ?? {}),
      },
    };
  }

  logger.info(
    `Custom service areas: ${matched.length} room(s) queued: ${matched.map(({ area }) => `${area.service} (${area.name})`).join(", ")}`,
  );

  // Queue rest; the first action is fired by the caller.
  session.pendingDispatches = matched.slice(1).map(({ areaId, area }) => ({
    areaId,
    action: { action: area.service, target: area.target, data: area.data },
  }));

  const first = matched[0].area;
  return {
    action: first.service,
    target: first.target,
    data: first.data,
  };
}

/**
 * Resolve Matter ServiceArea area IDs to HA area_id strings using CLEAN_AREA mapping.
 */
function resolveCleanAreaIds(
  selectedAreas: number[],
  cleanAreaRooms: CleanAreaRoom[],
): string[] {
  const haAreaIds: string[] = [];
  for (const areaId of selectedAreas) {
    const room = cleanAreaRooms.find((r) => r.areaId === areaId);
    if (room) {
      haAreaIds.push(room.haAreaId);
    }
  }
  return haAreaIds;
}

// All cleaning-related states map to Cleaning mode. "paused" is included
// because in HA it means paused mid-clean; the Matter spec requires Cleaning
// mode when OpState is Paused. Shared with VacuumOnOffServer.isOn (#428).
const cleaningStates: string[] = [
  VacuumState.cleaning,
  VacuumState.segment_cleaning,
  VacuumState.zone_cleaning,
  VacuumState.spot_cleaning,
  VacuumState.mop_cleaning,
  VacuumState.paused,
];

export function vacuumIsCleaning(state: string | undefined): boolean {
  return state != null && cleaningStates.includes(state);
}

/** A place to fire side-effect actions (the Dreame floor pre-select) without
 *  reaching into a matter.js agent, so dispatchRoomClean stays pure. */
export interface RoomCleanSeam {
  callAction(action: HomeAssistantAction): void;
  getState(entityId: string): HomeAssistantEntityState | undefined;
}

export function getEntityState(
  agent: Agent,
  entityId: string,
): HomeAssistantEntityState | undefined {
  return agent.env.get(EntityStateProvider).getState(entityId);
}

export interface RoomCleanResult {
  /** undefined: the rooms cannot be cleaned, send nothing */
  action: HomeAssistantAction | undefined;
  pending: { areaId: number; action: HomeAssistantAction }[];
}

/**
 * Multi-floor Dreame: switch to the room's map before the segment clean.
 * False when the map select cannot switch to it and the vacuum has several
 * maps, the segment id would then clean a room on whichever map is active.
 */
function selectDreameMap(
  attributes: VacuumDeviceAttributes,
  mapping: EntityMappingConfig | undefined,
  entityId: string,
  mapName: string | undefined,
  seam: RoomCleanSeam,
): boolean {
  if (!mapName) return true;
  const selectedMapEntity =
    mapping?.selectedMapEntity ??
    `select.${entityId.replace("vacuum.", "")}_selected_map`;
  const select = seam.getState(selectedMapEntity);
  if (select && !isSentinelState(select.state)) {
    if (select.state === mapName) return true;
    const options = (select.attributes as { options?: unknown } | undefined)
      ?.options;
    if (!Array.isArray(options) || options.includes(mapName)) {
      logger.info(
        `Dreame multi-floor: switching to map "${mapName}" via ${selectedMapEntity}`,
      );
      seam.callAction({
        action: "select.select_option",
        target: selectedMapEntity,
        data: { option: mapName },
      });
      return true;
    }
  }
  const maps = new Set(
    parseVacuumRooms(attributes, true).map((r) => r.mapName),
  );
  if (maps.size > 1) {
    logger.warn(
      `Dreame multi-floor: ${selectedMapEntity} cannot switch to map "${mapName}", not cleaning`,
    );
    return false;
  }
  return true;
}

/**
 * Resolve a set of selected Matter ServiceArea ids to the Home Assistant action
 * that starts cleaning them, per integration. Pure: it reads the vacuum
 * attributes + mapping only, returns the first action plus any per-area actions
 * to fire one at a time (Roborock/custom sequential), and performs the Dreame
 * multi-floor pre-select through the seam. Shared by the RvcRunMode start path
 * and the per-area room switches (#355) so both dispatch identically.
 *
 * Assumes selectedAreas is non-empty. No action when the selected areas match
 * no room, the integration cannot clean only those rooms, or a multi-floor
 * Dreame cannot switch maps. vacuum.start only stands for the whole home: a
 * vacuum without rooms, or every room selected on an unknown integration.
 */
export function dispatchRoomClean(
  attributes: VacuumDeviceAttributes,
  mapping: EntityMappingConfig | undefined,
  entityId: string,
  selectedAreas: number[],
  seam: RoomCleanSeam,
): RoomCleanResult {
  // Custom service areas first (lawn mowers, generic zone robots).
  const customAreas = mapping?.customServiceAreas;
  if (customAreas && customAreas.length > 0) {
    const ephemeral = newCleaningSession();
    const action = handleCustomServiceAreas(
      selectedAreas,
      customAreas,
      ephemeral,
    );
    return { action, pending: ephemeral.pendingDispatches };
  }

  // HA 2026.3 CLEAN_AREA: resolve selected ServiceArea ids to HA area ids.
  const cleanAreaRooms = mapping?.cleanAreaRooms;
  if (cleanAreaRooms && cleanAreaRooms.length > 0) {
    const haAreaIds = resolveCleanAreaIds(selectedAreas, cleanAreaRooms);
    if (haAreaIds.length > 0) {
      logger.info(`CLEAN_AREA: cleaning HA areas: ${haAreaIds.join(", ")}`);
      return {
        action: {
          action: "vacuum.clean_area",
          data: { cleaning_area_id: haAreaIds },
        },
        pending: [],
      };
    }
    // HA areas replace the vacuum's rooms, a stale id is none of them
    logger.warn(
      `CLEAN_AREA: no HA area for the selected areas ${selectedAreas.join(", ")}, not cleaning`,
    );
    return { action: undefined, pending: [] };
  }

  // Roborock button entities: each press triggers app_segment_clean for one
  // segment, so they need the same one-at-a-time dispatch.
  const roomEntities = mapping?.roomEntities;
  if (roomEntities && roomEntities.length > 0) {
    const matched: { areaId: number; entityId: string }[] = [];
    for (const areaId of selectedAreas) {
      const buttonId = roomEntities.find((id) => toAreaId(id) === areaId);
      if (buttonId) {
        matched.push({ areaId, entityId: buttonId });
      }
    }

    if (matched.length > 0) {
      logger.info(
        `Roborock: ${matched.length} room button(s) queued: ${matched.map((m) => m.entityId).join(", ")}`,
      );
      return {
        action: { action: "button.press", target: matched[0].entityId },
        pending: matched.slice(1).map(({ areaId, entityId: buttonId }) => ({
          areaId,
          action: { action: "button.press", target: buttonId },
        })),
      };
    }
    // The buttons replace the vacuum's rooms, a stale id is none of them
    logger.warn(
      `Roborock: no room button for the selected areas ${selectedAreas.join(", ")}, not cleaning`,
    );
    return { action: undefined, pending: [] };
  }

  // Valetudo vacuums: rooms come from sensor.*_map_segments, the segment
  // ids are the room ids.
  if (isValetudoVacuum(entityId, mapping)) {
    const rooms = parseVacuumRooms(attributes, true);
    // Without known segments pass the ids through, a missing sensor must
    // not turn a room clean into a whole-home run
    const segmentIds =
      rooms.length === 0
        ? selectedAreas
        : selectedAreas.flatMap((areaId) => {
            const room = rooms.find((r) => toAreaId(r.id) === areaId);
            return room ? [room.id] : [];
          });
    if (segmentIds.length > 0) {
      return {
        action: buildValetudoSegmentAction(
          entityId,
          segmentIds,
          mapping?.valetudoIdentifier,
        ),
        pending: [],
      };
    }
    logger.warn(
      `Valetudo: no segment for the selected areas ${selectedAreas.join(", ")}, not cleaning`,
    );
    return { action: undefined, pending: [] };
  }

  // Fallback: find rooms from vacuum attributes (Dreame, Xiaomi Miot).
  const rooms = parseVacuumRooms(attributes);

  // Convert area IDs back to room IDs. Use originalId if available (Dreame
  // multi-floor: id is deduplicated, originalId is per-floor).
  const roomIds: (string | number)[] = [];
  let targetMapName: string | undefined;
  for (const areaId of selectedAreas) {
    const room = rooms.find((r) => toAreaId(r.id) === areaId);
    if (room) {
      roomIds.push(room.originalId ?? room.id);
      if (room.mapName && !targetMapName) {
        targetMapName = room.mapName;
      }
    }
  }

  if (roomIds.length > 0) {
    logger.info(`Starting cleaning with selected areas: ${roomIds.join(", ")}`);

    // Dreame vacuums use their own service.
    if (isDreameVacuum(attributes)) {
      if (
        !selectDreameMap(attributes, mapping, entityId, targetMapName, seam)
      ) {
        return { action: undefined, pending: [] };
      }
      return {
        action: {
          action: "dreame_vacuum.vacuum_clean_segment",
          data: { segments: roomIds.length === 1 ? roomIds[0] : roomIds },
        },
        pending: [],
      };
    }

    // Roborock/Xiaomi Miot vacuums use vacuum.send_command with app_segment_clean.
    if (isRoborockVacuum(attributes) || isXiaomiMiotVacuum(attributes)) {
      return {
        action: {
          action: "vacuum.send_command",
          data: { command: "app_segment_clean", params: roomIds },
        },
        pending: [],
      };
    }

    // Ecovacs/Deebot vacuums use vacuum.send_command with spot_area. Params
    // must be a dict (not a list) with comma-separated room IDs as a string.
    if (isEcovacsVacuum(attributes)) {
      const roomIdStr = roomIds.join(",");
      logger.info(`Ecovacs vacuum: Using spot_area for rooms: ${roomIdStr}`);
      return {
        action: {
          action: "vacuum.send_command",
          data: {
            command: "spot_area",
            params: { mapID: 0, cleanings: 1, rooms: roomIdStr },
          },
        },
        pending: [],
      };
    }

    // Unknown vacuum type. app_segment_clean is Roborock-specific and will
    // fail on other integrations (e.g. Ecovacs/Deebot rejects list params).
    // Every room selected is the whole home, which vacuum.start does clean.
    // Unnamed rooms count too, controllers never see them to select them.
    const allRooms = parseVacuumRooms(attributes, true);
    if (allRooms.every((r) => selectedAreas.includes(toAreaId(r.id)))) {
      logger.info(
        "Room cleaning not supported for this vacuum type, every room selected: vacuum.start",
      );
      return { action: { action: "vacuum.start" }, pending: [] };
    }
    logger.warn(
      `Room cleaning via send_command not supported for this vacuum type. Rooms: ${roomIds.join(", ")} not cleaned`,
    );
    return { action: undefined, pending: [] };
  }

  // No rooms: the only area is the default Home
  if (rooms.length === 0) {
    return { action: { action: "vacuum.start" }, pending: [] };
  }
  logger.warn(
    `No room for the selected areas ${selectedAreas.join(", ")}, not cleaning`,
  );
  return { action: undefined, pending: [] };
}

const vacuumRvcRunModeConfig = {
  getStartError: getVacuumStartError,
  getCurrentMode: (entity: { state: string }, agent: Agent) => {
    const jobMode = getVacuumJobRunMode(entity, agent);
    if (jobMode !== undefined) return jobMode;
    const isCleaning = vacuumIsCleaning(entity.state);
    logger.debug(
      `Vacuum state: "${entity.state}", isCleaning: ${isCleaning}, currentMode: ${isCleaning ? "Cleaning" : "Idle"}`,
    );
    return isCleaning ? RvcSupportedRunMode.Cleaning : RvcSupportedRunMode.Idle;
  },

  getSupportedModes: (entity: { attributes: unknown }, agent: Agent) => {
    const attributes = entity.attributes as VacuumDeviceAttributes;
    const mapping = agent.get(HomeAssistantEntityBehavior).state.mapping;
    // CLEAN_AREA rooms live in the mapping, not the attributes (#497)
    if (mapping?.cleanAreaRooms?.length) {
      return buildCleanAreaModes(
        mapping.cleanAreaRooms,
        mapping.disableCustomAreaRoomModes,
      );
    }
    const customAreas = mapping?.customServiceAreas;
    return buildSupportedModes(
      attributes,
      false,
      customAreas && customAreas.length > 0 ? customAreas : undefined,
      mapping?.disableCustomAreaRoomModes,
    );
  },

  // Labels can carry a suffix the area name lacks, so resolve by position
  // like cleanRoom does
  getAreaIdForMode: (mode: number, agent: Agent) => {
    const mapping = agent.get(HomeAssistantEntityBehavior).state.mapping;
    const index = mode - ROOM_MODE_BASE - 1;
    if (mapping?.cleanAreaRooms?.length) {
      return customAreaModes(mapping.cleanAreaRooms)[index]?.area.areaId;
    }
    const customAreas = mapping?.customServiceAreas;
    if (customAreas?.length) {
      const entry = customAreaModes(customAreas)[index];
      return entry ? customAreas.indexOf(entry.area) + 1 : undefined;
    }
    if (mapping?.roomEntities?.length) return undefined;
    const attributes = agent.get(HomeAssistantEntityBehavior).entity.state
      .attributes as VacuumDeviceAttributes;
    const room = findRoomForMode(attributes, mode);
    return room ? toAreaId(room.id) : undefined;
  },

  getAreaNames: (entity: { attributes: unknown }, agent: Agent) =>
    getVacuumServiceAreas(
      entity.attributes as VacuumDeviceAttributes,
      agent.get(HomeAssistantEntityBehavior).state.mapping,
    ),

  // biome-ignore lint/suspicious/noConfusingVoidType: Required by ValueSetter<void> interface
  start: (_: void, agent: Agent) => {
    // Check if there are selected areas from ServiceArea
    let selectedAreas: number[] = [];
    try {
      // IMPORTANT: Snapshot-copy the array. Matter.js managed state
      // returns proxied arrays; clearing the state later would
      // invalidate a live reference (Datasource subref refresh).
      selectedAreas = [...agent.get(ServiceAreaBehavior).state.selectedAreas];
    } catch {
      // ServiceArea not available, fall through to regular start
    }

    if (selectedAreas.length > 0) {
      const homeAssistant = agent.get(HomeAssistantEntityBehavior);
      // The ServiceArea cluster was built from the endpoint's effective
      // snapshot, dispatch from it to stay in the same area id space.
      const effective = (
        homeAssistant.endpoint as unknown as {
          vacuumEffective?: VacuumEffectiveConfig;
        }
      ).vacuumEffective;
      const attributes = (effective?.state ?? homeAssistant.entity.state)
        .attributes as VacuumDeviceAttributes;
      const mapping = effective
        ? effective.mapping
        : homeAssistant.state.mapping;
      const session = getSession(homeAssistant.endpoint);

      const result = dispatchRoomClean(
        attributes,
        mapping,
        homeAssistant.entityId,
        selectedAreas,
        {
          callAction: (a) => homeAssistant.callAction(a),
          getState: (id) => getEntityState(agent, id),
        },
      );
      session.pendingDispatches = result.pending;
      return result.action;
    }

    logger.info("Starting regular cleaning (no areas selected)");
    return { action: "vacuum.start" };
  },
  returnToBase: () => ({ action: "vacuum.return_to_base" }),
  pause: vacuumPause,

  // undefined when the room cannot be cleaned, never a whole-home start
  cleanRoom: (
    roomMode: number,
    agent: Agent,
  ): HomeAssistantAction | undefined => {
    const homeAssistant = agent.get(HomeAssistantEntityBehavior);
    const entity = homeAssistant.entity;
    const attributes = entity.state.attributes as VacuumDeviceAttributes;

    logger.info(`cleanRoom called: roomMode=${roomMode}`);

    // HA 2026.3 CLEAN_AREA: resolve room mode to HA area ID
    const cleanAreaRooms = homeAssistant.state.mapping?.cleanAreaRooms;
    if (cleanAreaRooms && cleanAreaRooms.length > 0) {
      const sorted = customAreaModes(cleanAreaRooms);
      const areaIndex = roomMode - ROOM_MODE_BASE - 1;
      if (areaIndex >= 0 && areaIndex < sorted.length) {
        const area = sorted[areaIndex].area;
        logger.info(
          `cleanRoom: CLEAN_AREA "${area.name}" → vacuum.clean_area(${area.haAreaId})`,
        );
        return {
          action: "vacuum.clean_area",
          data: { cleaning_area_id: [area.haAreaId] },
        };
      }
      // The room modes are the HA areas, a stale one is no vacuum room
      logger.warn(`cleanRoom: no HA area for mode ${roomMode}`);
      return undefined;
    }

    // Handle user-defined custom service areas first (lawn mowers, generic zone robots).
    // Mode values for custom areas: ROOM_MODE_BASE + (1-based sorted index).
    const customAreas = homeAssistant.state.mapping?.customServiceAreas;
    if (customAreas && customAreas.length > 0) {
      const sorted = customAreaModes(customAreas);
      const areaIndex = roomMode - ROOM_MODE_BASE - 1;
      if (areaIndex >= 0 && areaIndex < sorted.length) {
        const area = sorted[areaIndex].area;
        logger.info(
          `cleanRoom: custom service area "${area.name}" → ${area.service}`,
        );
        return {
          action: area.service,
          target: area.target,
          data: area.data,
        };
      }
      // Custom areas replace the room modes too
      logger.warn(`cleanRoom: no custom area for mode ${roomMode}`);
      return undefined;
    }

    // Regular room handling from vacuum attributes (Dreame, Roborock, etc.)
    const room = findRoomForMode(attributes, roomMode);
    const vacuumEntityId = entity.entity_id;

    // Valetudo vacuums: rooms come from sensor.*_map_segments, the segment
    // ids are the room ids.
    if (room && isValetudoVacuum(vacuumEntityId, homeAssistant.state.mapping)) {
      return buildValetudoSegmentAction(
        vacuumEntityId,
        [room.id],
        homeAssistant.state.mapping?.valetudoIdentifier,
      );
    }

    if (room) {
      // Use originalId for commands (Dreame multi-floor: id is deduplicated, originalId is per-floor)
      const commandId = room.originalId ?? room.id;

      // Dreame vacuums use their own service: dreame_vacuum.vacuum_clean_segment
      if (isDreameVacuum(attributes)) {
        if (
          !selectDreameMap(
            attributes,
            homeAssistant.state.mapping,
            vacuumEntityId,
            room.mapName,
            {
              callAction: (a) => homeAssistant.callAction(a),
              getState: (id) => getEntityState(agent, id),
            },
          )
        ) {
          return undefined;
        }
        logger.debug(
          `Dreame vacuum detected, using dreame_vacuum.vacuum_clean_segment for room ${room.name} (commandId: ${commandId}, id: ${room.id})`,
        );
        return {
          action: "dreame_vacuum.vacuum_clean_segment",
          data: {
            segments: commandId,
          },
        };
      }

      // Roborock/Xiaomi Miot vacuums use vacuum.send_command with app_segment_clean
      if (isRoborockVacuum(attributes) || isXiaomiMiotVacuum(attributes)) {
        logger.debug(
          `Using vacuum.send_command with app_segment_clean for room ${room.name} (commandId: ${commandId}, id: ${room.id})`,
        );
        return {
          action: "vacuum.send_command",
          data: {
            command: "app_segment_clean",
            params: [commandId],
          },
        };
      }

      // Ecovacs/Deebot vacuums use vacuum.send_command with spot_area
      if (isEcovacsVacuum(attributes)) {
        const roomIdStr = String(commandId);
        logger.info(
          `Ecovacs vacuum: Using spot_area for room ${room.name} (id: ${roomIdStr})`,
        );
        return {
          action: "vacuum.send_command",
          data: {
            command: "spot_area",
            params: {
              mapID: 0,
              cleanings: 1,
              rooms: roomIdStr,
            },
          },
        };
      }

      // Unknown vacuum type, a whole-home start is not what was asked
      logger.warn(
        `Room cleaning via send_command not supported for this vacuum type. Room: ${room.name} (id=${commandId}) not cleaned`,
      );
      return undefined;
    }
    logger.warn(`cleanRoom: no room for mode ${roomMode}`);
    return undefined;
  },
};

/**
 * Create a VacuumRvcRunModeServer with initial supportedModes.
 * The modes MUST be provided at creation time for Matter.js initialization.
 *
 * @param attributes - Vacuum device attributes
 * @param includeUnnamedRooms - If true, includes rooms with generic names like "Room 7". Default: false
 */
export function createVacuumRvcRunModeServer(
  attributes: VacuumDeviceAttributes,
  includeUnnamedRooms = false,
  customAreas?: CustomServiceArea[],
  disableRoomModes = false,
) {
  // Get all rooms first for logging
  const allRooms = parseVacuumRooms(attributes, true);
  const rooms = includeUnnamedRooms
    ? allRooms
    : parseVacuumRooms(attributes, false);
  const filteredCount = allRooms.length - rooms.length;

  const supportedModes = buildSupportedModes(
    attributes,
    includeUnnamedRooms,
    customAreas,
    disableRoomModes,
  );

  logger.info(
    `Creating VacuumRvcRunModeServer with ${rooms.length} rooms, ${supportedModes.length} total modes`,
  );
  if (rooms.length > 0) {
    logger.info(`Rooms found: ${rooms.map((r) => r.name).join(", ")}`);
  }
  if (filteredCount > 0) {
    const filtered = allRooms.filter((r) => !rooms.some((x) => x.id === r.id));
    logger.info(
      `Filtered out ${filteredCount} unnamed room(s): ${filtered.map((r) => r.name).join(", ")}`,
    );
  }
  if (allRooms.length === 0) {
    logger.debug(
      `No rooms found. Attributes: rooms=${JSON.stringify(attributes.rooms)}, segments=${JSON.stringify(attributes.segments)}, room_list=${attributes.room_list}`,
    );
  }

  return RvcRunModeServer(vacuumRvcRunModeConfig, {
    supportedModes,
    currentMode: RvcSupportedRunMode.Idle,
  });
}

/**
 * Create a VacuumRvcRunModeServer with HA areas from CLEAN_AREA mapping.
 * Room modes are generated from the HA areas so Apple Home (which doesn't use
 * ServiceArea.selectAreas) can still trigger per-area cleaning.
 */
function buildCleanAreaModes(
  cleanAreaRooms: CleanAreaRoom[],
  disableRoomModes = false,
): RvcRunMode.ModeOption[] {
  const modes: RvcRunMode.ModeOption[] = [
    {
      label: "Idle",
      mode: RvcSupportedRunMode.Idle,
      modeTags: [{ value: RvcRunMode.ModeTag.Idle }],
    },
    {
      label: "Cleaning",
      mode: RvcSupportedRunMode.Cleaning,
      modeTags: [{ value: RvcRunMode.ModeTag.Cleaning }],
    },
  ];
  if (disableRoomModes) return modes;

  const sorted = customAreaModes(cleanAreaRooms);
  for (let i = 0; i < sorted.length; i++) {
    const modeValue = ROOM_MODE_BASE + i + 1;
    if (modeValue > 255) {
      logger.warn(`HA area "${sorted[i].label}" gets no run mode`);
      continue;
    }
    modes.push({
      label: sorted[i].label,
      mode: modeValue,
      modeTags: [{ value: RvcRunMode.ModeTag.Cleaning }],
    });
  }
  return modes;
}

export function createCleanAreaRvcRunModeServer(
  cleanAreaRooms: CleanAreaRoom[],
  disableRoomModes = false,
) {
  const modes = buildCleanAreaModes(cleanAreaRooms, disableRoomModes);
  logger.info(
    `Creating CLEAN_AREA RvcRunModeServer with ${cleanAreaRooms.length} HA areas, ${modes.length} total modes`,
  );

  return RvcRunModeServer(vacuumRvcRunModeConfig, {
    supportedModes: modes,
    currentMode: RvcSupportedRunMode.Idle,
  });
}
