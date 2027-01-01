import type {
  BridgeFeatureFlags,
  CleanAreaRoom,
  EntityCheckVerdict,
  EntityMappingConfig,
  EntityNames,
  HomeAssistantDeviceRegistry,
  HomeAssistantEntityRegistry,
  HomeAssistantEntityState,
  HomeAssistantFilter,
  HomeAssistantMatcher,
  SensorDeviceAttributes,
  VacuumRoom,
} from "@home-assistant-matter-hub/common";
import {
  deviceDisplayName,
  HomeAssistantMatcherType,
  SensorDeviceClass,
  VacuumDeviceFeature,
} from "@home-assistant-matter-hub/common";
import { Logger } from "@matter/general";
import { keys, pickBy, values } from "lodash-es";
import {
  removedSegments,
  tellsRemovedSegments,
  type VacuumSegment,
} from "../../matter/endpoints/legacy/vacuum/utils/removed-segments.js";
import { convertPressureToHpa } from "../../utils/converters/pressure.js";
import { resolveDisplayName } from "../../utils/node-label.js";
import { haErrorText, sendHaMessage } from "../../utils/send-ha-message.js";
import { pairingIndex } from "../../utils/trailing-index.js";
import { diagnosticEventBus } from "../diagnostics/diagnostic-event-bus.js";
import type { HomeAssistantClient } from "../home-assistant/home-assistant-client.js";
import {
  type HomeAssistantAreas,
  type HomeAssistantDevices,
  type HomeAssistantEntities,
  type HomeAssistantRegistry,
  type HomeAssistantStates,
  resolveAreaId,
} from "../home-assistant/home-assistant-registry.js";
import type { BridgeDataProvider } from "./bridge-data-provider.js";
import { resolveBatteryPercent } from "./entity-state-provider.js";
import {
  FilterTimeoutError,
  testMatchers,
  withinFilterBudget,
} from "./matcher/matches-entity-filter.js";

export const NO_STATE_YET = "No state in Home Assistant yet";

// Battery marker inside a manager mapping fingerprint, a JSON tuple of
// [mapping, batteryEntityId] so mapping text can never collide with it (#450).
export function fingerprintBattery(fingerprint: string): string | null {
  try {
    const parsed = JSON.parse(fingerprint);
    return Array.isArray(parsed) && typeof parsed[1] === "string"
      ? parsed[1]
      : null;
  } catch {
    return null;
  }
}

export interface BridgeRegistryProps {
  readonly registry: HomeAssistantRegistry;
  readonly dataProvider: BridgeDataProvider;
}

interface FilterDeviceClass {
  value: string | undefined;
  identity: Pick<
    HomeAssistantEntityRegistry,
    "id" | "unique_id" | "platform" | "config_entry_id"
  >;
}

type TemperatureCompanions = {
  humidityEntityId?: string;
  pressureEntityId?: string;
};

type TemperatureSource = {
  entity: HomeAssistantEntityRegistry;
  mapping: EntityMappingConfig | undefined;
  compose: boolean;
};

// What one refresh collects while it resolves companions.
type CompanionPass = {
  mappingOf?: (entityId: string) => EntityMappingConfig | undefined;
  deviceClasses: Map<string, FilterDeviceClass>;
  selected: HomeAssistantEntities;
  claimed: Set<string>;
  manualHumidity: Set<string>;
  manualPressure: Set<string>;
  sharingBattery: Set<string>;
  inferredClasses: Map<string, SensorDeviceClass>;
};

/** The UI, device and area name of an entity (#589, #580), never for Matter. */
export function entityNamesFrom(
  entity: HomeAssistantEntityRegistry | undefined,
  device: HomeAssistantDeviceRegistry | undefined,
  friendlyName: string | undefined,
  areas: HomeAssistantAreas,
  customName: string | undefined,
  featureFlags: BridgeFeatureFlags | undefined,
): EntityNames {
  const areaId = resolveAreaId(entity, device, areas);
  return {
    name: resolveDisplayName(
      customName,
      entity,
      device,
      friendlyName,
      featureFlags,
    ),
    deviceName: deviceDisplayName(device),
    areaName: areaId && areas.get(areaId),
  };
}

export class BridgeRegistry {
  get entityIds() {
    return keys(this._entities);
  }

  private _devices: HomeAssistantDevices = {};
  private _entities: HomeAssistantEntities = {};
  private _states: HomeAssistantStates = {};
  private filterDeviceClasses = new Map<string, FilterDeviceClass>();

  // Track battery entities that have been auto-assigned to other devices
  private _usedBatteryEntities: Set<string> = new Set();
  // Cache for battery entity lookups (deviceId -> entityId or null)
  private _batteryEntityCache: Map<string, string | null> = new Map();
  // Last battery picked with a value per device, survives refreshes so two
  // battery sensors on one device do not swap on every reload (#564).
  private _priorBatteryEntity = new Map<string, string>();
  // Cache for problem entity lookups (deviceId -> entityId or null) (#408)
  private _problemEntityCache: Map<string, string | null> = new Map();
  private _temperatureCompanions = new Map<string, TemperatureCompanions>();
  private _temperatureCompanionsSharingBattery = new Set<string>();
  private _inferredTemperatureCompanionClasses = new Map<
    string,
    SensorDeviceClass
  >();
  // Every refresh resolves again, so name an ignored mapping only once.
  private readonly reportedCompanions = new Set<string>();
  // Track entities consumed by composed devices (e.g., sensors/climate grouped under air purifier)
  private _usedComposedSubEntities: Set<string> = new Set();
  // The find*ForDevice lookups scanned the whole HA registry per call. Index
  // it once, and again whenever a reload swaps the map.
  private _entitiesByDevice?: {
    source: HomeAssistantEntities;
    byDevice: Map<string, HomeAssistantEntityRegistry[]>;
  };

  /** Entities of one HA device from the full registry, in registry order. */
  private entitiesOfDevice(deviceId: string): HomeAssistantEntityRegistry[] {
    const source = this.registry.entities;
    if (this._entitiesByDevice?.source !== source) {
      const byDevice = new Map<string, HomeAssistantEntityRegistry[]>();
      for (const entity of values(source)) {
        const list = byDevice.get(entity.device_id);
        if (list) list.push(entity);
        else byDevice.set(entity.device_id, [entity]);
      }
      this._entitiesByDevice = { source, byDevice };
    }
    return this._entitiesByDevice.byDevice.get(deviceId) ?? [];
  }

  deviceOf(entityId: string): HomeAssistantDeviceRegistry | undefined {
    const entity = this._entities[entityId];
    return entity && this._devices[entity.device_id];
  }
  entity(entityId: string) {
    return this._entities[entityId];
  }
  initialState(entityId: string) {
    return this._states[entityId];
  }

  // The complete HA entity set (unfiltered). Used by orphan tombstone stamping
  // so a filter change or a scope narrowing never looks like a removal.
  get fullEntities() {
    return this.registry.entities;
  }

  // Successful-reload counter, see HomeAssistantRegistry (#438).
  get snapshotGeneration(): number {
    return this.registry.snapshotGeneration;
  }

  markRefreshIncomplete() {
    this.registry.markRefreshIncomplete();
  }

