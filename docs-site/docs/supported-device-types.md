# Supported Device Types

All device types Home-Assistant-Matter-Hub supports, with their capabilities, controller compatibility, and configuration options.

---

## Quick Reference

| Home Assistant Domain | Matter Device Type |
|-----------------------|-------------------|
| `light` | Light (OnOff / Dimmable / Extended Color) |
| `switch`, `input_boolean` | On/Off Plug-in Unit (switch overrides: Dishwasher, Laundry Washer, Laundry Dryer, EV Charger, Pump, Water Valve) |
| `lock` | Door Lock |
| `cover` | Window Covering |
| `climate` | Room Air Conditioner (with fan modes), otherwise Thermostat |
| `fan` | Fan, On/Off Plug-in Unit without speed control |
| `sensor` | Temperature / Humidity / Pressure / Flow / Illuminance / Air Quality / Electrical Meter / Battery |
| `weather` | Temperature + Humidity + Pressure (composed) |
| `binary_sensor` | Contact / Occupancy / Smoke/CO / OnOff Sensor |
| `media_player` | Speaker, Basic Video Player for TVs |
| `valve` | Water Valve |
| `vacuum` | Robotic Vacuum Cleaner |
| `lawn_mower` | Robotic Vacuum Cleaner |
| `water_heater` | Thermostat (Heating) |
| `select`, `input_select` | Mode Select |
| `alarm_control_panel` | Mode Select |
| `event` | Generic Switch |
| `siren`, `remote` | On/Off Plug-in Unit |
| `button`, `input_button` | On/Off Plug-in Unit, pressed when turned on |
| `automation`, `script`, `scene` | On/Off Plug-in Unit, triggers when turned on |
| `humidifier` | Fan (with humidity control) |

> [!NOTE]
> Controller compatibility varies by device type and firmware version. Not all controllers support all Matter device types. Check the official documentation below for current support status.

---

## Controller Compatibility Links

