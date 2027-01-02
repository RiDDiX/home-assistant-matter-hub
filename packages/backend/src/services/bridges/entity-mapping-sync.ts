import {
  type ClimateDeviceAttributes,
  type EntityMappingConfig,
  type HomeAssistantEntityState,
  type HumidiferDeviceAttributes,
  type VacuumDeviceAttributes,
  VacuumState,
} from "@home-assistant-matter-hub/common";
import type { Logger } from "@matter/general";
import { getMappedEntityIds } from "../../matter/endpoints/entity-endpoint.js";
import { climateHasHumidity } from "../../matter/endpoints/legacy/climate/index.js";
import { batteryFromAttribute } from "../../matter/endpoints/legacy/create-legacy-endpoint-type.js";
import { humidifierHasHumidity } from "../../matter/endpoints/legacy/humidifier/index.js";
import { lightShape } from "../../matter/endpoints/legacy/light/index.js";
import type { VacuumEffectiveConfig } from "../../matter/endpoints/legacy/vacuum/behaviors/vacuum-service-area-server.js";
import {
  hasRoomAttributes,
  parseVacuumRooms,
  toAreaId,
  toRoomsAttribute,
} from "../../matter/endpoints/legacy/vacuum/utils/parse-vacuum-rooms.js";
import { resolveVacuumJobMapping } from "../../matter/endpoints/legacy/vacuum/utils/resolve-vacuum-job-mapping.js";
import { isSentinelState } from "../../utils/sentinel-state.js";
import type { HomeAssistantStates } from "../home-assistant/home-assistant-registry.js";
import { type BridgeRegistry, fingerprintBattery } from "./bridge-registry.js";

// #515: a fan's device type and FanControl features are frozen at endpoint
// creation. Speed or direction gained later (LocalTuya configured after the
// bridge started) must change the fingerprint so the endpoint rebuilds.
// An unavailable fan still carries them and is built from them (#604).
// null = no capabilities in the attributes, the caller keeps the stored value.
function fanCapabilities(
  state: HomeAssistantEntityState | undefined,
): string | null {
  const attributes = (state?.attributes ?? {}) as Record<string, unknown>;
  if (attributes.supported_features == null) return null;
  const presets = Array.isArray(attributes.preset_modes)
    ? [...attributes.preset_modes].sort()
    : [];
  return JSON.stringify([attributes.supported_features, presets]);
}

// Picked once from the attributes, whatever the state, and only rebuilt to a
// higher rank. A light ranks its supported_color_modes, a climate or humidifier
// its humidity cluster: current_humidity is missing while unavailable (#604).
const RANKED = /^(light|climate|humidifier)\./;

// null = nothing to rank.
function shapeRank(
  entityId: string,
  mapping: EntityMappingConfig | undefined,
  state: HomeAssistantEntityState | undefined,
): number | null {
  const attributes = state?.attributes;
  if (!attributes) return null;
  const type = mapping?.matterDeviceType;
  if (entityId.startsWith("climate.")) {
    if (type && type !== "thermostat") return null;
    return climateHasHumidity(attributes as ClimateDeviceAttributes) ? 1 : 0;
  }
  if (entityId.startsWith("humidifier.")) {
    if (type && type !== "humidifier_dehumidifier") return null;
    return humidifierHasHumidity(attributes as HumidiferDeviceAttributes)
      ? 1
      : 0;
  }
  const modes = (attributes as Record<string, unknown>).supported_color_modes;
  return Array.isArray(modes) ? lightShape(modes).rank : null;
}

// A vacuum picks its ServiceArea areas once from the rooms, so they are part of
// the shape. The names are only when nothing relabels them in place (#501).
// null = no rooms.
function roomKey(
  attributes: VacuumDeviceAttributes,
  names: boolean,
): string | null {
  const rooms = parseVacuumRooms(attributes)
    .map((room) => [toAreaId(room.id), room.name] as const)
    .sort(([a], [b]) => a - b);
  if (rooms.length === 0) return null;
  return JSON.stringify(names ? rooms : rooms.map(([id]) => id));
}

// HA areas, custom areas or room buttons replace the rooms, none are waited for.
const ROOMS_REPLACED = "replaced";

// Mapping and shape of what an endpoint was built from. The capability is the
// third fingerprint element, see capabilityOf.
type Capability = string | number | null;
type Shape = [battery: boolean, capability: Capability];