  grantRefreshRetries() {
    this.registry.grantRefreshRetries();
  }

  get refreshRetriesSpent(): boolean {
    return this.registry.refreshRetriesSpent;
  }

  // composed sub-entities may sit outside the bridge filter (#408), so these
  // fall back to the full HA registry. keep them separate from the strict
  // accessors above, every other caller must stay filtered.
  initialStateIncludingUnfiltered(entityId: string) {
    return this._states[entityId] ?? this.registry.states[entityId];
  }
  entityIncludingUnfiltered(entityId: string) {
    return this._entities[entityId] ?? this.registry.entities[entityId];
  }
  deviceOfIncludingUnfiltered(
    entityId: string,
  ): HomeAssistantDeviceRegistry | undefined {
    const entity = this.entityIncludingUnfiltered(entityId);
    if (!entity) return undefined;
    return (
      this._devices[entity.device_id] ?? this.registry.devices[entity.device_id]
    );
  }

  /**
   * The battery sensor the auto-mapping would resolve for this entity right
   * now, or "" when auto-mapping does not apply. Part of the endpoint mapping
   * fingerprint: a sensor that was unavailable at endpoint creation used to be
   * negative-cached forever, the endpoint never rebuilt and the vacuum lost
   * its battery until a full restart (#450).
   */
  batteryFingerprintFor(
    entityId: string,
    mapping: EntityMappingConfig | undefined,
  ): string {
    if (mapping?.batteryEntity || mapping?.disableBatteryMapping) return "";
    // sensor.* endpoints auto-map the device battery too (composed temperature
    // sensor), so they need the catch-up as well (#498)
    if (entityId.startsWith("binary_sensor.")) return "";
    if (this.isTemperatureCompanionSharingBattery(entityId)) return "";
    if (
      !this.isAutoBatteryMappingEnabled() &&
      !entityId.startsWith("vacuum.")
    ) {
      return "";
    }
    const entity = this.entity(entityId);
    if (!entity?.device_id) return "";
    const resolved = this.findBatteryEntityForDevice(entity.device_id);
    return resolved && resolved !== entityId ? resolved : "";
  }

  /** Drop one cached battery answer so the next lookup resolves fresh (#450). */
  forgetBatteryCacheForDevice(deviceId: string): void {
    this._batteryEntityCache.delete(deviceId);
  }

  /**
   * Find a battery sensor entity that belongs to the same HA device.
   * Returns the entity_id of the battery sensor, or undefined if none found.
   */
  findBatteryEntityForDevice(deviceId: string): string | undefined {
    // Check cache first
    if (this._batteryEntityCache.has(deviceId)) {
      const cached = this._batteryEntityCache.get(deviceId);
      return cached === null ? undefined : cached;
    }

    const prior = this._priorBatteryEntity.get(deviceId);
    if (prior && this.isBatteryOfDevice(prior, deviceId)) {
      this._batteryEntityCache.set(deviceId, prior);
      return prior;
    }

    // Search the FULL HA registry, not the filtered bridge entities.
    // The battery sensor might not match the bridge filter (e.g., vacuum
    // server bridges only include vacuum.* entities, not sensor.*).
    const sameDevice = this.entitiesOfDevice(deviceId);

    // Prefer numeric sensor.* battery entities (percentage values).
    for (const entity of sameDevice) {
      if (!entity.entity_id.startsWith("sensor.")) continue;

      const state = this.registry.states[entity.entity_id];
      if (!state) {
        continue;
      }

      const attrs = state.attributes as SensorDeviceAttributes;
      if (
        attrs.device_class === SensorDeviceClass.battery &&
        resolveBatteryPercent(state.state) != null
      ) {
        return this.pickBattery(deviceId, entity.entity_id);
      }
    }

    // Fallback: binary_sensor.* with device_class=battery (on/off for LOW_BAT).
    // Old Homematic classic sensors only expose a binary LOW_BAT entity.
    for (const entity of sameDevice) {
      if (!entity.entity_id.startsWith("binary_sensor.")) continue;

      const state = this.registry.states[entity.entity_id];
      if (!state) continue;

      const attrs = state.attributes as { device_class?: string };
      if (
        attrs.device_class === "battery" &&
        resolveBatteryPercent(state.state) != null
      ) {
        return this.pickBattery(deviceId, entity.entity_id);
      }
    }

    // Fallback: enum-like HA battery sensors such as Overkiz full/normal/low.
    // A classless sensor needs "batt" in its id, otherwise any percentage on
    // the device gets mistaken for a battery: filter life, tank level,
    // last_clean_area (#461).
    for (const entity of sameDevice) {
      if (!entity.entity_id.startsWith("sensor.")) continue;

      const state = this.registry.states[entity.entity_id];
      if (!state) continue;

      const attrs = state.attributes as {
        device_class?: string;
        unit_of_measurement?: string;
      };
      const looksLikeBattery = entity.entity_id.toLowerCase().includes("batt");
      if (
        (attrs.device_class === "enum" ||
          (attrs.device_class == null && looksLikeBattery)) &&
        resolveBatteryPercent(state.state) != null
      ) {
        return this.pickBattery(deviceId, entity.entity_id);
      }
    }

    // Last: a battery with no value right now still decides the device shape,
    // or a start with it unavailable builds the device without PowerSource
    // and rebuilds it once the value arrives, so controllers see it leave
    // and come back (#543). Known limit: with two such sensors the first one
    // stays mapped when only the other comes back, until the next registry
    // refresh clears the cache.
    for (const prefix of ["sensor.", "binary_sensor."]) {
      for (const entity of sameDevice) {
        if (!entity.entity_id.startsWith(prefix)) continue;
        const state = this.registry.states[entity.entity_id];
        if (
          (state?.attributes as SensorDeviceAttributes | undefined)
            ?.device_class === SensorDeviceClass.battery &&
          (state?.state === "unavailable" || state?.state === "unknown")
        ) {
          this._batteryEntityCache.set(deviceId, entity.entity_id);
          return entity.entity_id;
        }
      }
    }

    // Cache the negative result
    this._batteryEntityCache.set(deviceId, null);
    return undefined;
  }

  private pickBattery(deviceId: string, entityId: string): string {
    this._batteryEntityCache.set(deviceId, entityId);
    this._priorBatteryEntity.set(deviceId, entityId);
    return entityId;
  }

  // One of the kinds the lookup takes, with or without a value right now.
  private isBatteryOfDevice(entityId: string, deviceId: string): boolean {
    const entity = this.registry.entities[entityId];
    const state = this.registry.states[entityId];
    if (entity?.device_id !== deviceId || entity.disabled_by != null || !state)
      return false;
    if (
      state.state !== "unavailable" &&
      state.state !== "unknown" &&
      resolveBatteryPercent(state.state) == null
    ) {
      return false;
    }
    const deviceClass = (state.attributes as { device_class?: string })
      .device_class;
    if (deviceClass === SensorDeviceClass.battery) return true;
    return (
      entityId.startsWith("sensor.") &&
      (deviceClass === "enum" ||
        (deviceClass == null && entityId.toLowerCase().includes("batt")))
    );
  }

  /**
   * Mark a battery entity as used (auto-assigned to another device).
   */
  markBatteryEntityUsed(entityId: string): void {
    this._usedBatteryEntities.add(entityId);
  }

