import type { EntityNames } from "./bridge-data.js";
import type { HomeAssistantDomain } from "./home-assistant-domain.js";

export type MatterDeviceType =
  | "air_purifier"
  | "air_quality_sensor"
  | "dishwasher"
  | "basic_video_player"
  | "battery_storage"
  | "carbon_monoxide_sensor"
  | "color_temperature_light"
  | "contact_sensor"
  | "dimmable_light"
  | "dimmable_plugin_unit"
  | "door_lock"
  | "doorbell"
  | "electrical_meter"
  | "electrical_sensor"
  | "electrical_utility_meter"
  | "evse"
  | "extended_color_light"
  | "fan"
  | "flow_sensor"
  | "formaldehyde_sensor"
  | "generic_switch"
  | "humidifier_dehumidifier"
  | "humidity_sensor"
  | "laundry_dryer"
  | "laundry_washer"
  | "light_sensor"
  | "mode_select"
  | "motion_sensor"
  | "nitrogen_dioxide_sensor"
  | "occupancy_sensor"
  | "on_off_light"
  | "on_off_plugin_unit"
  | "on_off_switch"
  | "mounted_on_off_control"
  | "ozone_sensor"
  | "pm1_sensor"
  | "pm25_sensor"
  | "pm10_sensor"
  | "carbon_dioxide_sensor"
  | "pressure_sensor"
  | "pump"
  | "rain_sensor"
  | "radon_sensor"
  | "robot_vacuum_cleaner"
  | "robotic_lawn_mower"
  | "smoke_co_alarm"
  | "solar_power"
  | "speaker"
  | "temperature_sensor"
  | "thermostat"
  | "tvoc_sensor"
  | "water_heater"
  | "water_heater_management"
  | "water_freeze_detector"
  | "water_leak_detector"
  | "water_valve"
  | "window_covering";

export interface ComposedSubEntity {
  readonly entityId: string;
  readonly matterDeviceType?: MatterDeviceType;
}

/** The lock endpoint reads lock states and calls lock actions on its entity. */
export function fitsDeviceType(
  entityId: string,
  matterDeviceType: string | undefined,
): boolean {
  return matterDeviceType !== "door_lock" || entityId.startsWith("lock.");
}

export type ClimateAutoMode = "heat" | "cool";

export interface FanWindPresets {
  // HA preset names that mean natural wind (e.g. 自然风)
  readonly natural?: string[];
  // HA preset names that mean sleep wind
  readonly sleep?: string[];
}