interface Part {
  owner: string;
  // stored fingerprint of the owner
  fingerprint: string;
  mapping: () => EntityMappingConfig | undefined;
  // null = left out of a composed device, Home Assistant had no state for it
  built: Shape | null;
}

type StateOf = (entityId: string) => HomeAssistantEntityState | undefined;

const HAS_CAPABILITY = /^(light|climate|humidifier|fan|vacuum)\./;

// What the endpoint should carry, given what it was built with. Attributes that
// are gone for now never take anything away.
function wantedCapability(
  entityId: string,
  built: Capability,
  live: Capability,
  state: string | undefined,
  resting: () => boolean,
): Capability {
  if (live == null || live === built) return built;
  // A light only rebuilds to a richer shape, a group whose members dropped out
  // or an unavailable flap keeps the endpoint it has. A null rank was built
  // from no color modes, an on/off light. Humidity the same.
  if (RANKED.test(entityId)) {
    return Number(live) > Number(built ?? 0) ? live : built;
  }
  if (isSentinelState(state) || built === ROOMS_REPLACED) return built;
  // changed rooms wait for the vacuum to rest, one without any gets them now
  if (entityId.startsWith("vacuum.") && built != null && !resting()) {
    return built;
  }
  return live;
}

function wantedShape(
  entityId: string,
  built: Shape | null,
  live: Shape | null,
  state: string | undefined,
  resting: () => boolean,
): Shape | null {
  if (!built || !live) return live ?? built;
  return [
    built[0] || live[0],
    wantedCapability(entityId, built[1], live[1], state, resting),
  ];
}

function rebuildReason(
  { owner, built }: Part,
  entityId: string,
  [battery]: Shape,
): string {
  if (!built) return `State of ${entityId} appeared for ${owner}`;
  if (battery && !built[0]) return `Battery attribute appeared for ${entityId}`;
  if (entityId.startsWith("fan.")) {
    return `Fan capabilities changed for ${entityId}`;
  }
  if (entityId.startsWith("vacuum.")) {
    return `Vacuum rooms changed for ${entityId}`;
  }
  if (/^(binary_)?sensor\./.test(entityId)) {
    return `Device class changed for ${entityId}`;
  }
  return entityId.startsWith("light.")
    ? `Light color modes grew for ${entityId}`
    : `Humidity appeared for ${entityId}`;
}

// States that arrive one by one share a refresh, it compares every endpoint.
const REFRESH_SPACING_MS = 5_000;
// After a vacuum had no rooms to give. Some robots never have any.
const ASK_AGAIN_MS = 5 * 60_000;

function parseTuple(fingerprint: string): unknown[] {
  try {
    const parsed = JSON.parse(fingerprint);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return [fingerprint];
  }
}

// Shapes of the grouped entities, always the last element.
function groupedShapes(
  fingerprint: string | undefined,
): Record<string, Shape | null> | undefined {
  const last = parseTuple(fingerprint ?? "")
    .slice(1)
    .at(-1);
  return (last as { grouped?: Record<string, Shape | null> } | null)?.grouped;
}

// Log text for a rebuild. The mapping element can carry meter serials, so it
// is never printed, only flagged. "" for a legacy fingerprint.
export function fingerprintChange(
  stored: string | undefined,
  current: string | undefined,
): string {
  const before = parseTuple(stored ?? "");
  const after = parseTuple(current ?? "");
  if (before.length < 2 || after.length < 2) return "";
  const edited = JSON.stringify(before[0]) !== JSON.stringify(after[0]);
  return `stored ${JSON.stringify(before.slice(1))}, now ${JSON.stringify(after.slice(1))}${edited ? ", mapping edited" : ""}`;
}