  /**
   * Check if a battery entity has been auto-assigned to another device.
   */
  isBatteryEntityUsed(entityId: string): boolean {
    return this._usedBatteryEntities.has(entityId);
  }

  // An enum with a running and a paused state: run (Home Connect, SmartThings),
  // in_use (Miele), running (LG) (#486).
  findOperationalStateEntityForDevice(deviceId: string): string | undefined {
    for (const entity of this.entitiesOfDevice(deviceId)) {
      if (!entity.entity_id.startsWith("sensor.")) continue;
      const attrs = this.registry.states[entity.entity_id]?.attributes as
        | { device_class?: string; options?: unknown }
        | undefined;
      const options = Array.isArray(attrs?.options) ? attrs.options : [];
      if (
        attrs?.device_class === "enum" &&
        ["run", "running", "in_use"].some((o) => options.includes(o)) &&
        ["pause", "paused"].some((o) => options.includes(o))
      ) {
        return entity.entity_id;
      }
    }
    return undefined;
  }

  /**
   * Find a problem/safety binary sensor on the same HA device, so a smoke/CO
   * alarm can drive hardwareFaultAlert from it. Prefers device_class=problem
   * over safety. Returns the entity_id, or undefined if none found (#408).
   */
  findProblemEntityForDevice(deviceId: string): string | undefined {
    if (this._problemEntityCache.has(deviceId)) {
      const cached = this._problemEntityCache.get(deviceId);
      return cached === null ? undefined : cached;
    }

    // Search the FULL HA registry, not the filtered bridge entities, the
    // problem sensor may not match the bridge filter (same as battery).
    const sameDevice = this.entitiesOfDevice(deviceId);

    let safety: string | undefined;
    for (const entity of sameDevice) {
      if (!entity.entity_id.startsWith("binary_sensor.")) continue;

      const state = this.registry.states[entity.entity_id];
      if (!state) continue;

      const attrs = state.attributes as { device_class?: string };
      if (attrs.device_class === "problem") {
        this._problemEntityCache.set(deviceId, entity.entity_id);
        return entity.entity_id;
      }
      if (attrs.device_class === "safety" && !safety) {
        safety = entity.entity_id;
      }
    }

    this._problemEntityCache.set(deviceId, safety ?? null);
    return safety;
  }

  /**
   * Check if auto battery mapping is enabled for this bridge.
   */
  isAutoBatteryMappingEnabled(): boolean {
    return (
      this.dataProvider.featureFlags?.autoBatteryMapping === true ||
      this.dataProvider.featureFlags?.autoComposedDevices === true
    );
  }

  /**
   * Check if auto composed devices mode is enabled.
   * Groups temperature, humidity and pressure under a BridgedNodeEndpoint.
   */
  isAutoComposedDevicesEnabled(): boolean {
    return this.dataProvider.featureFlags?.autoComposedDevices === true;
  }

  /**
   * Check if the primary entity of a composed device lives on the parent
   * endpoint instead of on its own sub-endpoint (#469). Off by default: it
   * rewrites the endpoint tree of already commissioned composed devices.
   */
  isComposedPrimaryOnParentEnabled(): boolean {
    return this.dataProvider.featureFlags?.composedPrimaryOnParent === true;
  }

  isAutoHumidityMappingEnabled(): boolean {
    return (
      this.dataProvider.featureFlags?.autoHumidityMapping !== false ||
      this.isAutoComposedDevicesEnabled()
    );
  }

  /**
   * Find a humidity sensor entity that belongs to the same HA device.
   * Returns the entity_id of the humidity sensor, or undefined if none found.
   */
  findHumidityEntityForDevice(deviceId: string): string | undefined {
    // Search the FULL HA registry, not the filtered bridge entities.
    // Same reasoning as findBatteryEntityForDevice.
    for (const entity of this.entitiesOfDevice(deviceId)) {
      if (!entity.entity_id.startsWith("sensor.")) continue;

      const state = this.registry.states[entity.entity_id];
      if (!state) continue;

      const attrs = state.attributes as SensorDeviceAttributes;
      if (attrs.device_class === SensorDeviceClass.humidity) {
        return entity.entity_id;
      }
    }
    return undefined;
  }

  /**
   * Find a temperature sensor entity that belongs to the same HA device.
   * Returns the entity_id of the temperature sensor, or undefined if none found.
   */
  findTemperatureEntityForDevice(deviceId: string): string | undefined {
    for (const entity of this.entitiesOfDevice(deviceId)) {
      if (!entity.entity_id.startsWith("sensor.")) continue;

      const state = this.registry.states[entity.entity_id];
      if (!state) continue;

      const attrs = state.attributes as SensorDeviceAttributes;
      if (attrs.device_class === SensorDeviceClass.temperature) {
        return entity.entity_id;
      }
    }
    return undefined;
  }

  /**
   * Mark an entity as consumed by a composed device.
   */
  markComposedSubEntityUsed(entityId: string): void {
    this._usedComposedSubEntities.add(entityId);
  }

  /**
   * Check if an entity has been consumed by a composed device.
   */
  isComposedSubEntityUsed(entityId: string): boolean {
    return this._usedComposedSubEntities.has(entityId);
  }

  composedTemperatureCompanions(
    entityId: string,
  ): TemperatureCompanions | undefined {
    return this._temperatureCompanions.get(entityId);
  }

  isTemperatureCompanionSharingBattery(entityId: string): boolean {
    return this._temperatureCompanionsSharingBattery.has(entityId);
  }

  isAutoPressureMappingEnabled(): boolean {
    return (
      this.dataProvider.featureFlags?.autoPressureMapping !== false ||
      this.isAutoComposedDevicesEnabled()
    );
  }

  /**
   * Check if the vacuum OnOff cluster feature flag is enabled.
   * Defaults to OFF. OnOff is NOT part of the RoboticVacuumCleaner (0x74) device
   * type spec. Adding it makes the device non-conformant and causes Amazon Alexa
   * to reject it entirely (#185, #183). Only enable if a specific controller needs it.
   */
  isVacuumOnOffEnabled(): boolean {
    return this.dataProvider.featureFlags?.vacuumOnOff === true;
  }

  isAppleAdaptiveTemperatureEnabled(): boolean {
    return this.dataProvider.featureFlags?.appleAdaptiveTemperature === true;
  }

  // Consume frozen device identities (#404). Seeding always runs; only
  // consumption of the stored endpoint id/anchor is gated on this flag.
  isStableIdentityEnabled(): boolean {
    return this.dataProvider.featureFlags?.stableIdentity === true;
  }

