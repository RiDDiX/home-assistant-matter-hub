import {
  type ComposedSubEntity,
  type CustomServiceArea,
  type EntityMappingConfig,
  type EntityMappingRequest,
  type FanWindPresets,
  fitsDeviceType,
} from "@home-assistant-matter-hub/common";
import { Logger } from "@matter/general";
import type { StorageContext, SupportedStorageTypes } from "@matter/main";
import { RvcCleanMode } from "@matter/main/clusters";
import { Service } from "../../core/ioc/service.js";
import type { AppStorage } from "./app-storage.js";

type StorageObjectType = { [key: string]: SupportedStorageTypes };

// The persisted shape: a mapping config plus an optional orphan tombstone.
// missingSince is the ISO time the mapping's entity first went absent from the
// FULL HA registry, aged out by the manual orphan cleanup (see orphan-cleanup.ts).
// It is a storage concern kept off EntityMappingConfig, so controllers and the
// mapping editor never read it; a setMapping edit rebuilds a clean config and
// drops it.
type StoredMapping = EntityMappingConfig & { missingSince?: string };

interface StoredMappings {
  version: number;
  mappings: Record<string, StoredMapping[]>;
}

// missingSince is an additive optional field: records serialise as opaque
// objects, so an old record without it loads with it undefined and a new record
// writes it inline. That round-trips both ways, so no version bump / migrate is
// required and CURRENT_VERSION stays 1 (mirrors entity-identity-storage).
const CURRENT_VERSION = 1;

// mark/clearMappingMissing are called for every mapping on every refresh pass,
// so their persist is debounced to coalesce a steady state into a single write.
// dispose flushes any pending write.
const PERSIST_DEBOUNCE_MS = 500;

const logger = Logger.get("EntityMappingStorage");

export class EntityMappingStorage extends Service {
  private storage!: StorageContext;
  private mappings: Map<string, Map<string, StoredMapping>> = new Map();
  private writes: Promise<unknown> = Promise.resolve();
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  // Only a change writes, so a file this build could not read stays on disk
  // until the user edits a mapping.
  private dirty = false;

  constructor(private readonly appStorage: AppStorage) {
    super("EntityMappingStorage");
  }

  protected override async initialize() {
    this.storage = this.appStorage.createContext("entity-mappings");
    await this.load();
  }

  override async dispose(): Promise<void> {
    await this.flush();
  }

  private async load(): Promise<void> {
    const stored = await this.storage.get<StorageObjectType>("data", {
      version: CURRENT_VERSION,
      mappings: {},
    } as unknown as StorageObjectType);

    if (!stored || Object.keys(stored).length === 0) {
      return;
    }

    const data = stored as unknown as StoredMappings;
    if (data.version < CURRENT_VERSION) {
      await this.migrate(data);
      return;
    }
    if (data.version > CURRENT_VERSION) {
      // A file written by a newer build. Starting empty would let the next
      // write persist an empty set over it.
      logger.warn(
        `Mapping file has unsupported version ${data.version}, reading the records that look readable`,
      );
    }

    for (const [bridgeId, configs] of Object.entries(data.mappings ?? {})) {
      const bridgeMap = new Map<string, StoredMapping>();
      for (const config of configs.filter(hasEntityId)) {
        bridgeMap.set(config.entityId, sanitizeLoaded(config));
      }
      this.mappings.set(bridgeId, bridgeMap);
    }
  }

  private async migrate(data: StoredMappings): Promise<void> {
    if (data.version < CURRENT_VERSION) {
      for (const [bridgeId, configs] of Object.entries(data.mappings)) {
        const bridgeMap = new Map<string, EntityMappingConfig>();
        for (const config of configs.filter(hasEntityId)) {
          bridgeMap.set(config.entityId, sanitizeLoaded(config));
        }
        this.mappings.set(bridgeId, bridgeMap);
      }
      await this.persist();
    }
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.writes.then(operation);
    this.writes = run.catch(() => {});
    return run;
  }