export interface EntityMappingConfig {
  readonly entityId: string;
  readonly matterDeviceType?: MatterDeviceType;
  readonly customName?: string;
  /**
   * Optional: Override the productName reported to Matter controllers.
   * Some controllers (e.g. Aqara) display productName as the device name
   * instead of nodeLabel. When set, this takes priority over the HA device
   * registry model/model_id values.
   */
  readonly customProductName?: string;
  /**
   * Optional: Override the vendorName reported to Matter controllers.
   * When set, this takes priority over the HA device registry manufacturer.
   */
  readonly customVendorName?: string;
  /**
   * Optional: Override the serialNumber reported to Matter controllers.
   * When set, this takes priority over the default entity-ID-based hash.
   */
  readonly customSerialNumber?: string;
  /**
   * Optional: Override the numeric Matter Vendor ID for this entity.
   * Range 1..0xFFFE. Some controllers (Aqara) key vendor-specific UI off
   * the numeric vendorId rather than vendorName. Bridge mode only: in
   * server mode the root vendorId is fixed at commissioning time and
   * cannot be changed without breaking already-paired controllers.
   */
  readonly customVendorId?: number;
  readonly disabled?: boolean;
  /**
   * Optional: Array of additional entities to compose into this device.
   * Each entry becomes a sub-endpoint under a shared BridgedNodeEndpoint.
   * Requires the autoComposedDevices feature flag.
   * Example: [{ entityId: "sensor.temperature", matterDeviceType: "temperature_sensor" }]
   */
  readonly composedEntities?: ComposedSubEntity[];
  /**
   * Optional: Entity ID of a sensor that provides filter life percentage (0-100).
   * Used for Air Purifiers to show HEPA filter life in Matter controllers.
   * Example: "sensor.luftreiniger_filter_life"
   */
  readonly filterLifeEntity?: string;
  /**
   * Optional: Entity ID of a select entity that controls the vacuum cleaning mode.
   * Used for Dreame vacuums where the cleaning mode is controlled via a separate select entity.
   * If not specified, it will be derived from the vacuum entity ID (e.g., vacuum.r2d2 -> select.r2d2_cleaning_mode).
   * Example: "select.r2_d2_cleaning_mode"
   */
  readonly cleaningModeEntity?: string;
  /**
   * Optional: Entity ID of a temperature sensor to combine with a fan or air purifier.
   * Adds TemperatureMeasurement cluster to the air purifier in Matter controllers.
   * Example: "sensor.air_purifier_temperature"
   */
  readonly temperatureEntity?: string;
  /**
   * Optional: Entity ID supplying the humidity endpoint associated with a
   * temperature sensor or the humidity reading on a fan/air purifier.
   * Example: "sensor.h_t_bad_humidity"
   */
  readonly humidityEntity?: string;
  /**
   * Optional: Entity ID supplying the pressure endpoint associated with a
   * temperature sensor.
   * Example: "sensor.h_t_bad_pressure"
   */
  readonly pressureEntity?: string;
  /**
   * Optional: Entity ID of a battery sensor to include with any sensor.
   * Adds PowerSource cluster to show battery level in Matter controllers.
   * Example: "sensor.h_t_bad_battery"
   */
  readonly batteryEntity?: string;
  /**
   * Optional: Skip attaching a battery source to this entity, whether from a
   * same-device auto-mapped sensor or the entity's own battery/battery_level
   * attribute. Some integrations (e.g. Xiaomi Home) report a bogus battery
   * sensor on mains-powered devices, causing a false low-battery warning in
   * Matter controllers.
   * Default: false (battery mapping applies normally)
   */
  readonly disableBatteryMapping?: boolean;
  /**
   * Optional: Entity ID of a problem/safety binary sensor on the same device.
   * Drives hardwareFaultAlert on a smoke/CO alarm (#408).
   * For vacuums, a Roborock vacuum_error enum sensor supplies native RVC
   * operational-error details. Auto-detected from the same HA device.
   * Example: "binary_sensor.smoke_problem"
   */
  readonly faultEntity?: string;
  /** Appliance state sensor on the same device, found automatically (#486). */
  readonly operationalStateEntity?: string;
  /**
   * Optional: Entity ID of a charging-state sensor for a vacuum, so the Matter
   * batChargeState comes from a dedicated sensor (e.g. Xiaomi charging_state)
   * instead of being inferred from docked + battery level (#377).
   * Example: "sensor.vacuum_charging_state"
   */
  readonly chargingStateEntity?: string;
  /** Opt-in readiness sensor. Enables Matter UpdatingMaps; requires a compatible controller. */
  readonly readinessEntity?: string;
  /**
   * Optional: Array of button entity IDs for room-based cleaning (Roborock, etc.).
   * Each button entity represents a room/scene in the vacuum app.
   * When a room is selected via Matter, the corresponding button will be pressed.
   * Example: ["button.roborock_clean_kitchen", "button.roborock_clean_living_room"]
   */
  readonly roomEntities?: string[];
  /**
   * Optional: Disable PIN requirement for this lock.
   * When true, the lock will not require PIN validation even if a PIN is configured.
   * Useful when you have multiple locks and only want PIN protection on some of them.
   * Default: false (PIN is required if configured)
   */
  readonly disableLockPin?: boolean;
  /**
   * Optional: expose the lock without User and PIN features, so controllers
   * offer no access code setup. For locks without a keypad. Controllers cache
   * the features at pairing, re-pair after changing it. Default: false.
   */
  readonly lockWithoutPin?: boolean;
  /** Binary sensor that reports physical door position independently of the lock state. */
  readonly doorPositionEntity?: string;
  /**
   * Optional: HA service that programs a usercode on the physical lock when a
   * controller sets or clears the PIN credential, e.g.
   * zwave_js.set_lock_usercode or zha.set_lock_user_code. Opt-in, leave unset
   * to keep the PIN only in HAMH.
   */
  readonly lockUsercodeService?: string;
  /** Optional: physical code slot to program, default 1. */
  readonly lockUsercodeSlot?: number;
  /**
   * Optional: Override the advertised minimum PIN length (uint8, 1..20).
   * Some physical locks accept only an exact length; controllers enforce the
   * advertised bounds in their PIN UI. Default 4. Set min == max for a fixed
   * length (#418). Fixed attributes, controllers cache them until re-pair.
   */
  readonly lockPinMinLength?: number;
  /** Optional: Override the advertised maximum PIN length (uint8, 1..20). Default 8. */
  readonly lockPinMaxLength?: number;
  /**
   * Optional: Entity ID of a power sensor (device_class: power). unit_of_measurement
   * mW/W/kW/MW is converted, a missing unit is taken as W.
   * Adds ElectricalPowerMeasurement cluster to show real-time power consumption.
   * Example: "sensor.smart_plug_power"
   */
  readonly powerEntity?: string;
  /**
   * Optional: Entity ID of an energy sensor (device_class: energy). unit_of_measurement
   * Wh/kWh/MWh is converted, a missing unit is taken as kWh.
   * Adds ElectricalEnergyMeasurement cluster to show cumulative energy consumption.
   * Example: "sensor.smart_plug_energy"
   */
  readonly energyEntity?: string;
  /**
   * Optional: Serial number reported via the MeterIdentification cluster of an
   * Electrical Utility Meter (0x0511). Unset reports null (unavailable).
   * Example: "1EMH0001234567"
   */
  readonly meterSerialNumber?: string;
  /**
   * Optional: Point of delivery (metering point id) reported via the
   * MeterIdentification cluster of an Electrical Utility Meter (0x0511).
   * Unset reports null (unavailable).
   * Example: "DE0001234567890123456789012345678"
   */
  readonly pointOfDelivery?: string;
  /**
   * Optional: Entity ID of a voltage sensor (device_class: voltage, unit: V).
   * Folds voltage into the ElectricalPowerMeasurement cluster of this device.
   * Example: "sensor.smart_plug_voltage"
   */
  readonly voltageEntity?: string;
  /**
   * Optional: Entity ID of a current sensor (device_class: current, unit: A).
   * Folds current into the ElectricalPowerMeasurement cluster of this device.
   * Example: "sensor.smart_plug_current"
   */
  readonly currentEntity?: string;
  /**
   * Optional: Entity ID of a power sensor (device_class: power, unit: W) for a
   * home battery, positive on discharge and negative on charge. Adds an
   * ElectricalPowerMeasurement to a BatteryStorage device; on the Matter side
   * charging shows as imported (positive) and discharging as exported (negative).
   * Example: "sensor.home_battery_power"
   */
  readonly batteryPowerEntity?: string;
  /**
   * Optional: Entity ID of an energy sensor (device_class: energy, unit: kWh)
   * for a home battery. Adds ElectricalEnergyMeasurement to a BatteryStorage
   * device to show lifetime throughput.
   * Example: "sensor.home_battery_energy"
   */
  readonly batteryEnergyEntity?: string;
  /**
   * Optional: Entity ID of a switch that starts and stops charging for an EVSE.
   * EnableCharging turns it on, Disable turns it off.
   * Example: "switch.wallbox_charging"
   */
  readonly chargingSwitchEntity?: string;
  /**
   * Optional: Entity ID of a number entity (amperes) that sets an EVSE's charge
   * current limit. EnableCharging writes the requested maximum here (clamped to
   * a sane range) and its live value feeds MaximumChargeCurrent.
   * Example: "number.wallbox_current_limit"
   */
  readonly currentLimitEntity?: string;
  /**
   * Optional: Entity ID of a select entity that controls the vacuum suction level.
   * Used for Dreame/Roborock vacuums where suction level is a separate select entity.
   * When configured, intensity variants (Quiet/Max) are added to each cleaning mode,
   * enabling Apple Home's "extra features" panel for all cleaning modes.
   * Example: "select.r2_d2_suction_level"
   */
  readonly suctionLevelEntity?: string;
  /**
   * Optional: Entity ID of a select entity that controls the vacuum mop intensity / water level.
   * Used for Dreame/Ecovacs vacuums where mop intensity is a separate select entity.
   * When configured, intensity variants are added to the Mop cleaning mode,
   * enabling Apple Home's "extra features" panel when mopping.
   * Example: "select.r2_d2_mop_pad_humidity"
   */
  readonly mopIntensityEntity?: string;
  /**
   * Optional: Array of custom service area definitions for zone-based robots.
   * Each entry defines a named area mapped to a Home Assistant service call.
   * When the area is selected via Matter ServiceArea and cleaning starts,
   * the configured service is called with the provided data.
   * Works for any zone-based robot (vacuums, lawn mowers, pool cleaners, etc.).
   * Example: [{ name: "Front Yard", service: "script.mow_front_yard", data: { zone: 1 } }]
   */
  readonly customServiceAreas?: CustomServiceArea[];
  /**
   * Optional: Map custom fan speed / suction level options to Matter intensity tags.
   * Key is the Home Assistant option string ("low", "medium" etc.).
   * Value is the Matter ModeTag.
   */
  readonly customFanSpeedTags?: Record<string, number>;
  /** Localized HA fan preset names that map to Matter wind modes (#387). */
  readonly fanWindPresets?: FanWindPresets;
  /** Restore the last fan speed when a controller turns the fan on, ignoring an injected value (Apple Home power button, #387). */
  readonly fanRestoreSpeedOnPowerOn?: boolean;
  /**
   * Optional: Entity ID of a sensor that reports the room the vacuum is currently in.
   * Used for Dreame vacuums (Tasshack integration) which expose sensor.*_current_room.
   * When configured, the vacuum's currentArea and progress are updated dynamically
   * as the vacuum moves between rooms during multi-room cleaning.
   * Example: "sensor.dreame_l10s_current_room"
   */
  readonly currentRoomEntity?: string;
  /**
   * Dreame select.*_selected_map found on the vacuum's device, switched to
   * the room's map before a room clean. Auto-detected only.
   */
  readonly selectedMapEntity?: string;
  /**
   * Optional: Entity ID of a sensor reporting cumulative cleaned area in m2.
   * For batch vacuums that report total area but not the current room, the
   * cleaned area plus per-room sizeSqm advances currentArea/progress (#368).
   */
  readonly cleanedAreaEntity?: string;
  /** Internal whole-job dependency resolved from Roborock registry metadata, not persisted. */
  readonly cleaningJobEntity?: string;
  /**
   * Optional: The vacuum cleans rooms in ascending area ID order regardless of
   * the order they were picked in (Roborock batch segment cleaning does this).
   * Affects the dispatch order, the progress attribution and the room reported
   * as current when cleaning starts.
   * Default: false (follow the selection order sent by the controller)
   */
  readonly vacuumAscendingRoomOrder?: boolean;
  /**
   * Opt-in: expose one momentary switch per configured service area, sibling to
   * the vacuum, so platforms that can't render array commands (SmartThings
   * routines) can start cleaning one area by turning a switch on (#355).
   */
  readonly vacuumRoomSwitches?: boolean;
  /**
   * Optional: Don't expose rooms (custom areas, CLEAN_AREA, vacuum attributes)
   * as per-room RvcRunMode modes, so Apple Home uses the ServiceArea multi-room
   * picker instead of cleaning a single room. Keep off for Google Home / Alexa,
   * which use the modes (#367, #511).
   */
  readonly disableCustomAreaRoomModes?: boolean;
  /**
   * Optional: advertise the RvcCleanMode DirectModeChange feature, so
   * controllers let the user change the clean mode (suction) while the vacuum
   * runs. Only for vacuums that accept a fan speed change mid-clean. A
   * controller may need the vacuum re-paired to notice the change (#563).
   * Default: false.
   */
  readonly vacuumDirectModeChange?: boolean;
  /**
   * Optional: Valetudo MQTT identifier for segment cleaning.
   * HA lowercases entity IDs, but the MQTT topic needs the exact identifier
   * shown in Valetudo under Connectivity → MQTT (e.g., "GentleFinishedSpider").
   * If not set, the identifier is extracted from the entity ID (all lowercase).
   */
  readonly valetudoIdentifier?: string;
  /**
   * Optional: Swap open/close commands for this individual cover entity.
   * Useful for awnings where HA "open" means extending outward but Matter
   * controllers interpret "open" as going up. Overrides the bridge-level
   * coverSwapOpenClose feature flag for this entity only.
   */
  readonly coverSwapOpenClose?: boolean;
  /**
   * Optional: send open/close as set_cover_position 100/0. Some integrations
   * (Cover Time Based) only stop on an open/close while moving but reverse on
   * a position (#512). Covers without set_position keep open/close.
   */
  readonly coverOpenCloseAsPosition?: boolean;
  /**
   * Optional: expose this cover as a Dimmable Light instead of a WindowCovering.
   * Level maps to position (100% open), on/off to open/close. Alexa workaround,
   * it stopped sending cover position commands but still drives lights (#372).
   * No stop command, and don't put it in an Alexa room or "lights" commands move
   * it. Keep off for Apple/Google.
   */
  readonly coverExposeAsDimmableLight?: boolean;
  /**
   * Expose a select/input_select as an on/off switch. Controllers can't
   * render the Matter ModeSelect type (#356), this maps on/off to two
   * chosen options instead.
   */
  readonly selectExposeAsSwitch?: boolean;
  /** Option that the switch "on" selects and reports as on. */
  readonly selectSwitchOnOption?: string;
  /** Option that the switch "off" selects. */
  readonly selectSwitchOffOption?: string;
  /**
   * Optional: per-entity cover slider debounce (ms). Overrides the bridge
   * coverSliderDebounceMs flag. 0 / unset = fall back to bridge / default.
   */
  readonly coverSliderDebounceMs?: number;