  /**
   * Auto-detect vacuum-related select entities on the same HA device.
   * HA integrations (Dreame, Roborock, Ecovacs, Valetudo, etc.) expose vacuum
   * features as select entities with well-known suffixes. This finds them
   * automatically so users don't need to configure each entity manually.
   */
  findVacuumSelectEntities(deviceId: string): {
    cleaningModeEntity?: string;
    suctionLevelEntity?: string;
    mopIntensityEntity?: string;
    currentRoomEntity?: string;
    selectedMapEntity?: string;
  } {
    const entities = this.entitiesOfDevice(deviceId);
    const sameDevice = entities.filter((e) =>
      e.entity_id.startsWith("select."),
    );

    let cleaningModeEntity: string | undefined;
    let suctionLevelEntity: string | undefined;
    let mopIntensityEntity: string | undefined;
    let selectedMapEntity: string | undefined;

    for (const entity of sameDevice) {
      const state = this.registry.states[entity.entity_id];
      if (!state) continue;

      const id = entity.entity_id.toLowerCase();

      // Dreame multi-floor map, found by device so a renamed vacuum still has it
      if (!selectedMapEntity && id.endsWith("_selected_map")) {
        selectedMapEntity = entity.entity_id;
      }

      // Cleaning mode: Dreame/Ecovacs use "cleaning_mode", Valetudo uses
      // plain "_mode" with vacuum-related options (vacuum, mop, etc.).
      if (!cleaningModeEntity) {
        if (id.includes("cleaning_mode")) {
          cleaningModeEntity = entity.entity_id;
        } else if (id.endsWith("_mode")) {
          const options = (state.attributes as { options?: string[] })?.options;
          if (
            options?.some((o) =>
              /^(vacuum|mop|sweep|sweep_mop|sweep_before_mopping|sweep_then_mop|vacuum_and_mop|vacuum_then_mop|mopping|sweeping|sweeping_and_mopping|mopping_after_sweeping)$/i.test(
                o.replace(/\s+/g, "_"),
              ),
            )
          ) {
            cleaningModeEntity = entity.entity_id;
          }
        }
      }

      // Suction level: Dreame/Ecovacs use "suction_level",
      // Valetudo uses "_fan" (e.g. select.valetudo_broesel_fan).
      if (
        !suctionLevelEntity &&
        (id.includes("suction_level") || id.endsWith("_fan"))
      ) {
        suctionLevelEntity = entity.entity_id;
      }

      // Mop intensity / water level: Dreame uses "mop_intensity" /
      // "mop_pad_humidity", others use "water_volume" / "water_amount",
      // Valetudo uses "_water" (e.g. select.valetudo_broesel_water).
      if (
        !mopIntensityEntity &&
        (id.includes("mop_intensity") ||
          id.includes("mop_pad_humidity") ||
          id.includes("water_volume") ||
          id.includes("water_amount") ||
          id.endsWith("_water"))
      ) {
        mopIntensityEntity = entity.entity_id;
      }
    }

    // Current room sensor: Dreame (Tasshack) exposes sensor.*_current_room
    // which reports the room name the vacuum is currently in.
    let currentRoomEntity: string | undefined;
    const sameDeviceSensors = entities.filter((e) =>
      e.entity_id.startsWith("sensor."),
    );
    for (const entity of sameDeviceSensors) {
      if (entity.entity_id.toLowerCase().endsWith("_current_room")) {
        currentRoomEntity = entity.entity_id;
        break;
      }
    }

    return {
      cleaningModeEntity,
      suctionLevelEntity,
      mopIntensityEntity,
      currentRoomEntity,
      selectedMapEntity,
    };
  }

  private static readonly filterLogger = Logger.get("BridgeRegistry");
  private static readonly valetudoLogger = Logger.get("ValetudoRooms");

  /**
   * Find Valetudo map segments from the sensor.*_map_segments entity on the
   * same HA device. Valetudo exposes room/segment data via MQTT as a sensor
   * with numeric segment IDs in its attributes.
   *
   * Attribute format:
   * - Unnamed segments: { "1": 1, "2": 2, "4": 4 }
   * - Named segments:   { "1": "Kitchen", "2": "Living Room" }
   */
  findValetudoMapSegments(deviceId: string): VacuumRoom[] {
    const { sensorId, rooms } = this.valetudoSegments(deviceId);
    if (rooms.length > 0) {
      BridgeRegistry.valetudoLogger.info(
        `Found ${rooms.length} Valetudo segments via ${sensorId}`,
      );
    }
    return rooms;
  }

  // The sensor is there before its segments, it has none while unavailable.
  valetudoSegments(deviceId: string): {
    sensorId?: string;
    rooms: VacuumRoom[];
  } {
    const mapSensor = this.entitiesOfDevice(deviceId).find(
      (e) =>
        e.entity_id.startsWith("sensor.") &&
        e.entity_id.endsWith("_map_segments"),
    );

    if (!mapSensor) return { rooms: [] };

    const attrs = this.registry.states[mapSensor.entity_id]?.attributes ?? {};
    const rooms: VacuumRoom[] = [];

    for (const [key, value] of Object.entries(attrs)) {
      // Only process numeric keys (segment IDs); skip HA metadata
      // like icon, friendly_name, unit_of_measurement, etc.
      if (!/^\d+$/.test(key)) continue;

      const segmentId = Number.parseInt(key, 10);
      const name = typeof value === "string" ? value : `Segment ${key}`;
      rooms.push({ id: segmentId, name });
    }

    return { sensorId: mapSensor.entity_id, rooms };
  }

  // Lookups that failed last time, with the text. A vacuum is asked again and
  // again and some robots never answer, one warning is enough.
  private readonly failedLookups = new Map<string, string>();

  private lookupFailed(logger: Logger, lookup: string, reason: string): void {
    const text = `${lookup} failed: ${reason}`;
    if (this.failedLookups.get(lookup) === text) logger.debug(text);
    else logger.warn(text);
    this.failedLookups.set(lookup, text);
  }

  private static readonly roborockLogger = Logger.get("RoborockRooms");

  // Last answer of roborock.get_maps. A call that fails later must not cost the
  // vacuum the rooms it has.
  private readonly roborockRooms = new Map<string, VacuumRoom[]>();

  knownRoborockRooms(entityId: string): VacuumRoom[] {
    return this.roborockRooms.get(entityId) ?? [];
  }

  /**
   * Resolve rooms for a Roborock vacuum by calling roborock.get_maps.
   * Returns parsed VacuumRoom[] with segment IDs, or empty array if
   * the service is unavailable or the vacuum is not Roborock.
   */
  async resolveRoborockRooms(entityId: string): Promise<VacuumRoom[]> {
    if (!this.client) return [];

    try {
      // sendHaMessage, not callService: a hung call would block the refresh chain
      const raw = await sendHaMessage<unknown>(
        this.client.connection,
        {
          type: "call_service",
          domain: "roborock",
          service: "get_maps",
          target: { entity_id: entityId },
          return_response: true,
        },
        this.client.messageTimeoutMs,
      );
      this.failedLookups.delete(`${entityId}: roborock.get_maps`);

      // call_service with return_response returns { context, response: { ... } }
      const wrapper = raw as Record<string, unknown> | undefined;
      const responseData =
        (wrapper?.response as Record<string, unknown>) ?? wrapper;

      const entityData = responseData?.[entityId] as
        | { maps?: Array<{ rooms?: Record<string, string>; name?: string }> }
        | undefined;

      if (!entityData?.maps) {
        BridgeRegistry.roborockLogger.debug(
          `${entityId}: roborock.get_maps returned no maps (keys: ${Object.keys(responseData ?? {}).join(", ")})`,
        );
        return [];
      }

      const rooms: VacuumRoom[] = [];
      for (const map of entityData.maps) {
        if (!map.rooms) continue;
        for (const [segmentId, roomName] of Object.entries(map.rooms)) {
          const id = /^\d+$/.test(segmentId)
            ? Number.parseInt(segmentId, 10)
            : segmentId;
          rooms.push({ id, name: roomName });
        }
      }

      if (rooms.length > 0) {
        BridgeRegistry.roborockLogger.info(
          `${entityId}: Resolved ${rooms.length} rooms via roborock.get_maps`,
        );
        this.roborockRooms.set(entityId, rooms);
      }
      return rooms;
    } catch (error) {
      const msg =
        error instanceof Error
          ? error.message
          : typeof error === "object" && error !== null
            ? JSON.stringify(error)
            : String(error);
      this.lookupFailed(
        BridgeRegistry.roborockLogger,
        `${entityId}: roborock.get_maps`,
        msg,
      );
      return [];
    }
  }