  private async persist(mappings = this.mappings): Promise<void> {
    // An immediate write also cancels a pending debounced one, so mark/clear
    // never re-writes what a setMapping just flushed.
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    const data: StoredMappings = {
      version: CURRENT_VERSION,
      mappings: Object.create(null),
    };

    for (const [bridgeId, bridgeMap] of mappings) {
      data.mappings[bridgeId] = Array.from(bridgeMap.values());
    }

    this.dirty = false;
    try {
      await this.storage.set("data", data as unknown as StorageObjectType);
    } catch (e) {
      this.dirty = true;
      throw e;
    }
  }

  private schedulePersist(): void {
    this.dirty = true;
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      // Still dirty on failure, the next change or dispose writes again.
      this.flush().catch((e) =>
        logger.warn("Failed to persist entity mappings:", e),
      );
    }, PERSIST_DEBOUNCE_MS);
  }

  // Flush any pending debounced write, used on dispose and by tests.
  async flush(): Promise<void> {
    await this.enqueue(async () => {
      if (this.dirty) await this.persist();
    });
  }

  getMappingsForBridge(bridgeId: string): EntityMappingConfig[] {
    const bridgeMap = this.mappings.get(bridgeId);
    return bridgeMap ? Array.from(bridgeMap.values()) : [];
  }

  getMapping(
    bridgeId: string,
    entityId: string,
  ): EntityMappingConfig | undefined {
    return this.mappings.get(bridgeId)?.get(entityId);
  }

  async setMapping(
    request: EntityMappingRequest,
  ): Promise<EntityMappingConfig> {
    return this.updateMappings(request.bridgeId, (map) =>
      this.applyMapping(request, map),
    );
  }

  async setMappings(bridgeId: string, requests: EntityMappingRequest[]) {
    const errors: Array<{ entityId: string; error: string }> = [];
    if (!requests.length) return errors;
    await this.updateMappings(bridgeId, (map) => {
      for (const request of requests) {
        try {
          this.applyMapping(request, map);
        } catch (e) {
          errors.push({
            entityId: request.entityId,
            error: e instanceof Error ? e.message : "Unknown error",
          });
        }
      }
    });
    return errors;
  }

  async restoreMappings(
    bridgeId: string,
    requests: EntityMappingRequest[],
    saveBridge: () => Promise<void>,
    beforeWrite?: () => Promise<void>,
  ): Promise<void> {
    const restored = new Map<string, StoredMapping>();
    for (const request of requests) this.applyMapping(request, restored);
    await beforeWrite?.();
    await this.updateMappings(
      bridgeId,
      (map) => {
        map.clear();
        for (const [id, config] of restored) map.set(id, config);
      },
      saveBridge,
    );
  }

  private updateMappings<T>(
    bridgeId: string,
    edit: (map: Map<string, StoredMapping>) => T,
    saveBridge?: () => Promise<void>,
  ): Promise<T> {
    return this.enqueue(async () => {
      const next = new Map(this.mappings);
      const previous = next.get(bridgeId);
      const map = new Map(previous);
      const result = edit(map);
      if ((!map.size && !previous?.size) || result === false) {
        await saveBridge?.();
        return result;
      }
      if (map.size) next.set(bridgeId, map);
      else next.delete(bridgeId);
      await this.persist(next);
      try {
        await saveBridge?.();
      } catch (error) {
        try {
          await this.persist();
        } catch (rollbackError) {
          throw new AggregateError(
            [error, rollbackError],
            "Bridge restore failed and its previous mappings could not be written back",
          );
        }
        throw error;
      }
      this.mappings = next;
      return result;
    });
  }

  private applyMapping(
    request: EntityMappingRequest,
    bridgeMap: Map<string, StoredMapping>,
  ): EntityMappingConfig {
    // Filter roomEntities to only include non-empty strings
    const roomEntities = request.roomEntities?.filter((e) => e?.trim()) || [];

    const pinLengths = sanitizePinLengths(
      request.lockPinMinLength,
      request.lockPinMaxLength,
    );

    const config: EntityMappingConfig = {
      entityId: request.entityId,
      matterDeviceType: sanitizeDeviceType(request).matterDeviceType,
      customName: request.customName?.trim() || undefined,
      customProductName: request.customProductName?.trim() || undefined,
      customVendorName: request.customVendorName?.trim() || undefined,
      customSerialNumber: request.customSerialNumber?.trim() || undefined,
      customVendorId: sanitizeVendorId(request.customVendorId),
      disabled: request.disabled,
      filterLifeEntity: request.filterLifeEntity?.trim() || undefined,
      cleaningModeEntity: request.cleaningModeEntity?.trim() || undefined,
      temperatureEntity: request.temperatureEntity?.trim() || undefined,
      humidityEntity: request.humidityEntity?.trim() || undefined,
      batteryEntity: request.batteryEntity?.trim() || undefined,
      faultEntity: request.faultEntity?.trim() || undefined,
      disableBatteryMapping: request.disableBatteryMapping || undefined,
      chargingStateEntity: request.chargingStateEntity?.trim() || undefined,
      readinessEntity: request.readinessEntity?.trim() || undefined,
      roomEntities: roomEntities.length > 0 ? roomEntities : undefined,
      disableLockPin: request.disableLockPin || undefined,
      lockWithoutPin: request.lockWithoutPin || undefined,
      doorPositionEntity: sanitizeDoorPositionEntity(
        request.entityId,
        request.doorPositionEntity,
      ),
      lockUsercodeService: request.lockUsercodeService?.trim() || undefined,
      lockUsercodeSlot: sanitizeUsercodeSlot(request.lockUsercodeSlot),
      lockPinMinLength: pinLengths.min,
      lockPinMaxLength: pinLengths.max,
      powerEntity: request.powerEntity?.trim() || undefined,
      energyEntity: request.energyEntity?.trim() || undefined,
      meterSerialNumber: request.meterSerialNumber?.trim() || undefined,
      pointOfDelivery: request.pointOfDelivery?.trim() || undefined,
      voltageEntity: request.voltageEntity?.trim() || undefined,
      currentEntity: request.currentEntity?.trim() || undefined,
      batteryPowerEntity: request.batteryPowerEntity?.trim() || undefined,
      batteryEnergyEntity: request.batteryEnergyEntity?.trim() || undefined,
      chargingSwitchEntity: request.chargingSwitchEntity?.trim() || undefined,
      currentLimitEntity: request.currentLimitEntity?.trim() || undefined,
      pressureEntity: request.pressureEntity?.trim() || undefined,
      suctionLevelEntity: request.suctionLevelEntity?.trim() || undefined,
      mopIntensityEntity: request.mopIntensityEntity?.trim() || undefined,
      customServiceAreas: sanitizeServiceAreas(request.customServiceAreas),
      customFanSpeedTags: sanitizeFanSpeedTags(
        request.customFanSpeedTags,
        request.entityId,
      ),
      fanWindPresets: sanitizeWindPresets(request.fanWindPresets),
      fanRestoreSpeedOnPowerOn: request.fanRestoreSpeedOnPowerOn || undefined,
      currentRoomEntity: request.currentRoomEntity?.trim() || undefined,
      cleanedAreaEntity: request.cleanedAreaEntity?.trim() || undefined,
      vacuumAscendingRoomOrder: request.vacuumAscendingRoomOrder || undefined,
      vacuumRoomSwitches: request.vacuumRoomSwitches || undefined,
      disableCustomAreaRoomModes:
        request.disableCustomAreaRoomModes || undefined,
      vacuumDirectModeChange: request.vacuumDirectModeChange || undefined,
      valetudoIdentifier: request.valetudoIdentifier?.trim() || undefined,
      coverSwapOpenClose: request.coverSwapOpenClose || undefined,
      coverOpenCloseAsPosition: request.coverOpenCloseAsPosition || undefined,
      coverExposeAsDimmableLight:
        request.coverExposeAsDimmableLight || undefined,
      selectExposeAsSwitch: request.selectExposeAsSwitch || undefined,
      selectSwitchOnOption: request.selectSwitchOnOption || undefined,
      selectSwitchOffOption: request.selectSwitchOffOption || undefined,
      coverSliderDebounceMs: sanitizeDebounceMs(request.coverSliderDebounceMs),
      fanSliderDebounceMs: sanitizeDebounceMs(request.fanSliderDebounceMs),
      updateThrottleMs: sanitizeThrottleMs(request.updateThrottleMs),
      disableClimateOnOff: request.disableClimateOnOff || undefined,
      disableClimateFanControl: request.disableClimateFanControl || undefined,
      climateKeepModeOnIdle: request.climateKeepModeOnIdle || undefined,
      climateForceTurnOn: request.climateForceTurnOn || undefined,
      climateBlockOff: request.climateBlockOff || undefined,
      climateExposeFan: request.climateExposeFan || undefined,
      climateAutoMode: request.climateAutoMode || undefined,
      composedEntities:
        request.composedEntities
          ?.filter((e) => e.entityId?.trim())
          .map(sanitizeDeviceType) ?? undefined,
      disableMomentaryFlip: request.disableMomentaryFlip || undefined,
    };

    if (
      !config.matterDeviceType &&
      !config.customName &&
      !config.customProductName &&
      !config.customVendorName &&
      !config.customSerialNumber &&
      config.customVendorId === undefined &&
      config.disabled !== true &&
      !config.filterLifeEntity &&
      !config.cleaningModeEntity &&
      !config.temperatureEntity &&
      !config.humidityEntity &&
      !config.batteryEntity &&
      !config.faultEntity &&
      !config.disableBatteryMapping &&
      !config.chargingStateEntity &&
      !config.readinessEntity &&
      !config.roomEntities &&
      !config.disableLockPin &&
      !config.lockWithoutPin &&
      !config.doorPositionEntity &&
      !config.lockUsercodeService &&
      config.lockUsercodeSlot === undefined &&
      config.lockPinMinLength === undefined &&
      config.lockPinMaxLength === undefined &&
      !config.powerEntity &&
      !config.energyEntity &&
      !config.meterSerialNumber &&
      !config.pointOfDelivery &&
      !config.voltageEntity &&
      !config.currentEntity &&
      !config.batteryPowerEntity &&
      !config.batteryEnergyEntity &&
      !config.chargingSwitchEntity &&
      !config.currentLimitEntity &&
      !config.pressureEntity &&
      !config.suctionLevelEntity &&
      !config.mopIntensityEntity &&
      (!config.customServiceAreas || config.customServiceAreas.length === 0) &&
      (!config.customFanSpeedTags ||
        Object.keys(config.customFanSpeedTags).length === 0) &&
      (!config.fanWindPresets ||
        ((config.fanWindPresets.natural?.length ?? 0) === 0 &&
          (config.fanWindPresets.sleep?.length ?? 0) === 0)) &&
      !config.fanRestoreSpeedOnPowerOn &&
      !config.currentRoomEntity &&
      !config.cleanedAreaEntity &&
      !config.vacuumAscendingRoomOrder &&
      !config.vacuumRoomSwitches &&
      !config.disableCustomAreaRoomModes &&
      !config.vacuumDirectModeChange &&
      !config.valetudoIdentifier &&
      !config.coverSwapOpenClose &&
      !config.coverOpenCloseAsPosition &&
      !config.coverExposeAsDimmableLight &&
      !config.selectExposeAsSwitch &&
      !config.selectSwitchOnOption &&
      !config.selectSwitchOffOption &&
      !config.coverSliderDebounceMs &&
      !config.fanSliderDebounceMs &&
      !config.updateThrottleMs &&
      !config.disableClimateOnOff &&
      !config.disableClimateFanControl &&
      !config.climateKeepModeOnIdle &&
      !config.climateForceTurnOn &&
      !config.climateBlockOff &&
      !config.climateExposeFan &&
      !config.climateAutoMode &&
      (!config.composedEntities || config.composedEntities.length === 0) &&
      !config.disableMomentaryFlip
    ) {
      bridgeMap.delete(request.entityId);
    } else {
      bridgeMap.set(request.entityId, config);
    }

    return config;
  }

  async deleteMapping(bridgeId: string, entityId: string): Promise<void> {
    await this.updateMappings(bridgeId, (map) => map.delete(entityId));
  }

  async deleteBridgeMappings(bridgeId: string): Promise<void> {
    await this.updateMappings(bridgeId, (map) => map.clear());
  }

  // Stamp the tombstone the first time a mapping's entity is absent from HA.
  // Keeps the first-seen time on later passes and no-ops once stamped, so a
  // steady absence does not churn the debounced persist.
  markMappingMissing(bridgeId: string, entityId: string, nowIso: string): void {
    const record = this.mappings.get(bridgeId)?.get(entityId);
    if (!record || record.missingSince != null) return;
    record.missingSince = nowIso;
    this.schedulePersist();
  }

  // Clear the tombstone when the entity is present again. No-ops when there is
  // nothing to clear, so an all-present bridge writes nothing on refresh.
  clearMappingMissing(bridgeId: string, entityId: string): void {
    const record = this.mappings.get(bridgeId)?.get(entityId);
    if (!record || record.missingSince == null) return;
    delete record.missingSince;
    this.schedulePersist();
  }
}