  /**
   * Debounce window in ms for inbound fan speed writes on this entity. Wins over
   * the bridge fanSliderDebounceMs flag. 0 / unset = no debounce (send every
   * write immediately, the historic behaviour).
   */
  readonly fanSliderDebounceMs?: number;
  /**
   * Optional: throttle Matter updates for this entity to at most one per N ms.
   * Use for chatty sensors (power, energy) that change constantly and otherwise
   * push a Matter report on every tick. 0 / unset keeps the default behaviour.
   */
  readonly updateThrottleMs?: number;
  /**
   * Optional: Skip the Matter OnOff cluster for this climate entity.
   * Stops voice commands like "turn off <room>" from calling
   * climate.turn_off on the thermostat. No effect on non-climate entities.
   */
  readonly disableClimateOnOff?: boolean;
  /**
   * Optional: Skip the Matter FanControl cluster for this climate entity, and
   * expose it as ThermostatDevice instead of RoomAirConditionerDevice. Use
   * this when a controller (e.g. Aqara) does not recognise the
   * RoomAirConditioner device type and silently drops the endpoint. Fan
   * modes are no longer exposed over Matter, but stay controllable in HA.
   */
  readonly disableClimateFanControl?: boolean;
  /**
   * Optional: While the climate entity is off + hvac_action=idle (e.g. an AC
   * running an internal cleaning cycle after power-off), keep reporting the
   * last known operating mode on the Matter side instead of switching to Off.
   * Lets the Matter controller's Off button stay actionable so the cleaning
   * cycle can be cancelled. HA and Matter intentionally diverge until the
   * entity reports a real mode again.
   */
  readonly climateKeepModeOnIdle?: boolean;
  /**
   * Optional: Send climate.turn_on for every Matter On command, even while HA
   * already reports the entity as on. IR controlled ACs are one way, so the HA
   * state can disagree with the real device and the skip leaves it off (#462).
   */
  readonly climateForceTurnOn?: boolean;
  /**
   * Optional: Refuse Off from Matter controllers for this climate entity, and
   * skip the OnOff cluster. Apple Home always shows a power button on
   * thermostats; with this set a tap on it does nothing and the entity keeps
   * its mode, e.g. a Wiser room stays on its schedule (#527). Off set in HA
   * itself is still shown.
   */
  readonly climateBlockOff?: boolean;
  /**
   * Optional: Expose a second Matter Fan device alongside this climate AC,
   * bound to the same HA entity. Apple Home does not surface a thermostat
   * fan / fan_only mode, so this companion Fan tile turns the AC's fan_only
   * operation on and off via climate.set_hvac_mode and drives its speed via
   * climate.set_fan_mode. Off by default. Only takes effect when the climate
   * entity reports the FAN_MODE feature. Enabling re-registers this AC as a
   * composed device, which forces a one-time re-pair of this AC only.
   */
  readonly climateExposeFan?: boolean;
  /**
   * Optional: Pin single-setpoint HA auto climates (auto+heat+cool without
   * heat_cool) to a fixed Matter direction. Use this for IR / SmartIR ACs
   * where auto-detection flips between Heat and Cool. Unset keeps
   * auto-detection.
   */
  readonly climateAutoMode?: ClimateAutoMode;
  /**
   * Auto-populated at runtime when the vacuum supports HA 2026.3 CLEAN_AREA.
   * Maps HA areas (from the user's segment-to-area mapping in HA) to Matter
   * ServiceArea area IDs. When set, vacuum.clean_area is used instead of
   * vendor-specific room cleaning commands.
   */
  readonly cleanAreaRooms?: import("./domains/vacuum.js").CleanAreaRoom[];
  /**
   * Optional: Skip the optimistic on/off flip for momentary entities (script,
   * scene, automation, input_button, button). These normally report on, then
   * auto-reset to off about a second later, so controllers don't show a
   * stuck "on" state. Some Echo devices wedge on that unsolicited on->off
   * report pair until restarted (#423). When set, the state stays off and no
   * report is sent; the underlying HA action still fires.
   * Default: false (report the on/off flip normally)
   */
  readonly disableMomentaryFlip?: boolean;
}