  private static readonly cleanAreaLogger = Logger.get("CleanAreaRooms");

  private readonly cleanAreaRooms = new Map<string, CleanAreaRoom[] | null>();

  /** Last answer for a vacuum, null when the lookup failed and none is known. */
  knownCleanAreaRooms(entityId: string): CleanAreaRoom[] | null | undefined {
    return this.cleanAreaRooms.get(entityId);
  }

  /**
   * Resolve HA areas mapped to vacuum segments via HA 2026.3 CLEAN_AREA.
   * Fetches the full entity registry entry (including options.vacuum.area_mapping)
   * and resolves HA area names from the area registry.
   * Returns CleanAreaRoom[] sorted alphabetically, or empty array if
   * CLEAN_AREA is not supported or no area_mapping is configured.
   */
  async resolveCleanAreaRooms(
    entityId: string,
    supportedFeatures: number,
  ): Promise<CleanAreaRoom[]> {
    if (!this.client) return [];
    if (!(supportedFeatures & VacuumDeviceFeature.CLEAN_AREA)) {
      // the endpoint gets none, so none are known
      this.cleanAreaRooms.delete(entityId);
      return [];
    }

    try {
      const entry = await sendHaMessage<{
        platform?: string;
        options?: Record<string, Record<string, unknown>>;
      }>(this.client.connection, {
        type: "config/entity_registry/get",
        entity_id: entityId,
      });
      this.failedLookups.delete(`${entityId}: CLEAN_AREA lookup`);

      const vacuumOptions = entry?.options?.vacuum as
        | {
            area_mapping?: Record<string, string[]>;
            last_seen_segments?: VacuumSegment[] | null;
          }
        | undefined;
      const areaMapping = vacuumOptions?.area_mapping;
      if (!areaMapping || Object.keys(areaMapping).length === 0) {
        BridgeRegistry.cleanAreaLogger.debug(
          `${entityId}: CLEAN_AREA supported but no area_mapping configured`,
        );
        this.cleanAreaRooms.set(entityId, []);
        return [];
      }

      // HA keeps areas in area_mapping whose rooms were deleted on the robot.
      let removed = new Set<string>();
      // admin only in HA, a refusal would log an error there per call (#548)
      if (
        this.client.isAdmin !== false &&
        tellsRemovedSegments(entry.platform)
      ) {
        try {
          const answer = await sendHaMessage<{ segments: VacuumSegment[] }>(
            this.client.connection,
            { type: "vacuum/get_segments", entity_id: entityId },
          );
          BridgeRegistry.cleanAreaLogger.debug(
            `${entityId}: Current vacuum segments: ${answer.segments.map((s) => s.id).join(", ")}`,
          );
          removed = removedSegments(
            entry.platform,
            Object.values(areaMapping).flat(),
            vacuumOptions?.last_seen_segments ?? [],
            answer.segments,
          );
        } catch (error) {
          BridgeRegistry.cleanAreaLogger.debug(
            `${entityId}: vacuum/get_segments failed, removed rooms stay: ${haErrorText(error)}`,
          );
        }
      }

      const segmentsOf = (haAreaId: string) =>
        [areaMapping[haAreaId] ?? []].flat();
      let rooms: CleanAreaRoom[] = [];
      for (const haAreaId of Object.keys(areaMapping)) {
        if (segmentsOf(haAreaId).length === 0) {
          BridgeRegistry.cleanAreaLogger.debug(
            `${entityId}: Skipping HA area ${haAreaId}, no segments mapped`,
          );
          continue;
        }
        const areaName = this.registry.areas.get(haAreaId) ?? haAreaId;
        rooms.push({
          areaId: hashAreaId(haAreaId),
          haAreaId,
          name: areaName,
        });
      }

      rooms.sort((a, b) => a.name.localeCompare(b.name));

      const gone = rooms.filter(({ haAreaId }) =>
        segmentsOf(haAreaId).every((id) => removed.has(id)),
      );
      // without any area the vacuum would show the rooms of the robot instead
      if (gone.length > 0 && gone.length < rooms.length) {
        rooms = rooms
          .map((room, i) => ({ ...room, modePosition: i + 1 }))
          .filter((_, i) => !gone.includes(rooms[i]));
        for (const { haAreaId, name } of gone) {
          BridgeRegistry.cleanAreaLogger.info(
            `${entityId}: Skipping HA area "${name}" (${haAreaId}), segments [${segmentsOf(haAreaId).join(", ")}] no longer exist on vacuum`,
          );
        }
      }

      if (rooms.length > 0) {
        BridgeRegistry.cleanAreaLogger.info(
          `${entityId}: Resolved ${rooms.length} HA areas via CLEAN_AREA mapping`,
        );
      }
      this.cleanAreaRooms.set(entityId, rooms);
      return rooms;
    } catch (error) {
      const msg =
        error instanceof Error
          ? error.message
          : typeof error === "object" && error !== null
            ? JSON.stringify(error)
            : String(error);
      this.lookupFailed(
        BridgeRegistry.cleanAreaLogger,
        `${entityId}: CLEAN_AREA lookup`,
        msg,
      );
      // the areas it had are better than none
      const known = this.cleanAreaRooms.get(entityId) ?? null;
      this.cleanAreaRooms.set(entityId, known);
      return known ?? [];
    }
  }

  /**
   * Find a charging-state entity that belongs to the same HA device, so a
   * docked vacuum reports what the robot actually does instead of the
   * "docked and below full means charging" guess (#450).
   */
  findChargingEntityForDevice(deviceId: string): string | undefined {
    const sameDevice = this.entitiesOfDevice(deviceId);

    // Home Assistant's own charging class first.
    for (const entity of sameDevice) {
      if (!entity.entity_id.startsWith("binary_sensor.")) continue;
      const state = this.registry.states[entity.entity_id];
      if (!state) continue;
      const attrs = state.attributes as { device_class?: string };
      if (attrs.device_class === "battery_charging") {
        return entity.entity_id;
      }
    }

    // Integrations that expose the charger as a plain state sensor, e.g.
    // Xiaomi's sensor.<robot>_charging_state. Values the mapper does not know
    // resolve to null later, and the endpoint keeps its old inference.
    for (const entity of sameDevice) {
      if (!entity.entity_id.startsWith("sensor.")) continue;
      if (!entity.entity_id.endsWith("_charging_state")) continue;
      if (this.registry.states[entity.entity_id]) {
        return entity.entity_id;
      }
    }
    return undefined;
  }

