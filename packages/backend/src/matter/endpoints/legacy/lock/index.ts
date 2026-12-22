import {
  type LockDeviceAttributes,
  LockSupportedFeatures,
} from "@home-assistant-matter-hub/common";
import type { EndpointType } from "@matter/main";
import { DoorLock } from "@matter/main/clusters";
import { DoorLockDevice } from "@matter/main/devices";
import { testBit } from "../../../../utils/test-bit.js";
import { BasicInformationServer } from "../../../behaviors/basic-information-server.js";
import { HomeAssistantEntityBehavior } from "../../../behaviors/home-assistant-entity-behavior.js";
import { IdentifyServer } from "../../../behaviors/identify-server.js";
import {
  LockAfterClosing,
  LockServer,
  type LockServerConfig,
  LockServerWithPin,
  LockServerWithPinAndUnbolt,
  LockServerWithUnbolt,
} from "../../../behaviors/lock-server.js";
import { DefaultPowerSourceServer } from "../../../behaviors/power-source-server.js";

const mapHAState: Record<string, DoorLock.LockState> = {
  locked: DoorLock.LockState.Locked,
  locking: DoorLock.LockState.Locked,
  unlocked: DoorLock.LockState.Unlocked,
  unlocking: DoorLock.LockState.Unlocked,
  open: DoorLock.LockState.Unlatched,
  opening: DoorLock.LockState.Unlatched,
};

const lockServerConfig: LockServerConfig = {
  getLockState: (entity) =>
    mapHAState[entity.state] ?? DoorLock.LockState.NotFullyLocked,
  lock: () => ({ action: "lock.lock" }),
  unlock: () => ({ action: "lock.unlock" }),
  unlatch: () => ({ action: "lock.open" }),
};

export function LockDevice(
  homeAssistantEntity: HomeAssistantEntityBehavior.State,
): EndpointType {
  const attrs = homeAssistantEntity.entity.state
    .attributes as LockDeviceAttributes & {
    battery?: number;
    battery_level?: number;
  };
  const mapping = homeAssistantEntity.mapping;
  const hasBattery =
    attrs.battery_level != null ||
    attrs.battery != null ||
    !!mapping?.batteryEntity;
  const supportsUnlatch = testBit(
    attrs.supported_features ?? 0,
    LockSupportedFeatures.support_open,
  );
  const doorPosition = !!mapping?.doorPositionEntity;

  // The DoorPositionSensor feature is independent of PIN and Unbolting.
  const createLockServer = mapping?.lockWithoutPin
    ? supportsUnlatch
      ? LockServerWithUnbolt
      : LockServer
    : supportsUnlatch
      ? LockServerWithPinAndUnbolt
      : LockServerWithPin;
  const lockBase = DoorLockDevice.with(
    BasicInformationServer,
    IdentifyServer,
    HomeAssistantEntityBehavior,
    createLockServer(lockServerConfig, doorPosition),
  );
  const lock = doorPosition
    ? lockBase.with(LockAfterClosing.set({ config: lockServerConfig }))
    : lockBase;
  return (hasBattery ? lock.with(DefaultPowerSourceServer) : lock).set({
    homeAssistantEntity,
  });
}