export interface CustomServiceArea {
  /** Display name shown in Apple Home / Matter controllers */
  readonly name: string;
  /** Home Assistant service to call (e.g., "script.start_zone", "button.press") */
  readonly service: string;
  /** Optional: Target entity for the service call (defaults to the vacuum entity) */
  readonly target?: string;
  /** Optional: Additional data to pass to the service call */
  readonly data?: Record<string, unknown>;
  /**
   * Optional: Fire a single combined call for all selected areas instead of
   * one call per area. Set on any area in the selection; the first matched
   * area's service/target is used as the template. Matching data keys are
   * combined where possible (arrays are concatenated, primitive values are
   * joined with commas), and selection metadata is injected into data.
   * Default: false (sequential dispatch, compatible with Roborock).
   */
  readonly batchDispatch?: boolean;
  /**
   * Optional: approximate room floor area in m2. Used only to advance
   * currentArea/progress from a cumulative cleaned-area sensor (#368).
   */
  readonly sizeSqm?: number;
  /**
   * Optional: map (floor) this area belongs to, exposed as a Matter map.
   * Set it on every area or on none (#506).
   */
  readonly mapName?: string;
  /**
   * Optional: floor number, 0 is the main floor, negative is below ground.
   */
  readonly floorNumber?: number;
}