  /**
   * Sensor with this device_class on the same HA device.
   * Pair by index (`switch_2` -> `power_2`) when a strip has one
   * sensor per outlet. Otherwise the first match (#488).
   */
  private findSensorEntityForDevice(
    deviceId: string,
    deviceClass: SensorDeviceClass,
    forEntityId?: string,
  ): string | undefined {
    const candidates: string[] = [];
    for (const entity of this.entitiesOfDevice(deviceId)) {
      if (!entity.entity_id.startsWith("sensor.")) continue;

      const state = this.registry.states[entity.entity_id];
      if (!state) continue;

      const attrs = state.attributes as SensorDeviceAttributes;
      if (attrs.device_class === deviceClass) {
        candidates.push(entity.entity_id);
      }
    }

    if (candidates.length <= 1) return candidates[0];

    if (forEntityId != null) {
      const matched = candidates.filter((id) => {
        const wanted = pairingIndex(forEntityId, id);
        return wanted != null && pairingIndex(id, forEntityId) === wanted;
      });
      // don't guess between several matches
      if (matched.length === 1) return matched[0];
    }
    return candidates[0];
  }

  /**
   * Find a power sensor entity (device_class: power) on the same HA device.
   */
  findPowerEntityForDevice(
    deviceId: string,
    forEntityId?: string,
  ): string | undefined {
    return this.findSensorEntityForDevice(
      deviceId,
      SensorDeviceClass.power,
      forEntityId,
    );
  }

  /**
   * Find an energy sensor entity (device_class: energy) on the same HA device.
   */
  findEnergyEntityForDevice(
    deviceId: string,
    forEntityId?: string,
  ): string | undefined {
    return this.findSensorEntityForDevice(
      deviceId,
      SensorDeviceClass.energy,
      forEntityId,
    );
  }

  constructor(
    private readonly registry: HomeAssistantRegistry,
    private readonly dataProvider: BridgeDataProvider,
    private readonly client?: HomeAssistantClient,
  ) {
    try {
      this.refresh();
    } catch (e) {
      // the bridge must still be built, its start reports the error
      BridgeRegistry.filterLogger.warn(
        `Bridge "${this.dataProvider.name}": first refresh failed:`,
        e,
      );
    }
  }

  mergeExternalStates(
    states: HomeAssistantStates,
    changed: ReadonlySet<string> | null = null,
  ): void {
    const registryStates = this.registry.states;
    for (const entityId of changed ?? Object.keys(states)) {
      const state = states[entityId];
      if (state) registryStates[entityId] = state;
      // changed only names an id without a state once HA removed the entity
      else delete registryStates[entityId];
    }
  }

  /**
   * Get the area name for an entity, resolving from HA area registry.
   * Priority: entity area_id > device area_id > undefined
   */
  getAreaName(entityId: string): string | undefined {
    const entity = this._entities[entityId];
    if (!entity) return undefined;
    const areaId = resolveAreaId(
      entity,
      this._devices[entity.device_id],
      this.registry.areas,
    );
    return areaId && this.registry.areas.get(areaId);
  }

  // Unfiltered, so a failed or excluded entity still shows its names. The
  // mapping's customName comes from the caller, the registry has none.
  entityNames(entityId: string, customName?: string): EntityNames {
    return entityNamesFrom(
      this.entityIncludingUnfiltered(entityId),
      this.deviceOfIncludingUnfiltered(entityId),
      this.initialStateIncludingUnfiltered(entityId)?.attributes?.friendly_name,
      this.registry.areas,
      customName,
      this.dataProvider.featureFlags,
    );
  }

  private filterDeviceClass(
    entity: HomeAssistantEntityRegistry,
    state?: HomeAssistantEntityState,
  ): FilterDeviceClass | undefined {
    const current = state?.attributes?.device_class;
    const value =
      typeof current === "string" && current.length > 0 ? current : undefined;
    if (
      value !== undefined ||
      (state && state.state !== "unavailable" && state.state !== "unknown")
    ) {
      const { id, unique_id, platform, config_entry_id } = entity;
      return { value, identity: { id, unique_id, platform, config_entry_id } };
    }

    const previous = this.filterDeviceClasses.get(entity.entity_id);
    if (
      previous &&
      (["id", "unique_id", "platform", "config_entry_id"] as const).every(
        (key) =>
          previous.identity[key] == null ||
          entity[key] == null ||
          previous.identity[key] === entity[key],
      )
    ) {
      return previous;
    }
  }

  refresh(
    mappingOf?: (entityId: string) => EntityMappingConfig | undefined,
    hasReservedEndpoint?: (entity: HomeAssistantEntityRegistry) => boolean,
    standalone = false,
  ) {
    // Filter first: a timeout leaves the current entity list and claims intact.
    let waitingForClass = false;
    const couldDependOnClass = this.couldDependOnClass();
    const deviceClasses = new Map<string, FilterDeviceClass>();
    const grouped = new Map<string, TemperatureCompanions>();
    const claimed = new Set<string>();
    const sharingBattery = new Set<string>();
    const inferredClasses = new Map<string, SensorDeviceClass>();
    // Rebuild on every refresh, even when HA edits the registry in place.
    this._entitiesByDevice = undefined;
    let entities: HomeAssistantEntities;
    try {
      entities = withinFilterBudget(() => {
        const selected = pickBy(this.registry.entities, (entity) => {
          const state = this.registry.states[entity.entity_id];
          const deviceClass = this.filterDeviceClass(entity, state);
          if (deviceClass) {
            deviceClasses.set(entity.entity_id, deviceClass);
          }
          const leftOut = this.leftOutBy(
            entity,
            state,
            deviceClass,
            couldDependOnClass,
          );
          if (leftOut?.detail === NO_STATE_YET) {
            waitingForClass ||= hasReservedEndpoint?.(entity) ?? false;
          }
          return leftOut === undefined;
        });

        const temperatures = values(selected).flatMap((entity) => {
          const entityId = entity.entity_id;
          if (
            !entityId.startsWith("sensor.") ||
            deviceClasses.get(entityId)?.value !== SensorDeviceClass.temperature
          ) {
            return [];
          }
          const mapping = mappingOf?.(entityId);
          if (mapping?.disabled) return [];
          return [
            {
              entity,
              mapping,
              compose:
                !standalone &&
                this.isAutoComposedDevicesEnabled() &&
                !mapping?.composedEntities?.length,
            },
          ];
        });
        const pass: CompanionPass = {
          mappingOf,
          deviceClasses,
          selected,
          claimed,
          manualHumidity: new Set(),
          manualPressure: new Set(),
          sharingBattery,
          inferredClasses,
        };
        for (const { mapping, compose } of temperatures) {
          if (!compose) continue;
          if (mapping?.humidityEntity)
            pass.manualHumidity.add(mapping.humidityEntity);
          if (mapping?.pressureEntity)
            pass.manualPressure.add(mapping.pressureEntity);
        }
        // Add companions after filter matches so server mode caps those last.
        for (const temperature of temperatures) {
          const entityId = temperature.entity.entity_id;
          const humidityEntityId = this.resolveCompanion(
            temperature,
            SensorDeviceClass.humidity,
            pass,
          );
          const pressureEntityId = this.resolveCompanion(
            temperature,
            SensorDeviceClass.pressure,
            pass,
          );
          if (temperature.compose && (humidityEntityId || pressureEntityId)) {
            grouped.set(entityId, { humidityEntityId, pressureEntityId });
          }
        }
        return selected;
      });
    } catch (e) {
      if (e instanceof FilterTimeoutError) {
        BridgeRegistry.filterLogger.error(
          `Bridge "${this.dataProvider.name}": ${e.message}, keeping its current devices`,
        );
      }
      throw e;
    }
    this._usedBatteryEntities.clear();
    this._usedComposedSubEntities = claimed;
    this._batteryEntityCache.clear();
    this._problemEntityCache.clear();

    this.filterDeviceClasses = deviceClasses;
    this._temperatureCompanions = grouped;
    this._temperatureCompanionsSharingBattery = sharingBattery;
    this._inferredTemperatureCompanionClasses = inferredClasses;
    this._entities = entities;
    this._states = pickBy(
      this.registry.states,
      (e) => !!this._entities[e.entity_id],
    );
    for (const [id, device_class] of inferredClasses) {
      const state = this._states[id];
      if (!state) continue;
      this._states[id] = {
        ...state,
        attributes: { ...state.attributes, device_class },
      };
    }
    const deviceIds = new Set(values(this._entities).map((e) => e.device_id));
    this._devices = pickBy(this.registry.devices, (d) => deviceIds.has(d.id));

    this.preCalculateBatteryAssignments(mappingOf);
    return waitingForClass;
  }