// Mapping fingerprints and the battery auto-map catch-up (#450), shared by
// the aggregator and the server mode endpoint manager. Both carried this
// twice and every fix had to land in each copy.
export class EntityMappingSync {
  private retryScheduled = false;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  // the check a scheduled refresh held back, runs once that refresh is done
  private again: (() => void) | undefined;
  // States that already led to a refresh. A full check never repeats one, or an
  // endpoint the refresh leaves as it is would refresh forever.
  private readonly tried = new WeakSet<HomeAssistantEntityState>();
  // deviceId -> primary entityId of endpoints that auto-map but carry no
  // battery, bounds the per-state-batch check to a map hit
  private readonly candidates = new Map<string, string>();
  // every entity an endpoint was built from, with its as-built shape
  private readonly parts = new Map<string, Part[]>();
  // entity -> parts to check when it changes: the Valetudo sensor and the job
  // sensor of a vacuum, and a vacuum its group waits for
  private readonly wakes = new Map<string, Set<string>>();
  // vacuum -> when to ask for its rooms again
  private readonly nextAsk = new Map<string, number>();
  // job sensor of a vacuum -> last state it had, whatever outage came after
  private readonly jobs = new Map<string, string>();
  // entity -> mapped entities Home Assistant did not have at the last refresh
  private readonly missing = new Map<string, string[]>();
  // what the last batch brought, for an answer that arrives later
  private states: HomeAssistantStates = {};
  private lastRefresh = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly registry: BridgeRegistry,
    private readonly getMapping: (
      entityId: string,
    ) => EntityMappingConfig | undefined,
    private readonly log: Logger,
    // server mode builds every entity flat (#301)
    private readonly composes = true,
  ) {}

  // Only endpoints the auto-mapping applies to belong in the candidates: a
  // manual or disabled mapping, or the battery sensor's own endpoint, must
  // not claim the slot (last writer would win) and stall the recovery.
  eligible(entityId: string): boolean {
    const mapping = this.getMapping(entityId);
    if (mapping?.batteryEntity || mapping?.disableBatteryMapping) return false;
    if (entityId.startsWith("binary_sensor.")) return false;
    if (
      entityId.startsWith("sensor.") &&
      (this.registry.initialState(entityId)?.attributes?.device_class ===
        "battery" ||
        this.registry.isTemperatureCompanionSharingBattery(entityId))
    ) {
      return false;
    }
    return (
      entityId.startsWith("vacuum.") ||
      !!this.registry.isAutoBatteryMappingEnabled?.()
    );
  }

  // The endpoint takes its battery from the entity's own attribute. An
  // auto-mapped sensor wins, a binary sensor's is not in the fingerprint.
  private ownBattery(
    mapping: EntityMappingConfig | undefined,
    entityId: string,
    state: HomeAssistantEntityState | undefined,
  ): boolean {
    if (!batteryFromAttribute(entityId, mapping, state?.attributes)) {
      return false;
    }
    const deviceId = this.registry.entity(entityId)?.device_id;
    if (!deviceId || !this.registry.isAutoBatteryMappingEnabled?.())
      return true;
    const sensor = this.registry.findBatteryEntityForDevice(deviceId);
    return !sensor || sensor === entityId;
  }

  // Rooms of a vacuum. Without room attributes it takes the segments of its
  // Valetudo sensor or what the Roborock integration answered.
  private vacuumRooms(
    entityId: string,
    mapping: EntityMappingConfig | undefined,
    state: HomeAssistantEntityState,
  ): string | null {
    if (
      mapping?.customServiceAreas?.length ||
      mapping?.roomEntities?.length ||
      this.registry.knownCleanAreaRooms(entityId)?.length
    ) {
      return ROOMS_REPLACED;
    }
    if (isSentinelState(state.state)) return null;
    const attributes = (state.attributes ?? {}) as VacuumDeviceAttributes;
    if (hasRoomAttributes(attributes)) {
      return roomKey(attributes, !!mapping?.vacuumRoomSwitches);
    }
    const deviceId = this.registry.entity(entityId)?.device_id;
    let rooms = deviceId ? this.registry.valetudoSegments(deviceId).rooms : [];
    if (rooms.length === 0) rooms = this.registry.knownRoborockRooms(entityId);
    return roomKey({ ...attributes, rooms: toRoomsAttribute(rooms) }, true);
  }

  // A job goes on while the vacuum recharges in its dock, also when its sensor
  // comes back later than the vacuum.
  private resting(entityId: string, stateOf: StateOf): boolean {
    const state = stateOf(entityId)?.state;
    if (state !== VacuumState.docked && state !== VacuumState.idle) {
      return false;
    }
    const sensor = this.jobSensor(entityId);
    const job = sensor && stateOf(sensor)?.state;
    return (isSentinelState(job) ? this.jobs.get(sensor ?? "") : job) !== "on";
  }

  private jobSensor(entityId: string): string | undefined {
    const mapping = this.getMapping(entityId);
    return resolveVacuumJobMapping(this.registry, entityId, mapping)
      ?.cleaningJobEntity;
  }

  // A rebuild ends the job of a vacuum in the group, and in an outage it takes
  // the rooms away. Changes of the grouped entities wait for that, the primary
  // has its own rules. Without a state for the primary nothing can be built.
  private groupHeld(
    owner: string,
    fingerprint: string,
    stateOf: StateOf,
  ): boolean {
    if (!stateOf(owner)) return true;
    const own: Shape = [false, parseTuple(fingerprint)[2] as Capability];
    return Object.entries({
      ...groupedShapes(fingerprint),
      [owner]: own,
    }).some(([id, built]) => {
      if (!id.startsWith("vacuum.")) return false;
      const state = stateOf(id)?.state;
      // left out of the device or gone from Home Assistant
      if (!built || state == null) return false;
      return isSentinelState(state)
        ? built[1] != null
        : !this.resting(id, stateOf);
    });
  }

  // null = nothing known, undefined = this domain has none
  private capabilityOf(
    entityId: string,
    mapping: EntityMappingConfig | undefined,
    state: HomeAssistantEntityState | undefined,
  ): Capability | undefined {
    if (!HAS_CAPABILITY.test(entityId)) return undefined;
    if (!state) return null;
    if (entityId.startsWith("fan.")) return fanCapabilities(state);
    if (entityId.startsWith("vacuum.")) {
      return this.vacuumRooms(entityId, mapping, state);
    }
    return shapeRank(entityId, mapping, state);
  }

  // Grouped entities of a user composed device.
  private groupedMappings(
    entityId: string,
    mapping: EntityMappingConfig | undefined,
  ): EntityMappingConfig[] {
    if (!this.composes || !this.registry.isAutoComposedDevicesEnabled?.()) {
      return [];
    }
    // the first one counts when an entity is listed twice
    return (mapping?.composedEntities ?? []).filter(
      ({ entityId: id }, index, all) =>
        id &&
        id !== entityId &&
        all.findIndex((s) => s.entityId === id) === index,
    );
  }

  private groupedShape(
    mapping: EntityMappingConfig,
    state: HomeAssistantEntityState | undefined,
  ): Shape | null {
    if (!state) return null;
    const { entityId } = mapping;
    const attributes = state.attributes ?? {};
    let capability: Capability | undefined;
    if (entityId.startsWith("vacuum.")) {
      // only the primary gets the rooms HAMH resolves
      capability = isSentinelState(state.state)
        ? null
        : roomKey(attributes as VacuumDeviceAttributes, false);
    } else if (/^(binary_)?sensor\./.test(entityId)) {
      // picks the Matter type, without one a sensor is left out
      const { device_class } = attributes as { device_class?: string };
      capability = mapping.matterDeviceType ? null : device_class;
    } else {
      capability = this.capabilityOf(entityId, mapping, state);
    }
    return [
      batteryFromAttribute(entityId, mapping, state.attributes),
      capability ?? null,
    ];
  }

  // the auto-resolved battery is part of the endpoint shape, so a sensor
  // that appears later must change the fingerprint and rebuild. true stands for
  // the entity's own battery attribute (#604). JSON tuple so mapping text can
  // never collide with a battery marker.
  computeFingerprint(
    mapping: EntityMappingConfig | undefined,
    entityId?: string,
    groupedStates?: ReadonlyMap<string, HomeAssistantEntityState>,
  ): string {
    const state = entityId ? this.registry.initialState(entityId) : undefined;
    const battery = entityId
      ? this.registry.batteryFingerprintFor(entityId, mapping) ||
        this.ownBattery(mapping, entityId, state)
      : "";
    const tuple: unknown[] = [mapping ?? null, battery || null];
    if (!entityId) return JSON.stringify(tuple);
    // fans, vacuums and ranked shapes carry a third capability element (#515)
    const capability = this.capabilityOf(entityId, mapping, state);
    if (capability !== undefined) tuple.push(capability);
    const companions = this.companions(mapping, entityId);
    if (companions?.some((id) => id != null)) tuple.push(companions);
    // a device grouped by the user has no companions
    const grouped = this.groupedMappings(entityId, mapping);
    if (grouped.length > 0) {
      const states =
        groupedStates ??
        new Map(
          grouped.map(({ entityId: id }) => [
            id,
            this.registry.initialStateIncludingUnfiltered(id),
          ]),
        );
      tuple.push({
        grouped: Object.fromEntries(
          grouped.map((sub) => [
            sub.entityId,
            this.groupedShape(sub, states.get(sub.entityId)),
          ]),
        ),
      });
    }
    return JSON.stringify(tuple);
  }

  // #505: composed children are part of the endpoint shape. A mapped
  // measurement with no state has no child until its payload arrives.
  private companions(
    mapping: EntityMappingConfig | undefined,
    entityId: string,
  ): (string | null)[] | null {
    const r = this.registry;
    if (!this.composes || !r.isAutoComposedDevicesEnabled?.()) return null;
    if (entityId.startsWith("sensor.")) {
      const companions = r.composedTemperatureCompanions(entityId);
      return companions
        ? [companions.humidityEntityId, companions.pressureEntityId].map(
            (id) => (id && r.initialStateIncludingUnfiltered(id) ? id : null),
          )
        : null;
    }
    const deviceId = r.entity(entityId)?.device_id;
    if (
      !deviceId ||
      !entityId.startsWith("fan.") ||
      !!mapping?.composedEntities?.length ||
      (mapping?.matterDeviceType ?? "fan") !== "air_purifier"
    ) {
      return null;
    }
    return [
      mapping?.temperatureEntity || r.findTemperatureEntityForDevice(deviceId),
      mapping?.humidityEntity || r.findHumidityEntityForDevice(deviceId),
    ].map((id) => (id && id !== entityId ? id : null));
  }

  // A mapped sensor whose state is missing right now (HA restart) still
  // belongs to the endpoint while it exists on the same device, enabled.
  private stillOnDevice(id: string, deviceId: string | undefined): boolean {
    const entity = this.registry.fullEntities[id];
    return (
      !!deviceId && entity?.device_id === deviceId && entity.disabled_by == null
    );
  }

  // Live fingerprint for reconcile compares: when the resolver finds nothing
  // right now but the stored fingerprint maps a sensor that still exists on
  // the SAME device, keep it. An unavailable snapshot (HA restart) must not
  // strip the mapping and rebuild the endpoint battery-less.
  compareFingerprint(
    mapping: EntityMappingConfig | undefined,
    entityId: string,
    storedFingerprint: string | undefined,
  ): string {
    let fingerprint = this.computeFingerprint(mapping, entityId);
    // a battery attribute that is gone for now keeps the cluster it built
    if (storedFingerprint && parseTuple(storedFingerprint)[1] === true) {
      const live = parseTuple(fingerprint);
      live[1] ??= true;
      fingerprint = JSON.stringify(live);
    }
    const stateOf: StateOf = (id) =>
      this.registry.initialStateIncludingUnfiltered(id);
    // unknown live capabilities (unavailable snapshot, integrations stripping
    // attributes) must not rebuild the endpoint, see wantedCapability
    if (storedFingerprint && HAS_CAPABILITY.test(entityId)) {
      const live = parseTuple(fingerprint);
      const stored = parseTuple(storedFingerprint);
      if (stored.length > 2) {
        live[2] = wantedCapability(
          entityId,
          stored[2] as Capability,
          live[2] as Capability,
          this.registry.initialState(entityId)?.state,
          () => this.resting(entityId, stateOf),
        );
        fingerprint = JSON.stringify(live);
      }
    }
    const builtGroup = groupedShapes(storedFingerprint);
    const liveGroup = groupedShapes(fingerprint);
    if (storedFingerprint && builtGroup && liveGroup) {
      const live = parseTuple(fingerprint);
      live[live.length - 1] = {
        grouped: this.groupHeld(entityId, storedFingerprint, stateOf)
          ? builtGroup
          : Object.fromEntries(
              Object.entries(liveGroup).map(([id, shape]) => [
                id,
                wantedShape(
                  id,
                  builtGroup[id] ?? null,
                  shape,
                  stateOf(id)?.state,
                  () => this.resting(id, stateOf),
                ),
              ]),
            ),
      };
      fingerprint = JSON.stringify(live);
    }
    const deviceId = this.registry.entity(entityId)?.device_id;
    // #505: keep children through a temporary missing state. For temperature
    // sensors the registry still checks the current mapping and ownership.
    const isFan = entityId.startsWith("fan.");
    const at = isFan ? 3 : 2;
    const storedCompanions = storedFingerprint
      ? parseTuple(storedFingerprint)[at]
      : undefined;
    const slots = Array.isArray(storedCompanions)
      ? this.companions(mapping, entityId)
      : null;
    if (Array.isArray(storedCompanions) && slots) {
      const grouped = isFan
        ? undefined
        : this.registry.composedTemperatureCompanions(entityId);
      const sources = [grouped?.humidityEntityId, grouped?.pressureEntityId];
      const kept = storedCompanions.map((id, i) => {
        if (typeof id !== "string") return slots[i];
        const keep = isFan
          ? this.stillOnDevice(id, deviceId)
          : slots[i] == null && id === sources[i];
        return keep ? id : slots[i];
      });
      if (kept.some((id) => id != null)) {
        const live = parseTuple(fingerprint);
        live[at] = kept;
        fingerprint = JSON.stringify(live);
      }
    }
    if (fingerprintBattery(fingerprint) != null || !storedFingerprint)
      return fingerprint;
    if (!this.eligible(entityId)) return fingerprint;
    const battery = fingerprintBattery(storedFingerprint);
    if (!battery || !this.stillOnDevice(battery, deviceId)) return fingerprint;
    const merged = parseTuple(fingerprint);
    merged[1] = battery;
    return JSON.stringify(merged);
  }

  // The stored fingerprint must reflect what the endpoint was actually built
  // from: a battery or room that arrived while it was being built would
  // otherwise never trigger the catch-up.
  fingerprintAsBuilt(
    mapping: EntityMappingConfig | undefined,
    entityId: string,
    endpoint: {
      mappedEntityIds?: readonly string[];
      vacuumEffective?: VacuumEffectiveConfig;
      composedStates?: ReadonlyMap<string, HomeAssistantEntityState>;
    },
  ): string {
    const { mappedEntityIds, vacuumEffective, composedStates } = endpoint;
    const fingerprint = this.computeFingerprint(
      mapping,
      entityId,
      composedStates,
    );
    const parsed = parseTuple(fingerprint);
    const battery = fingerprintBattery(fingerprint);
    if (battery != null && !mappedEntityIds?.includes(battery)) {
      parsed[1] = null;
    }
    if (vacuumEffective) {
      const { mapping: built, state } = vacuumEffective;
      const own = this.registry.initialState(entityId)?.attributes ?? {};
      parsed[2] =
        built?.cleanAreaRooms?.length ||
        built?.customServiceAreas?.length ||
        built?.roomEntities?.length
          ? ROOMS_REPLACED
          : roomKey(
              state.attributes as VacuumDeviceAttributes,
              !hasRoomAttributes(own as VacuumDeviceAttributes) ||
                !!built?.vacuumRoomSwitches,
            );
    }
    return JSON.stringify(parsed);
  }

  private addPart(entityId: string, part: Part): void {
    const parts = this.parts.get(entityId);
    if (parts) parts.push(part);
    else this.parts.set(entityId, [part]);
  }

  private noteJob(id: string, state: HomeAssistantEntityState | undefined) {
    if (state && !isSentinelState(state.state)) this.jobs.set(id, state.state);
  }

  private addWake(id: string, partIds: readonly string[]): void {
    this.wakes.set(id, new Set([...(this.wakes.get(id) ?? []), ...partIds]));
  }

  rebuildCandidates(entries: Iterable<[string, string]>): void {
    this.candidates.clear();
    this.parts.clear();
    this.wakes.clear();
    for (const [entityId, fingerprint] of entries) {
      const tuple = parseTuple(fingerprint);
      const deviceId = this.registry.entity(entityId)?.device_id;
      const capability = HAS_CAPABILITY.test(entityId)
        ? ((tuple[2] ?? null) as Capability)
        : null;
      this.addPart(entityId, {
        owner: entityId,
        fingerprint,
        mapping: () => this.getMapping(entityId),
        built: [tuple[1] != null, capability],
      });
      const grouped = groupedShapes(fingerprint);
      const ids = [entityId];
      if (grouped) {
        const mapping = this.getMapping(entityId);
        for (const sub of this.groupedMappings(entityId, mapping)) {
          ids.push(sub.entityId);
          this.addPart(sub.entityId, {
            owner: entityId,
            fingerprint,
            mapping: () => sub,
            built: grouped[sub.entityId] ?? null,
          });
        }
      }
      for (const vacuum of ids.filter((id) => id.startsWith("vacuum."))) {
        if (grouped) this.addWake(vacuum, ids);
        const job = this.jobSensor(vacuum);
        if (!job) continue;
        this.addWake(job, ids);
        if (this.jobs.has(job)) continue;
        this.noteJob(job, this.registry.initialStateIncludingUnfiltered(job));
      }
      if (
        entityId.startsWith("vacuum.") &&
        capability !== ROOMS_REPLACED &&
        deviceId
      ) {
        const { sensorId } = this.registry.valetudoSegments(deviceId);
        if (sensorId) this.addWake(sensorId, [entityId]);
      }
      if (fingerprintBattery(fingerprint) != null) continue;
      if (!this.eligible(entityId)) continue;
      if (!deviceId) continue;
      // a sibling sensor never displaces the vacuum or other primary
      const owner = this.candidates.get(deviceId);
      if (
        owner &&
        !owner.startsWith("sensor.") &&
        entityId.startsWith("sensor.")
      ) {
        continue;
      }
      this.candidates.set(deviceId, entityId);
    }
  }

  // A mapped entity that was removed or renamed takes its part off the device
  // and nothing else says so. Once per loss, not on every refresh.
  warnMissing(): void {
    for (const [entityId, parts] of this.parts) {
      const own = parts.find(({ owner }) => owner === entityId);
      // an endpoint in its removal grace has lost its own entity
      if (!own || !this.registry.entity(entityId)) continue;
      const mapping = own.mapping();
      const ids = [
        ...getMappedEntityIds(mapping),
        ...(mapping?.roomEntities ?? []),
        ...(mapping?.customServiceAreas ?? []).flatMap((a) => a.target || []),
      ];
      const missing = ids.filter(
        (id) =>
          !this.registry.fullEntities[id] &&
          // in the states first when it has no registry entry
          !this.registry.initialStateIncludingUnfiltered(id) &&
          // these have a warning of their own: the humidity source of a
          // temperature sensor and a grouped entity the build left out
          !(entityId.startsWith("sensor.") && id === mapping?.humidityEntity) &&
          groupedShapes(own.fingerprint)?.[id] !== null,
      );
      const named = this.missing.get(entityId);
      for (const id of new Set(missing)) {
        if (named?.includes(id)) continue;
        this.log.warn(
          `Mapped entity ${id} of ${entityId} does not exist in Home Assistant (removed or renamed?)`,
        );
      }
      this.missing.set(entityId, missing);
    }
  }

  // battery-less auto-map endpoints watch their device's sensors, an
  // unresolved battery is not mapped so it would never arrive otherwise. Same
  // for what a vacuum waits for.
  candidateSensorIds(): string[] {
    const ids = [...this.wakes.keys()];
    if (this.candidates.size === 0) return ids;
    for (const entity of Object.values(this.registry.fullEntities)) {
      if (!entity.device_id) continue;
      if (!this.candidates.has(entity.device_id)) continue;
      if (
        entity.entity_id.startsWith("sensor.") ||
        entity.entity_id.startsWith("binary_sensor.")
      ) {
        ids.push(entity.entity_id);
      }
    }
    return ids;
  }

  // An endpoint built while its battery sensor was unavailable stays
  // battery-less, because registry ticks only refresh on structural changes.
  // When a same-device sensor state arrives, re-resolve and rebuild once.
  maybeRetry(
    states: HomeAssistantStates,
    changed: ReadonlySet<string> | null,
    observing: () => boolean,
    refresh: () => Promise<void>,
  ): void {
    this.states = states;
    // ahead of every return, or an outage in between goes unnoticed
    for (const id of changed ?? Object.keys(states)) {
      if (this.wakes.has(id)) this.noteJob(id, states[id]);
      this.askForRooms(id, states[id], () =>
        this.maybeRetry(this.states, new Set([id]), observing, refresh),
      );
    }
    // a stop mid-flight leaves queued batches behind, never schedule on a
    // stopped manager
    if (!observing()) return;
    // the running refresh may have read its snapshot before this state (#604)
    if (this.retryScheduled) {
      this.again = () => this.maybeRetry(this.states, null, observing, refresh);
      return;
    }
    if (this.candidates.size === 0 && this.parts.size === 0) return;
    for (const id of changed ?? Object.keys(states)) {
      if (changed === null && this.tried.has(states[id])) continue;
      for (const partId of new Set([id, ...(this.wakes.get(id) ?? [])])) {
        for (const part of this.parts.get(partId) ?? []) {
          const wanted = this.wantedNow(partId, part, (key) => states[key]);
          if (!wanted) continue;
          const reason = rebuildReason(part, partId, wanted);
          part.built = wanted;
          this.scheduleRefresh(`${reason}, rebuilding`, states[id], refresh);
          return;
        }
      }
      if (!id.startsWith("sensor.") && !id.startsWith("binary_sensor."))
        continue;
      const deviceId = this.registry.fullEntities[id]?.device_id;
      if (!deviceId) continue;
      const entityId = this.candidates.get(deviceId);
      if (!entityId) continue;
      this.registry.forgetBatteryCacheForDevice(deviceId);
      const resolved = this.registry.batteryFingerprintFor(
        entityId,
        this.getMapping(entityId),
      );
      if (!resolved) continue;
      this.scheduleRefresh(
        `Battery sensor ${resolved} appeared for ${entityId}, rebuilding`,
        states[id],
        refresh,
      );
      return;
    }
  }

  // The shape the endpoint has to be rebuilt to, if any.
  private wantedNow(
    entityId: string,
    { owner, fingerprint, mapping, built }: Part,
    stateOf: StateOf,
  ): Shape | undefined {
    const state = stateOf(entityId);
    if (!state) return undefined;
    const live: Shape | null =
      owner === entityId
        ? [
            built?.[0] || this.ownBattery(mapping(), entityId, state),
            this.capabilityOf(entityId, mapping(), state) ?? null,
          ]
        : this.groupedShape(mapping() ?? { entityId }, state);
    const wanted = wantedShape(entityId, built, live, state.state, () =>
      this.resting(entityId, stateOf),
    );
    if (
      !wanted ||
      (wanted[0] === built?.[0] && wanted[1] === built[1]) ||
      (owner !== entityId && this.groupHeld(owner, fingerprint, stateOf))
    ) {
      return undefined;
    }
    return wanted;
  }

  // roborock.get_maps has no rooms until the integration is loaded and says
  // nothing when they change, so ask each time the vacuum comes back. The HA
  // areas only when Home Assistant did not answer.
  private askForRooms(
    entityId: string,
    state: HomeAssistantEntityState | undefined,
    retry: () => void,
  ): void {
    if (!state || !entityId.startsWith("vacuum.")) return;
    const areas = this.registry.knownCleanAreaRooms(entityId) === null;
    if (!areas && this.registry.entity(entityId)?.platform !== "roborock") {
      return;
    }
    if (isSentinelState(state.state)) {
      this.nextAsk.delete(entityId);
      return;
    }
    const part = this.parts.get(entityId)?.find((p) => p.owner === entityId);
    const attributes = (state.attributes ?? {}) as VacuumDeviceAttributes;
    if (
      !part ||
      part.built?.[1] === ROOMS_REPLACED ||
      performance.now() < (this.nextAsk.get(entityId) ?? 0) ||
      (!areas && hasRoomAttributes(attributes))
    ) {
      return;
    }
    this.nextAsk.set(entityId, Number.POSITIVE_INFINITY);
    const lookup: Promise<unknown[]> = areas
      ? this.registry.resolveCleanAreaRooms(
          entityId,
          attributes.supported_features ?? 0,
        )
      : this.registry.resolveRoborockRooms(entityId);
    void lookup.then((rooms) => {
      const known = this.registry.knownCleanAreaRooms(entityId);
      if (areas && known !== null && rooms.length === 0) {
        // no HA areas, so the rooms of the robot are next
        this.nextAsk.delete(entityId);
      } else if (rooms.length === 0) {
        if (this.nextAsk.has(entityId)) {
          this.nextAsk.set(entityId, performance.now() + ASK_AGAIN_MS);
        }
        return;
      }
      retry();
    });
  }

  private scheduleRefresh(
    reason: string,
    state: HomeAssistantEntityState | undefined,
    refresh: () => Promise<void>,
  ): void {
    this.retryScheduled = true;
    if (state) this.tried.add(state);
    this.log.info(reason);
    const wait = this.lastRefresh + REFRESH_SPACING_MS - performance.now();
    // flag stays set until the refresh completes, no concurrent reconcile
    this.retryTimer = setTimeout(
      () => {
        this.retryTimer = null;
        refresh()
          .catch((e) => {
            // The registry tick repeats a failed refresh and compares everything,
            // the grant is for a tick that already used up its retries.
            this.again = undefined;
            this.registry.grantRefreshRetries();
            this.log.warn("Mapping retry refresh failed:", e);
          })
          .finally(() => {
            this.retryScheduled = false;
            this.lastRefresh = performance.now();
            const again = this.again;
            this.again = undefined;
            again?.();
          });
      },
      Math.max(0, wait),
    );
  }

  cancelRetry(): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.retryScheduled = false;
    this.again = undefined;
  }

  get retryPending(): boolean {
    return this.retryScheduled;
  }
}
