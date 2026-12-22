import type { EntityMappingRequest } from "@home-assistant-matter-hub/common";
import { Logger } from "@matter/general";
import express from "express";
import {
  type BridgeService,
  settlesWithin,
} from "../services/bridges/bridge-service.js";
import type { EntityIdentityStorage } from "../services/storage/entity-identity-storage.js";
import type { EntityMappingStorage } from "../services/storage/entity-mapping-storage.js";

const logger = Logger.get("EntityMappingApi");

// the refresh queues behind any running one, a hung one must not hold the request
const MAPPING_REFRESH_TIMEOUT_MS = 15_000;

// A stored mapping only reaches the endpoints on a device refresh, and the
// registry tick refreshes on HA registry changes only (#580). The mapping is
// saved already, so a failed refresh must not fail the request.
export async function refreshAfterMappingChange(
  bridgeService: BridgeService,
  bridgeId: string,
): Promise<void> {
  const bridge = bridgeService.bridges.find((b) => b.id === bridgeId);
  if (!bridge || bridgeService.isDeleting(bridgeId)) return;
  const failed = (e: unknown) =>
    logger.warn(
      `Refresh of bridge ${bridgeId} after a mapping change failed:`,
      e,
    );
  try {
    const refresh = bridge.refreshDevices();
    if (!(await settlesWithin(refresh, MAPPING_REFRESH_TIMEOUT_MS))) {
      logger.info(
        `Refresh of bridge ${bridgeId} after a mapping change still running after ${MAPPING_REFRESH_TIMEOUT_MS / 1000} s, the stored mapping applies when it finishes`,
      );
      refresh.catch(failed);
    }
  } catch (e) {
    failed(e);
  }
}

export function entityMappingApi(
  mappingStorage: EntityMappingStorage,
  identityStorage: EntityIdentityStorage,
  bridgeService: BridgeService,
): express.Router {
  const router = express.Router();

  router.get("/:bridgeId", (req, res) => {
    const { bridgeId } = req.params;
    const mappings = mappingStorage.getMappingsForBridge(bridgeId);
    res.status(200).json({ bridgeId, mappings });
  });

  router.get("/:bridgeId/:entityId", (req, res) => {
    const { bridgeId, entityId } = req.params;
    const mapping = mappingStorage.getMapping(bridgeId, entityId);
    if (mapping) {
      res.status(200).json(mapping);
    } else {
      res.status(404).json({ error: "Mapping not found" });
    }
  });

  router.put("/:bridgeId/:entityId", async (req, res) => {
    const { bridgeId, entityId } = req.params;
    const body = req.body as Partial<EntityMappingRequest>;

    const request: EntityMappingRequest = {
      bridgeId,
      entityId,
      matterDeviceType: body.matterDeviceType,
      customName: body.customName,
      customProductName: body.customProductName,
      customVendorName: body.customVendorName,
      customSerialNumber: body.customSerialNumber,
      customVendorId: body.customVendorId,
      disabled: body.disabled,
      filterLifeEntity: body.filterLifeEntity,
      cleaningModeEntity: body.cleaningModeEntity,
      temperatureEntity: body.temperatureEntity,
      humidityEntity: body.humidityEntity,
      pressureEntity: body.pressureEntity,
      batteryEntity: body.batteryEntity,
      faultEntity: body.faultEntity,
      disableBatteryMapping: body.disableBatteryMapping,
      chargingStateEntity: body.chargingStateEntity,
      readinessEntity: body.readinessEntity,
      roomEntities: body.roomEntities,
      disableLockPin: body.disableLockPin,
      lockWithoutPin: body.lockWithoutPin,
      doorPositionEntity: body.doorPositionEntity,
      lockUsercodeService: body.lockUsercodeService,
      lockUsercodeSlot: body.lockUsercodeSlot,
      lockPinMinLength: body.lockPinMinLength,
      lockPinMaxLength: body.lockPinMaxLength,
      powerEntity: body.powerEntity,
      energyEntity: body.energyEntity,
      meterSerialNumber: body.meterSerialNumber,
      pointOfDelivery: body.pointOfDelivery,
      voltageEntity: body.voltageEntity,
      currentEntity: body.currentEntity,
      batteryPowerEntity: body.batteryPowerEntity,
      batteryEnergyEntity: body.batteryEnergyEntity,
      chargingSwitchEntity: body.chargingSwitchEntity,
      currentLimitEntity: body.currentLimitEntity,
      suctionLevelEntity: body.suctionLevelEntity,
      mopIntensityEntity: body.mopIntensityEntity,
      customServiceAreas: body.customServiceAreas,
      customFanSpeedTags: body.customFanSpeedTags,
      fanWindPresets: body.fanWindPresets,
      fanRestoreSpeedOnPowerOn: body.fanRestoreSpeedOnPowerOn,
      currentRoomEntity: body.currentRoomEntity,
      cleanedAreaEntity: body.cleanedAreaEntity,
      vacuumAscendingRoomOrder: body.vacuumAscendingRoomOrder,
      vacuumRoomSwitches: body.vacuumRoomSwitches,
      disableCustomAreaRoomModes: body.disableCustomAreaRoomModes,
      vacuumDirectModeChange: body.vacuumDirectModeChange,
      valetudoIdentifier: body.valetudoIdentifier,
      coverSwapOpenClose: body.coverSwapOpenClose,
      coverOpenCloseAsPosition: body.coverOpenCloseAsPosition,
      coverExposeAsDimmableLight: body.coverExposeAsDimmableLight,
      selectExposeAsSwitch: body.selectExposeAsSwitch,
      selectSwitchOnOption: body.selectSwitchOnOption,
      selectSwitchOffOption: body.selectSwitchOffOption,
      coverSliderDebounceMs: body.coverSliderDebounceMs,
      fanSliderDebounceMs: body.fanSliderDebounceMs,
      updateThrottleMs: body.updateThrottleMs,
      disableClimateOnOff: body.disableClimateOnOff,
      disableClimateFanControl: body.disableClimateFanControl,
      climateKeepModeOnIdle: body.climateKeepModeOnIdle,
      climateForceTurnOn: body.climateForceTurnOn,
      climateBlockOff: body.climateBlockOff,
      climateExposeFan: body.climateExposeFan,
      climateAutoMode: body.climateAutoMode,
      composedEntities: body.composedEntities,
      disableMomentaryFlip: body.disableMomentaryFlip,
    };

    const config = await mappingStorage.setMapping(request);
    await refreshAfterMappingChange(bridgeService, bridgeId);
    res.status(200).json(config);
  });

  router.delete("/:bridgeId/:entityId", async (req, res) => {
    const { bridgeId, entityId } = req.params;
    await mappingStorage.deleteMapping(bridgeId, entityId);
    await refreshAfterMappingChange(bridgeService, bridgeId);
    res.status(204).send();
  });

  router.delete("/:bridgeId", async (req, res) => {
    const { bridgeId } = req.params;
    await mappingStorage.deleteBridgeMappings(bridgeId);
    // Drop the bridge's frozen identities too, so a re-created bridge with the
    // same id starts fresh instead of inheriting stale anchors (#404).
    await identityStorage.deleteBridgeIdentities(bridgeId);
    res.status(204).send();
  });

  return router;
}