  // The humidity or pressure sensor that goes with one temperature sensor.
  // Composed claims it as a child, separate adds it to the bridge entities.
  private resolveCompanion(
    { entity, mapping, compose }: TemperatureSource,
    expected: SensorDeviceClass.humidity | SensorDeviceClass.pressure,
    pass: CompanionPass,
  ): string | undefined {
    const entityId = entity.entity_id;
    const isHumidity = expected === SensorDeviceClass.humidity;
    const manualId = isHumidity
      ? mapping?.humidityEntity
      : mapping?.pressureEntity;
    const auto = isHumidity
      ? this.isAutoHumidityMappingEnabled()
      : this.isAutoPressureMappingEnabled();
    const previous = this._temperatureCompanions.get(entityId);
    const previousId = isHumidity
      ? previous?.humidityEntityId
      : previous?.pressureEntityId;
    const prior = previousId ? this.registry.entities[previousId] : undefined;
    const sameDevice =
      !manualId && auto && entity.device_id
        ? this.entitiesOfDevice(entity.device_id)
        : [];
    const candidates = manualId
      ? [this.registry.entities[manualId]]
      : auto && prior && prior.device_id === entity.device_id
        ? [prior, ...sameDevice]
        : sameDevice;
    let blocked: string | undefined;
    for (const source of candidates) {
      if (!source || source.disabled_by != null) continue;
      const id = source.entity_id;
      if (id === entityId || !id.startsWith("sensor.")) continue;
      const state = this.registry.states[id];
      const actualClass = pass.deviceClasses.get(id)?.value;
      const unit = (state?.attributes as SensorDeviceAttributes | undefined)
        ?.unit_of_measurement;
      const matchesClass =
        actualClass === expected ||
        (expected === SensorDeviceClass.pressure &&
          actualClass === SensorDeviceClass.atmospheric_pressure) ||
        (manualId &&
          expected === SensorDeviceClass.humidity &&
          actualClass === SensorDeviceClass.moisture);
      // Manual template sensors may report units without a device class.
      const inferClass =
        manualId &&
        !actualClass &&
        ((expected === SensorDeviceClass.humidity
          ? unit === "%"
          : convertPressureToHpa(1, unit, false) !== undefined) ||
          (unit == null &&
            (!state ||
              state.state === "unavailable" ||
              state.state === "unknown") &&
            this._inferredTemperatureCompanionClasses.get(id) === expected));
      const pending = compose && manualId && !state && !actualClass;
      if (!matchesClass && !inferClass && !pending) continue;
      if (compose) {
        const manual = isHumidity ? pass.manualHumidity : pass.manualPressure;
        if (!manualId && (pass.claimed.has(id) || manual.has(id))) continue;
        pass.claimed.add(id);
      } else {
        const sourceMapping = pass.mappingOf?.(id);
        if (
          !this.isVisibleEntity(source) ||
          sourceMapping?.disabled ||
          (sourceMapping?.matterDeviceType &&
            sourceMapping.matterDeviceType !== `${expected}_sensor`) ||
          testMatchers(
            this.dataProvider.filter.exclude,
            this.registry.devices[source.device_id],
            source,
            "any",
            { attributes: { device_class: actualClass ?? expected } },
            this.registry.labels,
          )
        ) {
          blocked ??= id;
          continue;
        }
        pass.selected[id] = source;
        if (entity.device_id && source.device_id === entity.device_id) {
          pass.sharingBattery.add(id);
        }
      }
      if (
        inferClass ||
        (state && !state.attributes?.device_class && matchesClass)
      ) {
        pass.inferredClasses.set(id, expected);
      }
      return id;
    }
    const ignored = blocked ?? manualId;
    if (ignored) {
      this.reportIgnoredCompanion(
        entityId,
        ignored,
        expected,
        blocked !== undefined,
        !manualId,
      );
    }
    return undefined;
  }

  // A reading the user expects would otherwise vanish silently.
  private reportIgnoredCompanion(
    entityId: string,
    sourceId: string,
    expected: SensorDeviceClass.humidity | SensorDeviceClass.pressure,
    blocked: boolean,
    auto: boolean,
  ): void {
    if (!blocked) {
      const source = this.registry.entities[sourceId];
      const state = this.registry.states[sourceId];
      // No usable state yet, a later refresh decides.
      if (
        source &&
        source.disabled_by == null &&
        (!state || state.state === "unavailable" || state.state === "unknown")
      ) {
        return;
      }
    }
    const key = `${expected}:${entityId}:${sourceId}`;
    if (this.reportedCompanions.has(key)) return;
    this.reportedCompanions.add(key);
    const flag =
      expected === SensorDeviceClass.humidity
        ? "Auto Humidity Mapping"
        : "Auto Pressure Mapping";
    const message = blocked
      ? `The ${expected} sensor ${sourceId} that goes with ${entityId} is not exposed. ` +
        "It is hidden, excluded by the filter, or disabled or set to another device type in its own mapping." +
        (auto ? ` Turn off ${flag} if that is intended.` : "")
      : `Mapped ${expected} source ${sourceId} of ${entityId} is ignored. ` +
        `It must be an enabled sensor that reports ${expected}.`;
    BridgeRegistry.filterLogger.warn(message);
    diagnosticEventBus.emit("entity_warning", message, {
      bridgeName: this.dataProvider.name,
      entityId,
      details: { sourceId, expected },
    });
  }

  private isVisibleEntity(entity: HomeAssistantEntityRegistry): boolean {
    return (
      entity.disabled_by == null &&
      (entity.hidden_by == null ||
        this.dataProvider.featureFlags?.includeHiddenEntities === true)
    );
  }