export interface EntityMappingRequest {
  readonly bridgeId: string;
  readonly entityId: string;
  readonly matterDeviceType?: MatterDeviceType;
  readonly customName?: string;
  readonly customProductName?: string;
  readonly customVendorName?: string;
  readonly customSerialNumber?: string;
  readonly customVendorId?: number;
  readonly disabled?: boolean;
  readonly filterLifeEntity?: string;
  readonly cleaningModeEntity?: string;
  readonly temperatureEntity?: string;
  readonly humidityEntity?: string;
  readonly pressureEntity?: string;
  readonly batteryEntity?: string;
  readonly faultEntity?: string;
  readonly disableBatteryMapping?: boolean;
  readonly chargingStateEntity?: string;
  readonly readinessEntity?: string;
  readonly roomEntities?: string[];
  readonly disableLockPin?: boolean;
  readonly lockWithoutPin?: boolean;
  readonly doorPositionEntity?: string;
  readonly lockUsercodeService?: string;
  readonly lockUsercodeSlot?: number;
  readonly lockPinMinLength?: number;
  readonly lockPinMaxLength?: number;
  readonly powerEntity?: string;
  readonly energyEntity?: string;
  readonly meterSerialNumber?: string;
  readonly pointOfDelivery?: string;
  readonly voltageEntity?: string;
  readonly currentEntity?: string;
  readonly batteryPowerEntity?: string;
  readonly batteryEnergyEntity?: string;
  readonly chargingSwitchEntity?: string;
  readonly currentLimitEntity?: string;
  readonly suctionLevelEntity?: string;
  readonly mopIntensityEntity?: string;
  readonly customServiceAreas?: CustomServiceArea[];
  readonly customFanSpeedTags?: Record<string, number>;
  /** Localized HA fan preset names that map to Matter wind modes (#387). */
  readonly fanWindPresets?: FanWindPresets;
  /** Restore the last fan speed when a controller turns the fan on, ignoring an injected value (Apple Home power button, #387). */
  readonly fanRestoreSpeedOnPowerOn?: boolean;
  readonly currentRoomEntity?: string;
  readonly cleanedAreaEntity?: string;
  readonly vacuumAscendingRoomOrder?: boolean;
  readonly vacuumRoomSwitches?: boolean;
  readonly disableCustomAreaRoomModes?: boolean;
  readonly vacuumDirectModeChange?: boolean;
  readonly valetudoIdentifier?: string;
  readonly coverSwapOpenClose?: boolean;
  readonly coverOpenCloseAsPosition?: boolean;
  readonly coverExposeAsDimmableLight?: boolean;
  readonly selectExposeAsSwitch?: boolean;
  readonly selectSwitchOnOption?: string;
  readonly selectSwitchOffOption?: string;
  readonly coverSliderDebounceMs?: number;
  readonly fanSliderDebounceMs?: number;
  readonly updateThrottleMs?: number;
  readonly disableClimateOnOff?: boolean;
  readonly disableClimateFanControl?: boolean;
  readonly climateKeepModeOnIdle?: boolean;
  readonly climateForceTurnOn?: boolean;
  readonly climateBlockOff?: boolean;
  readonly climateExposeFan?: boolean;
  readonly climateAutoMode?: ClimateAutoMode;
  readonly composedEntities?: ComposedSubEntity[];
  readonly disableMomentaryFlip?: boolean;
}

export interface EntityMappingResponse {
  readonly bridgeId: string;
  readonly mappings: EntityMappingConfig[];
  // UI names per entity_id, never part of a stored or exported mapping
  readonly names?: Record<string, EntityNames>;
}

export const matterDeviceTypeLabels: Record<MatterDeviceType, string> = {
  air_purifier: "Air Purifier",
  air_quality_sensor: "Air Quality Sensor",
  basic_video_player: "Basic Video Player (TV)",
  battery_storage: "Battery Sensor",
  carbon_monoxide_sensor: "Carbon Monoxide (CO) Sensor",
  color_temperature_light: "Color Temperature Light",
  contact_sensor: "Contact Sensor",
  dishwasher: "Dishwasher",
  laundry_dryer: "Laundry Dryer",
  laundry_washer: "Laundry Washer",
  dimmable_light: "Dimmable Light",
  dimmable_plugin_unit: "Dimmable Plug-in Unit",
  door_lock: "Door Lock",
  doorbell: "Doorbell (experimental)",
  electrical_meter: "Electrical Meter (Power/Energy/Voltage/Current)",
  electrical_sensor: "Electrical Sensor (Solar Power, legacy)",
  electrical_utility_meter: "Electrical Utility Meter (Meter Identification)",
  evse: "EV Charger (EVSE)",
  extended_color_light: "Extended Color Light",
  fan: "Fan",
  flow_sensor: "Flow Sensor",
  formaldehyde_sensor: "Formaldehyde (HCHO) Sensor",
  generic_switch: "Generic Switch (Button)",
  humidifier_dehumidifier: "Humidifier/Dehumidifier",
  humidity_sensor: "Humidity Sensor",
  light_sensor: "Light Sensor",
  mode_select: "Mode Select",
  motion_sensor: "Motion Sensor (PIR)",
  nitrogen_dioxide_sensor: "Nitrogen Dioxide (NO\u2082) Sensor",
  occupancy_sensor: "Occupancy Sensor",
  on_off_light: "On/Off Light",
  on_off_plugin_unit: "On/Off Plug-in Unit",
  on_off_switch: "On/Off Switch",
  mounted_on_off_control: "Mounted On/Off Control (experimental)",
  ozone_sensor: "Ozone (O\u2083) Sensor",
  pm1_sensor: "PM1 Sensor",
  pm25_sensor: "PM2.5 Sensor",
  pm10_sensor: "PM10 Sensor",
  carbon_dioxide_sensor: "Carbon Dioxide (CO\u2082) Sensor",
  pressure_sensor: "Pressure Sensor",
  pump: "Pump",
  rain_sensor: "Rain Sensor",
  radon_sensor: "Radon Sensor",
  robot_vacuum_cleaner: "Robot Vacuum Cleaner",
  robotic_lawn_mower: "Robotic Lawn Mower",
  smoke_co_alarm: "Smoke/CO Alarm",
  solar_power: "Solar Power (Generation)",
  speaker: "Speaker",
  temperature_sensor: "Temperature Sensor",
  thermostat: "Thermostat",
  tvoc_sensor: "TVOC / VOC Index Sensor",
  water_heater: "Water Heater",
  water_heater_management: "Water Heater with Boost (Matter 1.4)",
  water_freeze_detector: "Water Freeze Detector",
  water_leak_detector: "Water Leak Detector",
  water_valve: "Water Valve",
  window_covering: "Window Covering",
};