function sanitizeVendorId(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }
  const n = typeof value === "string" ? Number(value) : value;
  if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > 0xfffe) {
    return undefined;
  }
  return n;
}

function sanitizeUsercodeSlot(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }
  const n = typeof value === "string" ? Number(value) : value;
  if (typeof n !== "number" || !Number.isInteger(n) || n < 1) {
    return undefined;
  }
  return n;
}

// PIN length attributes are uint8, the Matter spec keeps them 1..20. Reject
// anything outside that range rather than silently clamping (#418).
function sanitizePinLength(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }
  const n = typeof value === "string" ? Number(value) : value;
  if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > 20) {
    return undefined;
  }
  return n;
}

// Drop both bounds when the effective range is impossible. A lone bound is
// checked against the default counterpart (4/8), otherwise min 15 with max
// unset would be stored while the lock still advertises the 4/8 fallback.
function sanitizePinLengths(
  min: unknown,
  max: unknown,
): { min: number | undefined; max: number | undefined } {
  const lo = sanitizePinLength(min);
  const hi = sanitizePinLength(max);
  if ((lo ?? 4) > (hi ?? 8)) {
    return { min: undefined, max: undefined };
  }
  return { min: lo, max: hi };
}

function sanitizeDebounceMs(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }
  const n = typeof value === "string" ? Number(value) : value;
  if (typeof n !== "number" || !Number.isFinite(n) || n <= 0) {
    return undefined;
  }
  return Math.min(5000, Math.round(n));
}

