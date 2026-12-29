import type {
  ClimateDeviceAttributes,
  EntityMappingConfig,
  HomeAssistantEntityState,
  HumidiferDeviceAttributes,
  VacuumDeviceAttributes,
} from "@home-assistant-matter-hub/common";
import type { Logger } from "@matter/general";
import { climateHasHumidity } from "../../matter/endpoints/legacy/climate/index.js";
import { batteryFromAttribute } from "../../matter/endpoints/legacy/create-legacy-endpoint-type.js";
import { humidifierHasHumidity } from "../../matter/endpoints/legacy/humidifier/index.js";
import { lightShape } from "../../matter/endpoints/legacy/light/index.js";
import {
  parseVacuumRooms,
  toAreaId,
} from "../../matter/endpoints/legacy/vacuum/utils/parse-vacuum-rooms.js";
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

// A vacuum picks its ServiceArea areas once from the room attributes. One
// mounted while unavailable gets the single Home area and keeps it. null =
// no rooms in the attributes, where injected Roborock/Valetudo rooms never are.
function vacuumAreaIds(
  state: HomeAssistantEntityState | undefined,
): string | null {
  if (!state || state.state === "unavailable" || state.state === "unknown") {
    return null;
  }
  const ids = parseVacuumRooms(
    (state.attributes ?? {}) as VacuumDeviceAttributes,
  )
    .map((room) => toAreaId(room.id))
    .sort((a, b) => a - b);
  return ids.length > 0 ? JSON.stringify(ids) : null;
}