export type ControllerSupport = "yes" | "partial" | "no" | "unknown";

export interface MatterDeviceTypeControllerSupport {
  apple: ControllerSupport;
  google: ControllerSupport;
  alexa: ControllerSupport;
  aqara: ControllerSupport;
  smartthings: ControllerSupport;
  note?: string;
}

/**
 * Which controllers actually surface each Matter device type, so the override
 * picker can warn before you pick a type your controller ignores. Checked
 * 2026-09: Apple from its chipplugin-protocol-map plist (#410), Google and Alexa
 * from their device pages, Aqara from its Supported Matter Device Type List,
 * SmartThings from the matterGeneric fingerprints of its Edge drivers.
 */
export const matterDeviceTypeControllerSupport: Record<
  MatterDeviceType,
  MatterDeviceTypeControllerSupport
> = {
  on_off_light: {
    apple: "yes",
    google: "yes",
    alexa: "yes",
    aqara: "yes",
    smartthings: "yes",
  },
  dimmable_light: {
    apple: "yes",
    google: "yes",
    alexa: "yes",
    aqara: "yes",
    smartthings: "yes",
  },
  color_temperature_light: {
    apple: "yes",
    google: "yes",
    alexa: "yes",
    aqara: "yes",
    smartthings: "yes",
  },
  extended_color_light: {
    apple: "yes",
    google: "yes",
    alexa: "yes",
    aqara: "yes",
    smartthings: "yes",
  },
  on_off_plugin_unit: {
    apple: "yes",
    google: "yes",
    alexa: "yes",
    aqara: "yes",
    smartthings: "yes",
  },
  dimmable_plugin_unit: {
    apple: "yes",
    google: "no",
    alexa: "yes",
    aqara: "yes",
    smartthings: "yes",
  },
  on_off_switch: {
    apple: "yes",
    google: "yes",
    alexa: "yes",
    aqara: "yes",
    smartthings: "yes",
    note: "Shows up as a light on every controller, so voice commands for all lights include it. Switches left on the default type show as a plug/outlet.",
  },
  mounted_on_off_control: {
    apple: "no",
    google: "no",
    alexa: "no",
    aqara: "yes",
    smartthings: "yes",
    note: "Experimental Matter 1.4 type (0x010F). SmartThings and Aqara show it as a switch. Apple, Google and Alexa don't know it yet and are expected to fall back to the advertised plug subset, not verified on real devices (#380).",
  },
  door_lock: {
    apple: "yes",
    google: "partial",
    alexa: "yes",
    aqara: "yes",
    smartthings: "yes",
    note: "Google Home has disabled voice unlock for Matter locks.",
  },
  window_covering: {
    apple: "yes",
    google: "yes",
    alexa: "yes",
    aqara: "yes",
    smartthings: "yes",
    note: "Google Home can't use covers as actions in its Automations.",
  },
  thermostat: {
    apple: "yes",
    google: "yes",
    alexa: "yes",
    aqara: "yes",
    smartthings: "yes",
  },
  fan: {
    apple: "yes",
    google: "yes",
    alexa: "yes",
    aqara: "yes",
    smartthings: "partial",
  },
  air_purifier: {
    apple: "yes",
    google: "yes",
    alexa: "yes",
    aqara: "yes",
    smartthings: "yes",
  },
  robot_vacuum_cleaner: {
    apple: "yes",
    google: "partial",
    alexa: "yes",
    aqara: "yes",
    smartthings: "yes",
    note: "Google Home has limited RVC support, basic start/stop works, room selection and cleaning modes may vary.",
  },
  robotic_lawn_mower: {
    apple: "yes",
    google: "yes",
    alexa: "yes",
    aqara: "yes",
    smartthings: "yes",
    note: "Shows up as a robot vacuum, there is no Matter mower type yet.",
  },
  humidifier_dehumidifier: {
    apple: "partial",
    google: "partial",
    alexa: "yes",
    aqara: "partial",
    smartthings: "partial",
    note: "Shows up as a fan, there is no Matter humidifier type.",
  },
  dishwasher: {
    apple: "unknown",
    google: "yes",
    alexa: "partial",
    aqara: "yes",
    smartthings: "yes",
    note: "iOS 27 knows the type, but it's not confirmed that Apple Home shows it. Alexa wants Dishwasher Mode and Temperature Control, which HAMH doesn't expose.",
  },
  laundry_washer: {
    apple: "unknown",
    google: "yes",
    alexa: "no",
    aqara: "yes",
    smartthings: "yes",
    note: "iOS 27 knows the type, but it's not confirmed that Apple Home shows it.",
  },
  laundry_dryer: {
    apple: "unknown",
    google: "no",
    alexa: "no",
    aqara: "yes",
    smartthings: "yes",
    note: "iOS 27 knows the type, but it's not confirmed that Apple Home shows it. Google only has it in its developer API so far.",
  },
  speaker: {
    apple: "no",
    google: "yes",
    alexa: "no",
    aqara: "yes",
    smartthings: "yes",
    note: "Apple and Alexa do not show Matter speakers.",
  },
  basic_video_player: {
    apple: "no",
    google: "no",
    alexa: "no",
    aqara: "yes",
    smartthings: "yes",
    note: "TV/media types only show in Aqara Home and SmartThings.",
  },
  temperature_sensor: {
    apple: "yes",
    google: "yes",
    alexa: "yes",
    aqara: "yes",
    smartthings: "yes",
  },
  humidity_sensor: {
    apple: "yes",
    google: "yes",
    alexa: "yes",
    aqara: "yes",
    smartthings: "yes",
  },
  light_sensor: {
    apple: "yes",
    google: "yes",
    alexa: "yes",
    aqara: "yes",
    smartthings: "yes",
  },
  pressure_sensor: {
    apple: "no",
    google: "yes",
    alexa: "no",
    aqara: "yes",
    smartthings: "yes",
    note: "Google Home, Aqara and SmartThings show pressure sensors.",
  },
  flow_sensor: {
    apple: "no",
    google: "yes",
    alexa: "no",
    aqara: "yes",
    smartthings: "yes",
    note: "Google Home, Aqara and SmartThings show flow sensors.",
  },
  air_quality_sensor: {
    apple: "yes",
    google: "yes",
    alexa: "yes",
    aqara: "yes",
    smartthings: "yes",
  },
  tvoc_sensor: {
    apple: "yes",
    google: "yes",
    alexa: "partial",
    aqara: "yes",
    smartthings: "yes",
  },
  carbon_monoxide_sensor: {
    apple: "yes",
    google: "yes",
    alexa: "partial",
    aqara: "yes",
    smartthings: "yes",
  },
  nitrogen_dioxide_sensor: {
    apple: "yes",
    google: "yes",
    alexa: "partial",
    aqara: "yes",
    smartthings: "yes",
  },
  ozone_sensor: {
    apple: "yes",
    google: "yes",
    alexa: "partial",
    aqara: "yes",
    smartthings: "yes",
  },
  formaldehyde_sensor: {
    apple: "partial",
    google: "yes",
    alexa: "partial",
    aqara: "yes",
    smartthings: "yes",
    note: "Apple shows the air quality, not this reading.",
  },
  radon_sensor: {
    apple: "partial",
    google: "yes",
    alexa: "partial",
    aqara: "yes",
    smartthings: "yes",
    note: "Apple shows the air quality, not this reading.",
  },
  pm1_sensor: {
    apple: "partial",
    google: "yes",
    alexa: "partial",
    aqara: "yes",
    smartthings: "yes",
    note: "Apple shows the air quality, not this reading.",
  },
  pm25_sensor: {
    apple: "yes",
    google: "yes",
    alexa: "partial",
    aqara: "yes",
    smartthings: "yes",
  },
  pm10_sensor: {
    apple: "yes",
    google: "yes",
    alexa: "partial",
    aqara: "yes",
    smartthings: "yes",
  },
  carbon_dioxide_sensor: {
    apple: "yes",
    google: "yes",
    alexa: "partial",
    aqara: "yes",
    smartthings: "yes",
  },
  electrical_meter: {
    apple: "no",
    google: "yes",
    alexa: "no",
    aqara: "unknown",
    smartthings: "unknown",
    note: "Google Home shows an ElectricalMeter (0x0514). Apple and Alexa do not show standalone power or energy.",
  },
  electrical_sensor: {
    apple: "no",
    google: "no",
    alexa: "unknown",
    aqara: "yes",
    smartthings: "yes",
    note: "Legacy SolarPower (0x0017) alias. Google does not list it; pick Electrical Meter for consumption.",
  },
  electrical_utility_meter: {
    apple: "no",
    google: "yes",
    alexa: "no",
    aqara: "unknown",
    smartthings: "unknown",
    note: "Matter 1.4 ElectricalUtilityMeter (0x0511) with MeterIdentification, plus the same measurement clusters as Electrical Meter. Google Home lists it.",
  },
  solar_power: {
    apple: "no",
    google: "no",
    alexa: "unknown",
    aqara: "yes",
    smartthings: "yes",
    note: "SolarPower (0x0017) for generation. Aqara and SmartThings show it standalone.",
  },
  battery_storage: {
    apple: "no",
    google: "no",
    alexa: "no",
    aqara: "yes",
    smartthings: "yes",
    note: "Aqara and SmartThings list battery storage; others show battery inside a device.",
  },
  evse: {
    apple: "no",
    google: "no",
    alexa: "no",
    aqara: "yes",
    smartthings: "yes",
    note: "HA, Aqara and SmartThings render EnergyEvse. Bridged EVSE can break Alexa device recognition, keep it off Alexa bridges.",
  },
  contact_sensor: {
    apple: "yes",
    google: "yes",
    alexa: "yes",
    aqara: "yes",
    smartthings: "yes",
  },
  motion_sensor: {
    apple: "yes",
    google: "yes",
    alexa: "yes",
    aqara: "yes",
    smartthings: "yes",
  },
  occupancy_sensor: {
    apple: "partial",
    google: "yes",
    alexa: "yes",
    aqara: "yes",
    smartthings: "yes",
  },
  mode_select: {
    apple: "no",
    google: "no",
    alexa: "no",
    aqara: "no",
    smartthings: "unknown",
    note: "Google Home does not support Mode Select (issue #356).",
  },
  water_valve: {
    apple: "no",
    google: "no",
    alexa: "no",
    aqara: "yes",
    smartthings: "yes",
  },
  pump: {
    apple: "no",
    google: "yes",
    alexa: "no",
    aqara: "yes",
    smartthings: "yes",
    note: "Google Home, Aqara and SmartThings show pumps.",
  },
  rain_sensor: {
    apple: "no",
    google: "no",
    alexa: "no",
    aqara: "yes",
    smartthings: "yes",
    note: "Newer Matter detector type with thin support, Alexa may reject it (issue #365).",
  },
  water_freeze_detector: {
    apple: "no",
    google: "no",
    alexa: "no",
    aqara: "yes",
    smartthings: "yes",
    note: "Newer Matter detector type with thin support, Alexa may reject it (issue #365).",
  },
  water_leak_detector: {
    apple: "yes",
    google: "no",
    alexa: "no",
    aqara: "yes",
    smartthings: "yes",
    note: "Apple added leak sensors in iOS 18.4. Alexa has no capability for it and the 1.4 type can take the whole bridge offline there (issue #365).",
  },
  water_heater: {
    apple: "no",
    google: "no",
    alexa: "unknown",
    aqara: "yes",
    smartthings: "yes",
  },
  water_heater_management: {
    apple: "no",
    google: "no",
    alexa: "unknown",
    aqara: "yes",
    smartthings: "yes",
    note: "Matter 1.4 Water Heater (0x050F) with WaterHeaterManagement Boost/CancelBoost. Aqara and SmartThings list it.",
  },
  generic_switch: {
    apple: "partial",
    google: "no",
    alexa: "yes",
    aqara: "yes",
    smartthings: "yes",
    note: "Best for stateless buttons.",
  },
  doorbell: {
    apple: "no",
    google: "yes",
    alexa: "no",
    aqara: "no",
    smartthings: "unknown",
    note: "Experimental Matter 1.4 Doorbell (0x148). Google Home lists it; other controllers don't know the type and fall back to the plain Switch cluster, if they show it at all.",
  },
  smoke_co_alarm: {
    apple: "yes",
    google: "yes",
    alexa: "yes",
    aqara: "yes",
    smartthings: "yes",
    note: "Apple added smoke/CO alarms in iOS 18.4.",
  },
};

