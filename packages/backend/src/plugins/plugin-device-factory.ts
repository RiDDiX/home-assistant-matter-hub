import { Logger } from "@matter/general";
import type { ActionContext, MutableEndpoint } from "@matter/main";
import {
  DoorLockServer,
  OccupancySensingServer,
  SwitchServer,
  ThermostatServer,
  WindowCoveringServer,
} from "@matter/main/behaviors";
import { DoorLock, Thermostat } from "@matter/main/clusters";
import {
  AirPurifierDevice,
  AirQualitySensorDevice,
  ColorTemperatureLightDevice,
  ContactSensorDevice,
  DimmableLightDevice,
  DimmablePlugInUnitDevice,
  DoorLockDevice,
  ExtendedColorLightDevice,
  FanDevice,
  FlowSensorDevice,
  GenericSwitchDevice,
  HumiditySensorDevice,
  LightSensorDevice,
  OccupancySensorDevice,
  OnOffLightDevice,
  OnOffPlugInUnitDevice,
  PressureSensorDevice,
  TemperatureSensorDevice,
  ThermostatDevice,
  WaterLeakDetectorDevice,
  WindowCoveringDevice,
} from "@matter/main/devices";
import { DefaultTransitionLevelControlServer } from "../matter/behaviors/default-transition-level-control-server.js";
import { IdentifyServer } from "../matter/behaviors/identify-server.js";
import { lockOperationTypes } from "../matter/behaviors/lock-server.js";
import { validateEndpointType } from "../matter/endpoints/validate-endpoint-type.js";
import { PluginBasicInformationServer } from "./plugin-basic-information-server.js";
import { PluginDeviceBehavior } from "./plugin-behavior.js";

const logger = Logger.get("PluginDeviceFactory");

// Same features and limits as the device default (matter.js dimmable-light
// and siblings), plus Google's omitted transitionTime
const PluginLevelControlServer = DefaultTransitionLevelControlServer.with(
  "OnOff",
  "Lighting",
).alter({
  attributes: {
    currentLevel: { min: 1, max: 254 },
    minLevel: { min: 1, max: 1, default: 1 },
    maxLevel: { min: 254, max: 254, default: 254 },
  },
});

// matter.js leaves these four out of the device types because they need a
// feature choice, without them the endpoint had nothing to report.
const PluginOccupancySensingServer =
  OccupancySensingServer.with("PhysicalContact");

const PluginThermostatServer = ThermostatServer.with("Heating", "Cooling").set({
  controlSequenceOfOperation:
    Thermostat.ControlSequenceOfOperation.CoolingAndHeating,
  systemMode: Thermostat.SystemMode.Off,
});

const PluginWindowCoveringServer = WindowCoveringServer.with(
  "Lift",
  "PositionAwareLift",
);

// Turns every currentPosition push into the matching press events
const PluginSwitchServer = SwitchServer.with(
  "MomentarySwitch",
  "MomentarySwitchRelease",
  "MomentarySwitchLongPress",
  "MomentarySwitchMultiPress",
).set({ numberOfPositions: 2, currentPosition: 0, multiPressMax: 3 });

// matter.js reports the commands of a controller and its own relock, but not a
// state the plugin pushes (#586).
// biome-ignore lint/correctness/noUnusedVariables: used in the map below
class PluginDoorLockServer extends DoorLockServer {
  declare internal: PluginDoorLockServer.Internal;

  override async initialize() {
    await super.initialize();
    this.remember(this.state.lockState);
    this.reactTo(this.events.lockState$Changed, this.reportPush);
  }

  override handleLockOperation() {
    this.internal.reported = this.context.transaction;
  }

  // Returns the state before it, a gap without a known state does not count.
  private remember(next: DoorLock.LockState | null) {
    const { known } = this.internal;
    if (next !== null && next in lockOperationTypes) this.internal.known = next;
    return known;
  }

  private reportPush(
    next: DoorLock.LockState | null,
    _previous: DoorLock.LockState | null,
    context?: ActionContext,
  ) {
    const { Unlatched, Unlocked } = DoorLock.LockState;
    const previous = this.remember(next);
    const lockOperationType =
      next === null ? undefined : lockOperationTypes[next];
    if (
      lockOperationType === undefined ||
      previous === undefined ||
      previous === next ||
      // the latch falling back
      (previous === Unlatched && next === Unlocked) ||
      context?.transaction === this.internal.reported
    ) {
      return;
    }
    this.events.lockOperation.emit(
      {
        lockOperationType,
        operationSource: DoorLock.OperationSource.Unspecified,
        userIndex: null,
        fabricIndex: null,
        sourceNode: null,
      },
      this.context,
    );
  }
}

namespace PluginDoorLockServer {
  export class Internal extends DoorLockServer.Internal {
    known?: DoorLock.LockState;
    // transaction of the last operation matter.js reports itself
    reported?: ActionContext["transaction"];
  }
}