function parseTuple(fingerprint: string): unknown[] {
  try {
    const parsed = JSON.parse(fingerprint);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return [fingerprint];
  }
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
  // fan entityId -> as-built capability element of its fingerprint (#515)
  private readonly fanCaps = new Map<string, string | null>();
  // entityId -> as-built shape rank, null = built with nothing to rank
  private readonly shapeRanks = new Map<string, number | null>();
  // vacuum entityId -> as-built area id element, null = built without rooms
  private readonly vacuumAreas = new Map<string, string | null>();
  // endpoints whose fingerprint has no battery, they may gain the attribute
  private readonly withoutBattery = new Set<string>();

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

  // the auto-resolved battery is part of the endpoint shape, so a sensor
  // that appears later must change the fingerprint and rebuild. true stands for
  // the entity's own battery attribute (#604). JSON tuple so mapping text can
  // never collide with a battery marker.
  computeFingerprint(
    mapping: EntityMappingConfig | undefined,
    entityId?: string,
  ): string {
    const state = entityId ? this.registry.initialState(entityId) : undefined;
    const battery = entityId
      ? this.registry.batteryFingerprintFor(entityId, mapping) ||
        this.ownBattery(mapping, entityId, state)
      : "";
    const tuple: unknown[] = [mapping ?? null, battery || null];
    // fans, vacuums and ranked shapes carry a third capability element (#515)
    if (entityId?.startsWith("fan.")) {
      tuple.push(fanCapabilities(state));
    } else if (entityId && RANKED.test(entityId)) {
      tuple.push(shapeRank(entityId, mapping, state));
    } else if (entityId?.startsWith("vacuum.")) {
      tuple.push(vacuumAreaIds(state));
    }
    const companions = entityId ? this.companions(mapping, entityId) : null;
    if (companions?.some((id) => id != null)) tuple.push(companions);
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
    // #515: unknown live capabilities (unavailable snapshot, integrations
    // stripping attributes) must not rebuild the fan, keep the stored element.
    // Same for a vacuum whose rooms are gone for now.
    if (
      (entityId.startsWith("fan.") || entityId.startsWith("vacuum.")) &&
      storedFingerprint
    ) {
      const live = parseTuple(fingerprint);
      const stored = parseTuple(storedFingerprint);
      const state = this.registry.initialState(entityId)?.state;
      if ((live[2] == null || isSentinelState(state)) && stored.length > 2) {
        live[2] = stored[2];
        fingerprint = JSON.stringify(live);
      }
    }
    // a light only rebuilds to a richer shape, a group whose members dropped
    // out or an unavailable flap keeps the endpoint it has. A null stored
    // rank was built from no color modes, an on/off light. Humidity the same.
    if (RANKED.test(entityId) && storedFingerprint) {
      const live = parseTuple(fingerprint);
      const stored = parseTuple(storedFingerprint);
      const built = typeof stored[2] === "number" ? stored[2] : 0;
      if (
        stored.length > 2 &&
        (typeof live[2] !== "number" || live[2] <= built)
      ) {
        live[2] = stored[2];
        fingerprint = JSON.stringify(live);
      }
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

  // The stored fingerprint must reflect what the endpoint actually maps: a
  // battery resolved while it was built without one (sensor outage during a
  // forced rebuild) would otherwise never trigger the catch-up.
  fingerprintAsBuilt(
    mapping: EntityMappingConfig | undefined,
    entityId: string,
    mappedEntityIds: readonly string[] | undefined,
  ): string {
    const fingerprint = this.computeFingerprint(mapping, entityId);
    const battery = fingerprintBattery(fingerprint);
    if (battery == null) return fingerprint;
    if ((mappedEntityIds ?? []).includes(battery)) return fingerprint;
    const parsed = parseTuple(fingerprint);
    parsed[1] = null;
    return JSON.stringify(parsed);
  }

  rebuildCandidates(entries: Iterable<[string, string]>): void {
    this.candidates.clear();
    this.fanCaps.clear();
    this.shapeRanks.clear();
    this.vacuumAreas.clear();
    this.withoutBattery.clear();
    for (const [entityId, fingerprint] of entries) {
      // track the as-built capability element of every fan endpoint (#515)
      if (entityId.startsWith("fan.")) {
        const tuple = parseTuple(fingerprint);
        this.fanCaps.set(
          entityId,
          tuple.length > 2 && typeof tuple[2] === "string" ? tuple[2] : null,
        );
      }
      if (RANKED.test(entityId)) {
        const tuple = parseTuple(fingerprint);
        this.shapeRanks.set(
          entityId,
          typeof tuple[2] === "number" ? tuple[2] : null,
        );
      }
      if (entityId.startsWith("vacuum.")) {
        const tuple = parseTuple(fingerprint);
        this.vacuumAreas.set(
          entityId,
          typeof tuple[2] === "string" ? tuple[2] : null,
        );
      }
      if (parseTuple(fingerprint)[1] == null) this.withoutBattery.add(entityId);
      if (fingerprintBattery(fingerprint) != null) continue;
      if (!this.eligible(entityId)) continue;
      const deviceId = this.registry.entity(entityId)?.device_id;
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

  // battery-less auto-map endpoints watch their device's sensors, an
  // unresolved battery is not mapped so it would never arrive otherwise
  candidateSensorIds(): string[] {
    if (this.candidates.size === 0) return [];
    const ids: string[] = [];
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
    // a stop mid-flight leaves queued batches behind, never schedule on a
    // stopped manager
    if (!observing()) return;
    // the running refresh may have read its snapshot before this state (#604)
    if (this.retryScheduled) {
      this.again = () => this.maybeRetry(states, null, observing, refresh);
      return;
    }
    if (
      this.candidates.size === 0 &&
      this.fanCaps.size === 0 &&
      this.shapeRanks.size === 0 &&
      this.vacuumAreas.size === 0 &&
      this.withoutBattery.size === 0
    ) {
      return;
    }
    for (const id of changed ?? Object.keys(states)) {
      if (changed === null && this.tried.has(states[id])) continue;
      if (
        this.withoutBattery.has(id) &&
        this.ownBattery(this.getMapping(id), id, states[id])
      ) {
        this.withoutBattery.delete(id);
        this.scheduleRefresh(
          `Battery attribute appeared for ${id}, rebuilding`,
          states[id],
          refresh,
        );
        return;
      }
      // #515: a fan that gained or changed speed/direction capabilities after
      // the endpoint was built keeps its stale plug shape until a refresh.
      if (id.startsWith("fan.")) {
        const stored = this.fanCaps.get(id);
        if (stored === undefined) continue;
        const live = fanCapabilities(states[id]);
        if (live == null || live === stored) continue;
        // no compare against a placeholder
        if (isSentinelState(states[id]?.state)) continue;
        this.fanCaps.set(id, live);
        this.scheduleRefresh(
          `Fan capabilities changed for ${id}, rebuilding`,
          states[id],
          refresh,
        );
        return;
      }
      if (RANKED.test(id)) {
        const stored = this.shapeRanks.get(id);
        if (stored === undefined) continue;
        const live = shapeRank(id, this.getMapping(id), states[id]);
        if (live == null || live <= (stored ?? 0)) continue;
        this.shapeRanks.set(id, live);
        this.scheduleRefresh(
          `${id.startsWith("light.") ? "Light color modes grew" : "Humidity appeared"} for ${id}, rebuilding`,
          states[id],
          refresh,
        );
        return;
      }
      if (id.startsWith("vacuum.")) {
        const stored = this.vacuumAreas.get(id);
        if (stored === undefined) continue;
        const live = vacuumAreaIds(states[id]);
        if (live == null || live === stored) continue;
        this.vacuumAreas.set(id, live);
        this.scheduleRefresh(
          `Vacuum rooms changed for ${id}, rebuilding`,
          states[id],
          refresh,
        );
        return;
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

  private scheduleRefresh(
    reason: string,
    state: HomeAssistantEntityState | undefined,
    refresh: () => Promise<void>,
  ): void {
    this.retryScheduled = true;
    if (state) this.tried.add(state);
    this.log.info(reason);
    // flag stays set until the refresh completes, no concurrent reconcile
    this.retryTimer = setTimeout(() => {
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
          const again = this.again;
          this.again = undefined;
          again?.();
        });
    }, 0);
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