// Like the slider debounce but allows a longer window: a chatty sensor may want
// one report every several seconds. Capped at 60s.
function sanitizeThrottleMs(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }
  const n = typeof value === "string" ? Number(value) : value;
  if (typeof n !== "number" || !Number.isFinite(n) || n <= 0) {
    return undefined;
  }
  return Math.min(60000, Math.round(n));
}

// Fan speed modes are already tagged Vacuum, a cleaning type tag would clash.
const MODE_TAGS: unknown[] = Object.values(RvcCleanMode.ModeTag).filter(
  (tag) =>
    tag !== RvcCleanMode.ModeTag.Vacuum &&
    tag !== RvcCleanMode.ModeTag.Mop &&
    tag !== RvcCleanMode.ModeTag.VacuumThenMop,
);

// A tag outside RvcCleanMode.ModeTag fails the vacuum endpoint on mount.
function sanitizeFanSpeedTags(
  value: unknown,
  entityId: string,
): Record<string, number> | undefined {
  if (!value || typeof value !== "object") return undefined;
  if (Array.isArray(value)) {
    logger.warn(`[${entityId}] Ignoring fan speed tags, not a name to tag map`);
    return undefined;
  }
  const tags: Record<string, number> = {};
  const dropped: string[] = [];
  for (const [key, tag] of Object.entries(value)) {
    if (Number.isInteger(tag) && MODE_TAGS.includes(tag)) {
      tags[key] = tag as number;
    } else {
      dropped.push(key);
    }
  }
  if (dropped.length > 0) {
    logger.warn(
      `[${entityId}] Ignoring fan speed tags ${dropped.join(", ")}, no supported speed tag`,
    );
  }
  return Object.keys(tags).length > 0 ? tags : undefined;
}