- **Alexa**: [Matter Support Documentation](https://developer.amazon.com/en-US/docs/alexa/smarthome/matter-support.html#device-categories-and-clusters)
- **Google Home**: [Supported Devices](https://developers.home.google.com/matter/supported-devices#device_type_and_control_support)
- **Apple Home**: [Matter Accessories](https://support.apple.com/en-us/102135)

---

## Detailed Device Types

### Lights (`light`)

Home Assistant lights are mapped to the appropriate Matter light type based on supported features.

| HA Features | Matter Device Type | Capabilities |
|-------------|-------------------|--------------|
| On/Off only | OnOffLight | Power control |
| Brightness | DimmableLight | Power + brightness |
| Color temp | ExtendedColorLight | Power + brightness + temperature |
| RGB/HS/XY | ExtendedColorLight | Full color control |

**Supported Attributes:**
- `brightness` (0-255) → Matter Level (0-254)
- `color_temp_kelvin` → Matter Color Temperature (mireds)
- `rgb_color` / `hs_color` / `xy_color` → Matter Hue/Saturation or XY

**Power & Energy Measurement:**
- Lights can optionally report electrical power and energy consumption via Matter clusters
- Lights are no longer auto-mapped. You must set `powerEntity` / `energyEntity` explicitly via Entity Mapping
- A light that used to show an energy readout may drop it after upgrading, add the mapping back to restore it ([#374](https://github.com/RiDDiX/home-assistant-matter-hub/issues/374))

**Controller Notes:**
- All major controllers support all light types
- Color temperature range may differ between HA and Matter specifications

See [Light Guide](./devices/light.md) for detailed setup, color conversion, and troubleshooting.

---

### Switches & Booleans (`switch`, `input_boolean`)

Mapped to **OnOffPlugInUnit** - a simple on/off controllable outlet.

**Supported Actions:**
- Turn on
- Turn off
- Toggle

**Power & Energy Measurement:**
- Switches can optionally report electrical power and energy consumption via Matter clusters
- Auto-mapped from HA power/energy sensor entities on the same device
- Manual mapping via Entity Mapping: `powerEntity`, `energyEntity`

**Use Cases:**
- Smart plugs
- Relays
- Virtual switches
- Helper booleans

---

### Locks (`lock`)

Mapped to **DoorLock** with PIN code support where available.

**Supported Actions:**
- Lock (no PIN required)
- Unlock (PIN required if configured)
- Unlatch / Unbolt (when HA entity supports `OPEN` feature)

**Supported States:**
- `locked` → Matter Locked
- `locking` → keeps the previous state until the lock confirms (since v2.2.0-alpha.1052, Matter Locked in earlier versions)
- `unlocked` / `unlocking` → Matter Unlocked
- `open` / `opening` → Matter Unlatched

**Feature Flags:**
- **PIN Credentials** - Set the PIN on the Lock Credentials page. Controllers can add more users, up to ten (since v2.2.0-alpha.1036).
- **Lock without PIN** - Locking is always allowed, only unlock requires PIN
- **Unlatch (Unbolting)** - Automatically enabled when HA lock supports `OPEN` feature. Maps to `lock.open` action. Apple Home has no Unlatch button, its Unlock opens the latch.

**Controller Notes:**
- PIN code entry may not be supported by all controllers
- Some controllers may require additional confirmation for unlock
- Google Home has disabled voice unlock for Matter locks (Google policy)
- Apple Home shows no Unlatch button. On a lock with Unbolting, its Unlock pulls the latch (#514)

See [Lock Guide](./devices/lock.md) for PIN credentials, unlatch setup, and troubleshooting.

---

### Covers (`cover`)

Mapped to **WindowCovering** supporting position and tilt control.

**Supported Features:**
| HA Feature | Matter Capability |
|------------|------------------|
| `open` / `close` | Open/Close commands |
| `set_position` | Lift percentage (0-100%) |
| `set_tilt_position` | Tilt percentage (0-100%) |
| `stop` | Stop movement |

**Feature Flags (Bridge Settings):**
| Flag | Description |
|------|-------------|
| `coverDoNotInvertPercentage` | Skip percentage inversion (not Matter compliant) |
| `coverUseHomeAssistantPercentage` | Display HA percentages in Matter (Alexa-friendly) |
| `coverSwapOpenClose` | Swap open/close commands for all covers and report the HA percentage. Per cover in Entity Mapping it swaps only the commands |

**Supported Device Classes:**
- `blind`
- `curtain`
- `shade`
- `shutter`
- `awning`
- `window`
- `garage` (limited support)

See [Cover Guide](./devices/cover.md) for percentage mapping, feature flags, and troubleshooting.

---

### Climate (`climate`)

Mapped to **Room Air Conditioner** when the entity has fan modes, otherwise to **Thermostat**, with heating, cooling, and auto modes.

**Supported HVAC Modes:**
| HA Mode | Matter SystemMode |
|---------|------------------|
| `off` | Off |
| `heat` | Heat |
| `cool` | Cool |
| `heat_cool` | Auto |
| `auto` | Heat or Cool, Auto only if the entity also has `heat_cool` plus `heat` or `cool` |
| `dry` | Dry |
| `fan_only` | FanOnly |

> **Important:** Matter's "Auto" mode means automatic switching between heat/cool based on temperature. This matches HA's `heat_cool` mode, NOT the `auto` mode which typically means "device decides".

**Supported Attributes:**
- `current_temperature` → Local Temperature (falls back to setpoint if unavailable)
- `temperature` → Setpoint (single setpoint modes)
- `target_temp_high` / `target_temp_low` → Setpoints
- `hvac_action` → Running State (active heating/cooling display)
- `min_temp` / `max_temp` → Thermostat limits

> **Auto display needs `hvac_action`:** Under Auto, controllers show whether the device is heating or cooling right now from the running state, which HAMH maps from HA `hvac_action`. ACs that do not publish `hvac_action` (many IR / SmartIR blasters) leave it empty, so Apple Home falls back to comparing the temperature against the setpoints and may show Cooling then flip to Heating once the target is reached, even while the AC keeps cooling ([#309](https://github.com/RiDDiX/home-assistant-matter-hub/issues/309)).

**Feature Variants (auto-detected from HA hvac_modes):**
- **Heating Only**: Heat-only TRVs, water heaters, exposes only `Heating` feature
- **Cooling Only**: Cool-only ACs, exposes only `Cooling` feature
- **Heating + Cooling**: Devices with `heat` and `cool` but no `heat_cool`, exposes `Heating` + `Cooling` without AutoMode. Apple Home won't show Auto button, preventing mode flipping.
- **Full HVAC (AutoMode)**: Devices with `heat_cool` in hvac_modes, exposes `Heating` + `Cooling` + `AutoMode` with dual setpoints
- **heat_cool-only zones** *(new in v2.0.27)*: Devices with `heat_cool` but no explicit `heat` or `cool` mode (e.g. zoned ACs), exposes `Heating` + `Cooling` without AutoMode. The `controlSequenceOfOperation` dynamically switches between `CoolingOnly` and `HeatingOnly` based on `hvac_action`. ([#207](https://github.com/RiDDiX/home-assistant-matter-hub/issues/207))

> **New in v2.0.20:** AutoMode is now only exposed when the device supports `heat_cool` (dual setpoint) in Home Assistant. Devices with only `auto` mode (single setpoint, device decides) no longer get AutoMode, which previously caused Apple Home to send conflicting commands and mode flipping.

> **New in v2.0.27:** Devices with `auto` + `cool` but no explicit `heat` mode (e.g. SmartIR ACs) no longer crash with a Matter conformance error. The `controlSequenceOfOperation` is now dynamically set to `CoolingOnly` or `HeatingOnly` instead of `CoolingAndHeating` for devices without AutoMode capability. ([#28](https://github.com/RiDDiX/home-assistant-matter-hub/issues/28))

This prevents Alexa from rejecting commands on single-capability thermostats ([#136](https://github.com/RiDDiX/home-assistant-matter-hub/issues/136)).

**Temperature Display Unit:**
The `ThermostatUserInterfaceConfiguration` cluster exposes your HA temperature unit preference (°C or °F) to Matter controllers.

See [Climate Guide](./devices/climate.md) for detailed feature variants, mode mapping, and troubleshooting.

---

### Fans (`fan`)

Mapped to **Fan** device with speed and direction control.

**Supported Features:**
| HA Feature | Matter Capability |
|------------|------------------|
| On/Off | FanControl On/Off |
| Speed percentage | FanControl SpeedPercent |
| Preset modes | FanControl FanMode |
| Direction | FanControl AirflowDirection |
| Oscillation | FanControl Rocking |

**Wind Modes:**
| Feature | Description |
|---------|-------------|
| **Oscillation** | Maps `oscillating` attribute to Matter Rocking |
| **Natural Wind** | Maps "Natural" preset mode to naturalWind |
| **Sleep Wind** | Maps "Sleep" preset mode to sleepWind |

**Entity Mapping:**
- Can be mapped to **Air Purifier** device type via Entity Mapping UI
- Air Purifier supports `filterLifeEntity` for HEPA filter monitoring

**Speed Mapping:**
- HA percentage (0-100%) → Matter percentage (0-100)
- Named presets mapped to Low/Medium/High/Auto

---

### Sensors (`sensor`)

Various sensor types mapped based on `device_class`. `unit_of_measurement` is only used to convert values. Besides the types below, `power`, `energy`, `voltage` and `current` sensors are exposed as ElectricalMeter and `battery` sensors as BatteryStorage.

#### Temperature Sensor
- **Device Class:** `temperature`
- **Units:** `°C`, `°F`
- **Matter Type:** TemperatureSensor

#### Humidity Sensor
- **Device Class:** `humidity`, `moisture`
- **Units:** `%`
- **Matter Type:** HumiditySensor

#### Pressure Sensor
- **Device Class:** `pressure`, `atmospheric_pressure`
- **Units:** `hPa`, `mbar`, `kPa`, `Pa`, `bar`, `cbar`, `psi`, `inHg`, `mmHg`
- **Matter Type:** PressureSensor

#### Flow Sensor
- **Device Class:** `volume_flow_rate`
- **Units:** `m³/h`, `L/min`, `L/h`, `gal/min`, `gpm`. Since v2.2.0-alpha.1053 also `m³/min`, `m³/s`, `L/s`, `mL/s`, `ft³/h`, `ft³/min`, `gal/h`, `gal/d`. Older versions read those as `m³/h`
- **Matter Type:** FlowSensor

#### Illuminance Sensor
- **Device Class:** `illuminance`
- **Units:** `lx`
- **Matter Type:** IlluminanceSensor

#### Air Quality Sensors
| Device Class | Matter Cluster |
|--------------|----------------|
| `aqi` | AirQuality |
| `pm1` | PM1 Concentration |
| `pm25` | PM2.5 Concentration |
| `pm10` | PM10 Concentration |
| `carbon_dioxide` | CO2 Concentration |
| `carbon_monoxide` | CO Concentration |
| `nitrogen_dioxide` | NO2 Concentration |
| `ozone` | Ozone Concentration |
| `radon` | Radon Concentration |
| `volatile_organic_compounds`, `volatile_organic_compounds_parts` | TVOC Concentration |

#### Auto Sensor Grouping

HAMH can automatically expose related readings from the same Home Assistant device. Each measurement has its own Matter endpoint.

| Feature Flag | Description |
|--------------|-------------|
| `autoBatteryMapping` | Combines battery sensor with the primary sensor (default: disabled) |
| `autoHumidityMapping` | Includes a separate humidity endpoint (default: enabled) |
| `autoPressureMapping` | Includes a separate pressure endpoint (default: enabled) |

You can also manually assign sensors via **Entity Mapping**:
- `batteryEntity`, Battery sensor entity ID
- `humidityEntity`, Humidity sensor entity ID
- `pressureEntity`, Pressure sensor entity ID

See [Temperature & Humidity Sensor](./devices/temperature-humidity-sensor.md) for detailed setup instructions.

---

### Weather (`weather`)

Mapped to **TemperatureSensor** with Humidity and Pressure measurement clusters stacked on one device. A weather entity's state is the text condition (e.g. `sunny`), so the readings come from its attributes.

**Supported Attributes:**
- `temperature` + `temperature_unit` → Temperature
- `humidity` (%) → Humidity
- `pressure` + `pressure_unit` (`hPa`, `mbar`, `inHg`, `mmHg`) → Pressure (converted to hPa)

**Behavior:**
- On by default. A `weather.*` entity matching your bridge filter is exposed automatically. Use the per-entity `disabled` mapping to suppress one you do not want.
- Humidity and Pressure are optional; a missing reading reports no value instead of zero.

**Controller Notes:**
- Temperature and Humidity work where the standalone sensor types do (Apple, Google, Alexa).
- Pressure is Google-only. Apple Home does not display barometric pressure and Alexa does not support the Pressure cluster.
- The three measurements are stacked on a single TemperatureSensor device. How each controller renders the extra clusters is not yet community-tested.

---

### Binary Sensors (`binary_sensor`)

Mapped based on `device_class` attribute.

| Device Class | Matter Device Type | Controller Display |
|--------------|-------------------|--------------------|
| `running`, `plug`, `power`, `battery_charging`, `light` | OnOffSensor | On/Off |
| `door`, `window`, `garage_door`, `opening`, `lock` | ContactSensor | Open/Closed |
| `cold` | Contact Sensor (default) | Open/Closed |
| `battery`, `heat`, `connectivity`, `problem`, `safety`, `sound`, `tamper`, `update`, `vibration` | ContactSensor | Open/Closed |
| `motion`, `moving` | OccupancySensor (PIR) | Motion detected/Clear |
| `occupancy`, `presence` | OccupancySensor (PhysicalContact) | Occupied/Clear |
| `moisture` | Contact Sensor (default) | Open/Closed |
| `smoke` | SmokeCoAlarm (Smoke) | Alarm |
| `carbon_monoxide`, `gas` | SmokeCoAlarm (CO) | Alarm |
| Other / unset | OnOffSensor | On/Off |

> [!NOTE]
> Leak (`moisture`) and freeze (`cold`) `binary_sensor`s default to a Matter 1.3 Contact Sensor, which keeps Alexa bridges stable. The Matter 1.4 Water Leak, Water Freeze, and Rain detector types are opt-in per entity via the device-type override ([#365](https://github.com/RiDDiX/home-assistant-matter-hub/issues/365)).

---

### Media Players (`media_player`)

Mapped to **Speaker** with volume and playback control, TVs (`device_class: tv`) to **Basic Video Player**.

**Supported Features:**
- On/Off
- Volume control (0-100%, on the Speaker type)
- Mute (on the Speaker type it takes the place of On/Off, only when the player does not support both turn on and turn off)
- Play/Pause
- Stop
- Next/Previous track

**Device Type Override:**
Media players can be overridden to other device types via Entity Mapping. For example, mapping a media player to **OnOffPlugInUnit** (switch) makes it appear as a simple on/off switch in controllers like Alexa, useful when you only need power control.

**Controller Notes:**
- Media player support in Matter is limited
- Not all controllers support all features
- Best support in Apple Home

---

### Events (`event`)

Mapped to **GenericSwitch** device.

**Supported Use Cases:**
- Doorbells
- Button events
- Remote control button presses

**Behavior:**
- Events from HA `event.*` entities are forwarded as Matter GenericSwitch position changes
- Controllers can react to button press events

**Doorbell Override (experimental):**
An `event` entity (typically `device_class: doorbell`) can be switched to the Matter **Doorbell** type (0x148) via the Entity Mapping UI. It carries the same momentary Switch cluster, only the device type changes. Google Home lists 0x148 as a doorbell; other controllers don't know the type and fall back to the Switch cluster, if they show the device at all. The default stays GenericSwitch, and switching an already-paired entity needs a re-pair.

---

### Buttons (`button`, `input_button`)

Mapped to **OnOffPlugInUnit**, used as a push button.

**Behavior:**
1. Controller sends "turn on" command
2. `button.press` (or `input_button.press`) runs in HA
3. The device keeps showing "off", a button has no on state

---

### Scenes (`scene`)

Mapped to **OnOffPlugInUnit** with activate-only behavior.

**Behavior:**
- Turning "on" activates the scene
- State always shows as "off" after activation

---

### Scripts (`script`)

Mapped to **OnOffPlugInUnit**.

**Behavior:**
- Turning "on" executes the script
- State always shows as "off" (scripts are momentary actions)

> **Note:** Scripts that are hidden in Home Assistant are skipped, unless **Include Hidden Entities** (`includeHiddenEntities`) is on for the bridge.

---

### Valves (`valve`)

Mapped to **WaterValve** device.

**Supported Actions:**
- Open valve
- Close valve

**Controller Support:**
- Apple Home: | Limited
- Google Home: | Limited
- Alexa: | Limited

---

### Humidifiers (`humidifier`)

Mapped to **Fan** device with humidity control.

> Note: Matter does not have a native humidifier device type. The Fan device type is used as the closest match, with the FanControl cluster mapped to humidity level.

**Supported Features:**
- On/Off
- Target humidity (as fan speed percentage)
- Auto mode (if available modes include "auto")

---

### Vacuums (`vacuum`)

Mapped to **RoboticVacuumCleaner**.

**Supported Features:**
- Start/Stop cleaning
- Return to dock
- Operating mode (Idle, Cleaning)
- Room selection (if supported by vacuum)
- Cleaning mode selection (Sweeping, Mopping, Sweeping and mopping, Mopping after sweeping)
- Battery level (if available)

**Entity Mapping Options:**
| Option | Description |
|--------|-------------|
| `roomEntities` | Array of button entity IDs for room selection (Roborock) |
| `batteryEntity` | External battery sensor entity (Roomba, Deebot) |
| `cleaningModeEntity` | Select entity for cleaning mode (Dreame, Ecovacs, etc.) |
| `suctionLevelEntity` | Select entity for suction level, adds Quiet/Max intensity toggles to Apple Home's extra features panel |
| `mopIntensityEntity` | Select entity for mop intensity / water level, adds mop intensity modes to Apple Home's extra features panel |

**Feature Flags (Bridge Settings):**
| Flag | Description |
|------|-------------|
| `serverMode` | Expose as standalone device (required for Apple Home/Alexa) |

**Important Limitations:**
- **Server Mode recommended** - For full voice command support (Siri, Alexa)
- **Server Mode = up to 10 devices per bridge** - The first one sets the node name and type. More than one is experimental, so keep the vacuum alone for Apple Home and Alexa
- **Apple Home** requires iOS/tvOS/AudioOS 18.4+ on all Home hubs
- **Google Home** has limited RVC support, basic start/stop works, room selection and cleaning modes may vary

See [Robot Vacuum Guide](./devices/robot-vacuum.md) for detailed setup instructions.

> **Note:** `lawn_mower` entities are mapped to the RVC automatically (start/pause/dock, battery) ([#301](https://github.com/RiDDiX/home-assistant-matter-hub/issues/301)).

---

### Alarm Control Panel (`alarm_control_panel`)

Mapped to **ModeSelectDevice** (0x0027). Each alarm state becomes a selectable mode.

**Supported Modes:**
- Disarmed
- Armed Home
- Armed Away
- Armed Night
- Armed Vacation
- Armed Custom Bypass

**Behavior:**
- Changing mode from a controller calls the corresponding `alarm_control_panel.alarm_*` action in HA
- Current mode reflects the entity's current alarm state
- For controllers without ModeSelect support, such as Apple Home, set the Matter Device Type to On/Off Plug-in Unit: turning "on" arms the alarm, turning "off" disarms it

**Controller Notes:**
- Matter does not have a native alarm panel device type, so ModeSelect is used as the closest match
- Voice commands like "Hey Siri, set alarm to Armed Away" may not work, use the controller app to switch modes

---

### Select / Input Select (`select`, `input_select`)

Mapped to **ModeSelectDevice** (0x0027). Each option in the select entity becomes a selectable mode.

**Behavior:**
- Each option is exposed as a numbered mode
- Changing mode from a controller calls `select.select_option` in HA
- Current mode reflects the entity's current state

**Use Cases:**
- Washing machine programs
- HVAC operation modes
- Irrigation zones
- Scene selectors
- Any entity with a fixed list of options

**Configuration:** No special setup needed. `select` and `input_select` entities matching your bridge filter are automatically exposed. You can also manually assign the `Mode Select` device type via Entity Mapping.

---

### Automations (`automation`)

Mapped to **OnOffPlugInUnit**.

**Behavior:**
- Turning "on" triggers the automation once (`automation.trigger`)
- Turning "off" does nothing, the device always shows "off"

---

### Remotes (`remote`)

Mapped to **OnOffPlugInUnit**.

**Behavior:**
- Turning "on" calls `remote.turn_on` in HA
- Turning "off" calls `remote.turn_off` in HA
- State reflects the remote entity's on/off state

---

### Sirens (`siren`)

Mapped to **OnOffPlugInUnit**.

**Supported Actions:**
- Turn on → `siren.turn_on`
- Turn off → `siren.turn_off`

**Behavior:**
- State reflects the siren entity's on/off state in HA
- Appears as a simple on/off device in all controllers

**Controller Notes:**
- Supported by all major controllers (Apple Home, Google Home, Alexa, SmartThings) as a standard on/off device

---

### Dishwashers, Washers and Dryers (Entity Mapping Override)

Available as a **device type override** for `switch` entities via the Entity Mapping UI: **Dishwasher** (0x0075), **Laundry Washer** (0x0073) and **Laundry Dryer** (0x007C). Each has an OperationalState cluster and an OnOff cluster with DeadFrontBehavior, as the spec asks.

Map the appliance's power switch. A power switch only knows on and off, so if the same device also has a state sensor, the state comes from that and a machine that's on but idle shows as stopped. It is found automatically, no setup needed. Found are the enum sensors from Home Connect (`operation_state`), SmartThings (`*_machine_state`), Miele (`status`) and LG ThinQ (`current_state`).

When a cycle ends (running or paused, then stopped or error) the endpoint sends the OperationCompletion event, so a controller can tell you the laundry is done.

**HA State → Matter OperationalState Mapping:**
| HA State | Matter State |
|----------|-------------|
| `off`, `idle`, `standby`, `complete`, `finished`, `inactive`, `ready`, `delayedstart`, `stop`, `programmed`, `waiting_to_start`, `program_ended`, `program_interrupted`, `end`, `running_end`, `done`, `initial`, `power_off`, `reserved` | Stopped |
| `on`, `running`, `active`, `drying`, `washing`, `run`, `aborting`, `in_use`, `detecting`, `prewash`, `soaking`, `add_drain`, `dispensing`, `rinsing`, `softening`, `steam_softening`, `spinning`, `refreshing`, `cooling`, `cool_down`, `night_dry` | Running |
| `paused`, `pause`, `actionrequired`, `rinse_hold` | Paused |
| `error`, `failure`, `power_fail` | Error |

From the power switch, anything else counts as Stopped. From a state sensor, a value not in the table (Miele's `not_connected`, for example) keeps the last state, and `on` counts as Stopped (Miele says `on` when the machine is idle). `unavailable` and `unknown` always keep the last state, so a short outage doesn't end a cycle.

**Supported Commands:**
- **Start** → `homeassistant.turn_on`
- **Stop** → `homeassistant.turn_off`
- **Resume** → `homeassistant.turn_on`
- **Pause** → Not supported (returns error)

Start and stop go to the power switch, so they power the machine on or off. Starting a program is not possible over Matter yet.

**Controller Notes:**
- **Google Home**: Dishwasher and Laundry Washer. The dryer is only in Google's developer API so far
- **Amazon Alexa**: lists the dishwasher, but wants Dishwasher Mode and Temperature Control, which HAMH doesn't expose yet. No washer or dryer
- **Aqara Home**: all three
- **Samsung SmartThings**: all three
- **Apple Home**: iOS 27 lists all three as native types, but it's not confirmed yet that the Home app shows them. iOS 26 and older don't

---

## Entity Mapping Customization

You can override the default device type mapping per entity using the Entity Mapping UI.

**Available Override Types:**
- OnOffLight
- DimmableLight
- ColorTemperatureLight
- ExtendedColorLight
- OnOffPlugInUnit, DimmablePlugInUnit
- OnOffSwitch (now produces a real 0x0100 On/Off Light with an OnOff server that controllers render as a switch, instead of the old no-op plug; opt-in users need a one-time re-pair. All controllers treat 0x0100 as a light, so Alexa's "turn off all lights" will toggle it too) ([#380](https://github.com/RiDDiX/home-assistant-matter-hub/issues/380))
- MountedOnOffControl (experimental Matter 1.4 type 0x010F. SmartThings and Aqara show it as a real switch; Apple, Google and Alexa don't know the type yet and are expected to fall back to the plug subset the endpoint also advertises, not yet verified on real devices) ([#380](https://github.com/RiDDiX/home-assistant-matter-hub/issues/380))
- DoorLock (since v2.2.0-alpha.1052 only for `lock` entities)
- WindowCovering
- Thermostat
- Fan
- AirPurifier
- RobotVacuumCleaner, RoboticLawnMower (shows up as a robot vacuum)
- Humidifier/Dehumidifier
- Speaker
- BasicVideoPlayer
- HumiditySensor, TemperatureSensor, PressureSensor, LightSensor, FlowSensor
- ContactSensor, MotionSensor, OccupancySensor
- AirQualitySensor, BatteryStorage, TVOCSensor
- PM1 Sensor, PM2.5 Sensor, PM10 Sensor, Carbon Dioxide (CO₂) Sensor, Carbon Monoxide (CO) Sensor, Nitrogen Dioxide (NO₂) Sensor, Ozone (O₃) Sensor, Formaldehyde (HCHO) Sensor, Radon Sensor (Air Quality Sensor endpoints carrying the single concentration cluster, for `sensor` entities that report one pollutant. Google, Aqara and SmartThings show them, Alexa partially; Apple shows the reading for CO, CO₂, PM2.5, PM10, TVOC, NO₂ and ozone, and only the air quality for the others)
- ElectricalMeter, ElectricalUtilityMeter, SolarPower (and the older ElectricalSensor, which does the same)
- EV Charger (EVSE)
- WaterValve, Pump
- WaterHeater
- WaterHeaterManagement, "Water Heater with Boost (Matter 1.4)", the 0x050F device type with the WaterHeaterManagement (Boost / CancelBoost), WaterHeaterMode and heating Thermostat clusters. Opt-in: Aqara and SmartThings list 0x050F, the other controllers don't, and switching an already-paired entity to it needs a re-pair
- Dishwasher, Laundry Washer, Laundry Dryer
- GenericSwitch, ModeSelect
- Doorbell (experimental 0x148 for `event` entities. Google Home lists it; other controllers don't know the type yet and fall back to the momentary Switch cluster the endpoint also carries. Switching an already-paired entity needs a re-pair)
- SmokeCO Alarm, Water Leak Detector, Water Freeze Detector, Rain Sensor

**Use Cases:**
- Map a `media_player` to OnOffPlugInUnit for simple on/off switch in Alexa
- Map a `fan` to Air Purifier type for HEPA filter monitoring
- Map a `switch` to Pump type
- Map an appliance's power `switch` to Dishwasher, Laundry Washer or Laundry Dryer for OperationalState support
- Force a specific light type

> **Note:** Entity mapping changes take effect as soon as you save them. No bridge restart is required.

---

## Known Controller Limitations

### Google Home

#### Light Brightness Reset After Extended Off Period

**Issue:** When a light has been off for several minutes (typically 5+), turning it on via Google Home may set brightness to 100% instead of the last used value.

**Cause:** This is Google Home behavior after a subscription renewal. The bridge accepts Google's brightness commands without the `transitionTime` field, so it carries out what Google sends.

**Workaround - Home Assistant Blueprint:**

Create a blueprint that stores brightness on turn-off and restores it on turn-on:

<details>
<summary>Click to expand Blueprint YAML</summary>

```yaml
blueprint:
  name: Matter/Google - Restore brightness after delayed ON
  description: >
    Workaround for Google Home / Matter bridge behavior that turns lights on at 100%
    after being off for a while. Stores brightness on turn_off and restores it on
    turn_on if the light was off for at least X minutes.
  domain: automation
  input:
    light_target:
      name: Light entity
      selector:
        entity:
          domain: light
    brightness_store:
      name: Helper to store last brightness (input_number, 1..255)
      selector:
        entity:
          domain: input_number
    off_minutes_threshold:
      name: Minutes off before restore
      default: 5
      selector:
        number:
          min: 1
          max: 120
          mode: slider
          step: 1
    restore_only_if_100pct:
      name: Only restore if Google turned it on at ~100%
      description: If enabled, restore only when current brightness is very high (>=250).
      default: true
      selector:
        boolean: {}

mode: restart

trigger:
  - platform: state
    entity_id: !input light_target
    from: "on"
    to: "off"
    id: turned_off
  - platform: state
    entity_id: !input light_target
    from: "off"
    to: "on"
    id: turned_on

variables:
  light_entity: !input light_target
  store_entity: !input brightness_store
  minutes_threshold: !input off_minutes_threshold
  only_if_100: !input restore_only_if_100pct

action:
  - choose:
      - conditions:
          - condition: trigger
            id: turned_off
        sequence:
          - variables:
              prev_brightness: "{{ trigger.from_state.attributes.get('brightness') }}"
          - condition: template
            value_template: "{{ prev_brightness is number and prev_brightness|int > 0 }}"
          - service: input_number.set_value
            target:
              entity_id: "{{ store_entity }}"
            data:
              value: "{{ prev_brightness|int }}"
      - conditions:
          - condition: trigger
            id: turned_on
        sequence:
          - delay: "00:00:02"
          - variables:
              was_off_seconds: >
                {{ (trigger.to_state.last_changed - trigger.from_state.last_changed).total_seconds() | int }}
              threshold_seconds: "{{ (minutes_threshold | int) * 60 }}"
              current_brightness: "{{ state_attr(light_entity, 'brightness') | int(0) }}"
              saved_brightness: "{{ states(store_entity) | int(0) }}"
          - condition: template
            value_template: >
              {{ was_off_seconds >= threshold_seconds and saved_brightness > 0
              and (not only_if_100 or current_brightness >= 250) }}
          - service: light.turn_on
            target:
              entity_id: "{{ light_entity }}"
            data:
              brightness: "{{ saved_brightness }}"
```

</details>

**Setup:**
1. Create an `input_number` helper for each light (range 1-255) and set it to the brightness to use until the light has been turned off once
2. Import the blueprint or create an automation with the YAML above
3. Configure: select your light entity and the corresponding helper

**Alternative:** Use voice commands ("Hey Google, dim the lights to 50%") which work reliably.

#### Cover Automations Not Available

**Issue:** Window covering devices (blinds, shutters, curtains) cannot be used as actions in Google Home Automations. When selecting a cover device, "no actions available" is shown.

**Cause:** This is a Google Home limitation with Matter WindowCovering devices. The same issue affects native Matter blinds (e.g., Smartwings).

**Workarounds:**
1. Use Google Home Routines with voice commands ("Hey Google, close [cover name]")
2. Create Home Assistant scripts and expose them as switches via HAMH
3. Use Home Assistant automations instead of Google Home automations

---

### Amazon Alexa / Echo Devices

#### Light Brightness Reset on Turn-On

**Issue:** After a subscription renewal (approximately every 5 minutes), Alexa may reset light brightness to 100% when turning on a light, even if it was previously dimmed to a different level.

**Cause:** This is an Alexa-side behavior where Echo devices send an explicit `moveToLevel(254)` command immediately after the `on()` command following a new subscription.

**Evidence:**
- The same behavior occurs with other Matter bridges
- Logs show Alexa explicitly sending `level: 254` after `on()` commands
- This does NOT happen immediately after dimming, only after subscription renewal

**Workaround:** There is currently no bridge-side workaround for this Alexa behavior. Use voice commands ("Alexa, dim the lights to 50%") which work reliably.

---

## Requesting New Device Types

Before requesting a new device type, please verify:

1. The device type exists in the [Matter Specification](https://handbook.buildwithmatter.com/how-it-works/device-types/)
2. Your controller supports the device type
3. There isn't an existing mapping that works

To request a new device type, [open a feature request](https://github.com/RiDDiX/home-assistant-matter-hub/issues/new?labels=enhancement) with:
- Home Assistant domain and device class
- Desired Matter device type
- Your use case
- Which controller(s) you use