/**
 * Maps plugin device type strings to Matter.js EndpointTypes.
 *
 * Each device type gets IdentifyServer, PluginBasicInformationServer, and
 * PluginDeviceBehavior attached. The plugin's command/attribute callbacks
 * are invoked via PluginDeviceBehavior when controllers interact.
 */
const deviceTypeMap: Record<string, () => MutableEndpoint> = {
  on_off_light: () =>
    OnOffLightDevice.with(
      IdentifyServer,
      PluginBasicInformationServer,
      PluginDeviceBehavior,
    ),
  dimmable_light: () =>
    DimmableLightDevice.with(
      IdentifyServer,
      PluginBasicInformationServer,
      PluginDeviceBehavior,
      PluginLevelControlServer,
    ),
  color_temperature_light: () =>
    ColorTemperatureLightDevice.with(
      IdentifyServer,
      PluginBasicInformationServer,
      PluginDeviceBehavior,
      PluginLevelControlServer,
    ),
  extended_color_light: () =>
    ExtendedColorLightDevice.with(
      IdentifyServer,
      PluginBasicInformationServer,
      PluginDeviceBehavior,
      PluginLevelControlServer,
    ),
  on_off_plugin_unit: () =>
    OnOffPlugInUnitDevice.with(
      IdentifyServer,
      PluginBasicInformationServer,
      PluginDeviceBehavior,
    ),
  dimmable_plug_in_unit: () =>
    DimmablePlugInUnitDevice.with(
      IdentifyServer,
      PluginBasicInformationServer,
      PluginDeviceBehavior,
      PluginLevelControlServer,
    ),
  temperature_sensor: () =>
    TemperatureSensorDevice.with(
      IdentifyServer,
      PluginBasicInformationServer,
      PluginDeviceBehavior,
    ),
  humidity_sensor: () =>
    HumiditySensorDevice.with(
      IdentifyServer,
      PluginBasicInformationServer,
      PluginDeviceBehavior,
    ),
  pressure_sensor: () =>
    PressureSensorDevice.with(
      IdentifyServer,
      PluginBasicInformationServer,
      PluginDeviceBehavior,
    ),
  flow_sensor: () =>
    FlowSensorDevice.with(
      IdentifyServer,
      PluginBasicInformationServer,
      PluginDeviceBehavior,
    ),
  light_sensor: () =>
    LightSensorDevice.with(
      IdentifyServer,
      PluginBasicInformationServer,
      PluginDeviceBehavior,
    ),
  occupancy_sensor: () =>
    OccupancySensorDevice.with(
      IdentifyServer,
      PluginBasicInformationServer,
      PluginDeviceBehavior,
      PluginOccupancySensingServer,
    ),
  contact_sensor: () =>
    ContactSensorDevice.with(
      IdentifyServer,
      PluginBasicInformationServer,
      PluginDeviceBehavior,
    ),
  air_quality_sensor: () =>
    AirQualitySensorDevice.with(
      IdentifyServer,
      PluginBasicInformationServer,
      PluginDeviceBehavior,
    ),
  thermostat: () =>
    ThermostatDevice.with(
      IdentifyServer,
      PluginBasicInformationServer,
      PluginDeviceBehavior,
      PluginThermostatServer,
    ),
  door_lock: () =>
    DoorLockDevice.with(
      IdentifyServer,
      PluginBasicInformationServer,
      PluginDeviceBehavior,
      PluginDoorLockServer,
    ),
  fan: () =>
    FanDevice.with(
      IdentifyServer,
      PluginBasicInformationServer,
      PluginDeviceBehavior,
    ),
  air_purifier: () =>
    AirPurifierDevice.with(
      IdentifyServer,
      PluginBasicInformationServer,
      PluginDeviceBehavior,
    ),
  window_covering: () =>
    WindowCoveringDevice.with(
      IdentifyServer,
      PluginBasicInformationServer,
      PluginDeviceBehavior,
      PluginWindowCoveringServer,
    ),
  generic_switch: () =>
    GenericSwitchDevice.with(
      IdentifyServer,
      PluginBasicInformationServer,
      PluginDeviceBehavior,
      PluginSwitchServer,
    ),
  water_leak_detector: () =>
    WaterLeakDetectorDevice.with(
      IdentifyServer,
      PluginBasicInformationServer,
      PluginDeviceBehavior,
    ),
};

/**
 * Create a Matter.js EndpointType for a plugin device type string.
 * Returns undefined if the device type is not supported.
 */
export function createPluginEndpointType(
  deviceType: string,
): MutableEndpoint | undefined {
  const factory = deviceTypeMap[deviceType];
  if (!factory) {
    logger.warn(`Unsupported plugin device type: "${deviceType}"`);
    return undefined;
  }
  const endpoint = factory();
  validateEndpointType(endpoint, `plugin:${deviceType}`);
  return endpoint;
}

/**
 * Get all supported plugin device type strings.
 */
export function getSupportedPluginDeviceTypes(): string[] {
  return Object.keys(deviceTypeMap);
}