function isFilledString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function sanitizeServiceAreas(value: unknown): CustomServiceArea[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter(
    (a) => a && isFilledString(a.name) && isFilledString(a.service),
  );
}

function sanitizeWindPresets(value: unknown): FanWindPresets | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { natural, sleep } = value as Record<string, unknown>;
  const isString = (p: unknown): p is string => typeof p === "string";
  const presets: FanWindPresets = {
    ...(Array.isArray(natural) && { natural: natural.filter(isString) }),
    ...(Array.isArray(sleep) && { sleep: sleep.filter(isString) }),
  };
  return presets.natural?.length || presets.sleep?.length ? presets : undefined;
}

export function sanitizeDoorPositionEntity(lockId: string, value: unknown) {
  if (!lockId.startsWith("lock.") || typeof value !== "string") return;
  const entityId = value.trim();
  return /^binary_sensor\.[a-z0-9_]+$/.test(entityId) ? entityId : undefined;
}

// One broken record in the file must not keep the app from starting.
function hasEntityId(entity: ComposedSubEntity | null): boolean {
  return typeof entity?.entityId === "string";
}

function sanitizeDeviceType<T extends ComposedSubEntity>(entity: T): T {
  if (fitsDeviceType(entity.entityId, entity.matterDeviceType)) return entity;
  logger.warn(
    `[${entity.entityId}] Ignoring the Door Lock device type, only lock entities support it`,
  );
  return { ...entity, matterDeviceType: undefined };
}

// A hand-edited or file-restored store never passed applyMapping.
function sanitizeLoaded(config: StoredMapping): StoredMapping {
  const {
    composedEntities,
    customServiceAreas,
    customFanSpeedTags,
    fanWindPresets,
  } = config;
  return {
    ...sanitizeDeviceType(config),
    ...(composedEntities !== undefined && {
      composedEntities: Array.isArray(composedEntities)
        ? composedEntities.filter(hasEntityId).map(sanitizeDeviceType)
        : undefined,
    }),
    ...(config.doorPositionEntity !== undefined && {
      doorPositionEntity: sanitizeDoorPositionEntity(
        config.entityId,
        config.doorPositionEntity,
      ),
    }),
    ...(customServiceAreas !== undefined && {
      customServiceAreas: sanitizeServiceAreas(customServiceAreas),
    }),
    ...(customFanSpeedTags !== undefined && {
      customFanSpeedTags: sanitizeFanSpeedTags(
        customFanSpeedTags,
        config.entityId,
      ),
    }),
    ...(fanWindPresets !== undefined && {
      fanWindPresets: sanitizeWindPresets(fanWindPresets),
    }),
  };
}