  private couldDependOnClass(): boolean {
    const { include, exclude } = this.dataProvider.filter;
    return [...include, ...exclude].some(
      ({ type }) =>
        type === HomeAssistantMatcherType.DeviceClass ||
        type === HomeAssistantMatcherType.AnyFieldRegex,
    );
  }

  // What keeps an entity out, undefined when the filter takes it.
  private leftOutBy(
    entity: HomeAssistantEntityRegistry,
    state: HomeAssistantEntityState | undefined,
    deviceClass: FilterDeviceClass | undefined,
    couldDependOnClass: boolean,
  ): EntityCheckVerdict | undefined {
    return (
      this.invisibleBy(entity) ??
      this.filteredOutBy(entity, state, deviceClass, couldDependOnClass)
    );
  }

  private invisibleBy(
    entity: HomeAssistantEntityRegistry,
  ): EntityCheckVerdict | undefined {
    if (this.isVisibleEntity(entity)) return undefined;
    return {
      reason: entity.disabled_by != null ? "disabled_in_ha" : "hidden_in_ha",
    };
  }

  private filteredOutBy(
    entity: HomeAssistantEntityRegistry,
    state: HomeAssistantEntityState | undefined,
    deviceClass: FilterDeviceClass | undefined,
    couldDependOnClass: boolean,
  ): EntityCheckVerdict | undefined {
    const filter = this.dataProvider.filter;
    const device = this.registry.devices[entity.device_id];
    // HA keeps device_class on unavailable states. Only a missing
    // state leaves the class open.
    if (couldDependOnClass && !deviceClass && !state) {
      return this.rejectedWithoutClass(filter, entity, device);
    }
    return this.rejectedBy(filter, entity, device, {
      attributes: { device_class: deviceClass?.value },
    });
  }

  /**
   * Why the bridge does not take an entity, from the gates refresh() runs.
   * Undefined when it does, companions come in without a match of their own.
   */
  explainLeftOut(entityId: string): EntityCheckVerdict | undefined {
    const entity = this.registry.entities[entityId];
    if (!entity || this._entities[entityId]) return undefined;
    const state = this.registry.states[entityId];
    try {
      const filtered = withinFilterBudget(() =>
        this.filteredOutBy(
          entity,
          state,
          this.filterDeviceClass(entity, state),
          this.couldDependOnClass(),
        ),
      );
      // A rule first: unhiding the entity would not bring it to this bridge.
      return filtered && filtered.reason !== "failed"
        ? filtered
        : (this.invisibleBy(entity) ?? filtered);
    } catch (e) {
      if (!(e instanceof FilterTimeoutError)) throw e;
      return { reason: "failed", detail: e.message };
    }
  }

  // Claim before endpoint creation, regardless of registry order.
  private preCalculateBatteryAssignments(
    mappingOf?: (entityId: string) => EntityMappingConfig | undefined,
  ): void {
    const entities = values(this._entities);
    if (this.isAutoBatteryMappingEnabled()) {
      for (const entity of entities) {
        if (!entity.device_id) continue;

        if (
          this.isComposedSubEntityUsed(entity.entity_id) ||
          this.isTemperatureCompanionSharingBattery(entity.entity_id)
        ) {
          continue;
        }

        // Skip battery sensors themselves (numeric and binary)
        if (entity.entity_id.startsWith("sensor.")) {
          const state = this._states[entity.entity_id];
          if (state) {
            const attrs = state.attributes as SensorDeviceAttributes;
            if (attrs.device_class === SensorDeviceClass.battery) continue;
          }
        }
        if (entity.entity_id.startsWith("binary_sensor.")) {
          const state = this._states[entity.entity_id];
          if (state) {
            const attrs = state.attributes as { device_class?: string };
            if (attrs.device_class === "battery") continue;
          }
        }

        // A disabled main never mounts, so its claim would hide the sensor.
        // disableBatteryMapping still claims: it exists to hide a bogus battery.
        const mapping = mappingOf?.(entity.entity_id);
        if (mapping?.disabled) continue;

        const batteryEntityId = this.findBatteryEntityForDevice(
          entity.device_id,
        );
        if (mapping?.batteryEntity && mapping.batteryEntity !== batteryEntityId)
          continue;
        if (batteryEntityId && batteryEntityId !== entity.entity_id) {
          // Only mark if not already marked (first entity wins)
          if (!this._usedBatteryEntities.has(batteryEntityId)) {
            this._usedBatteryEntities.add(batteryEntityId);
          }
        }
      }
    }
  }

  /**
   * The first already-matched entity the given matcher tests true for.
   * Server mode pins the primary entity to the first include matcher with
   * this, independent of HA registry order (#301).
   */
  firstEntityMatching(matcher: HomeAssistantMatcher): string | undefined {
    const labels = this.registry.labels;
    for (const entity of values(this._entities)) {
      const device = this.registry.devices[entity.device_id];
      const deviceClass = this.filterDeviceClasses.get(entity.entity_id)?.value;
      const filterState = { attributes: { device_class: deviceClass } };
      if (testMatchers([matcher], device, entity, "any", filterState, labels)) {
        return entity.entity_id;
      }
    }
    return undefined;
  }

  // NO_STATE_YET when the missing class could decide the outcome.
  private rejectedWithoutClass(
    filter: HomeAssistantFilter,
    entity: HomeAssistantEntityRegistry,
    device: HomeAssistantDeviceRegistry,
  ): EntityCheckVerdict | undefined {
    const undecided = { reason: "failed", detail: NO_STATE_YET } as const;
    const rules = [...filter.include, ...filter.exclude].filter(
      ({ value }) => value != null,
    );
    // a regex across all fields can test any class, not just listed ones
    if (
      rules.some(({ type }) => type === HomeAssistantMatcherType.AnyFieldRegex)
    ) {
      return undecided;
    }
    // unlisted classes behave like no class for every exact class rule
    const classes = rules
      .filter(({ type }) => type === HomeAssistantMatcherType.DeviceClass)
      .map(({ value }) => value);
    const verdicts = [undefined, ...classes].map((device_class) =>
      this.rejectedBy(filter, entity, device, { attributes: { device_class } }),
    );
    const [first] = verdicts;
    return verdicts.every((v) => !v === !first) ? first : undecided;
  }

  private rejectedBy(
    filter: HomeAssistantFilter,
    entity: HomeAssistantEntityRegistry,
    device: HomeAssistantDeviceRegistry,
    entityState?: Pick<HomeAssistantEntityState, "attributes">,
  ): EntityCheckVerdict | undefined {
    const labels = this.registry.labels;
    if (
      filter.include.length > 0 &&
      !testMatchers(
        filter.include,
        device,
        entity,
        filter.includeMode,
        entityState,
        labels,
      )
    ) {
      return { reason: "not_included" };
    }
    const rule = filter.exclude.find((matcher) =>
      testMatchers([matcher], device, entity, "any", entityState, labels),
    );
    return rule && { reason: "excluded", rule };
  }
}

function hashAreaId(areaId: string): number {
  let hash = 0;
  for (let i = 0; i < areaId.length; i++) {
    const char = areaId.charCodeAt(i);
    hash = (hash << 5) - hash + char;
    hash |= 0;
  }
  return Math.abs(hash);
}