/**
 * RVC Clean Mode ModeTag values from the Matter spec (v1.4.2 § 7.3.7.2).
 * Mirrors @matter/types RvcCleanMode.ModeTag so the frontend doesn't need
 * the full Matter.js dependency.
 */
export const RvcCleanModeModeTag = {
  Auto: 0,
  Quick: 1,
  Quiet: 2,
  LowNoise: 3,
  LowEnergy: 4,
  Vacation: 5,
  Min: 6,
  Max: 7,
  Night: 8,
  Day: 9,
  DeepClean: 16384,
  Vacuum: 16385,
  Mop: 16386,
  VacuumThenMop: 16387,
} as const;

export const domainToDefaultMatterTypes: Partial<
  Record<HomeAssistantDomain, MatterDeviceType[]>
> = {
  alarm_control_panel: ["mode_select", "on_off_plugin_unit"],
  automation: ["on_off_switch"],
  binary_sensor: [
    "contact_sensor",
    "motion_sensor",
    "occupancy_sensor",
    "rain_sensor",
    "smoke_co_alarm",
    "water_freeze_detector",
    "water_leak_detector",
  ],
  button: ["generic_switch"],
  climate: ["thermostat"],
  cover: ["window_covering"],
  event: ["generic_switch", "doorbell"],
  fan: ["air_purifier", "fan"],
  humidifier: ["humidifier_dehumidifier"],
  input_boolean: [
    "on_off_plugin_unit",
    "on_off_switch",
    "mounted_on_off_control",
  ],
  input_select: ["mode_select"],
  lawn_mower: ["robotic_lawn_mower"],
  input_button: ["generic_switch"],
  light: [
    "color_temperature_light",
    "dimmable_light",
    "extended_color_light",
    "on_off_light",
    // Apple only shows wattage on outlet tiles (#484)
    "on_off_plugin_unit",
  ],
  lock: ["door_lock"],
  media_player: ["basic_video_player", "on_off_switch", "speaker"],
  scene: ["on_off_switch"],
  script: ["on_off_switch"],
  sensor: [
    "air_quality_sensor",
    "battery_storage",
    "carbon_dioxide_sensor",
    "carbon_monoxide_sensor",
    "electrical_meter",
    "electrical_sensor",
    "electrical_utility_meter",
    "evse",
    "formaldehyde_sensor",
    "humidity_sensor",
    "light_sensor",
    "nitrogen_dioxide_sensor",
    "ozone_sensor",
    "pm1_sensor",
    "pm25_sensor",
    "pm10_sensor",
    "pressure_sensor",
    "radon_sensor",
    "solar_power",
    "temperature_sensor",
    "tvoc_sensor",
  ],
  select: ["mode_select"],
  siren: ["on_off_plugin_unit"],
  switch: [
    "dishwasher",
    "evse",
    "laundry_dryer",
    "laundry_washer",
    "on_off_plugin_unit",
    "on_off_switch",
    "mounted_on_off_control",
    "pump",
    "water_valve",
  ],
  vacuum: ["robot_vacuum_cleaner"],
  valve: ["water_valve", "on_off_plugin_unit"],
  water_heater: ["water_heater", "water_heater_management", "thermostat"],
};
