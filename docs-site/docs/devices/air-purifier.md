# Air Purifier

Air Purifiers from Home Assistant's `fan` domain can be exposed to Matter controllers as Air Purifier devices. By default a `fan` entity shows up as a fan. Set **Matter Device Type** to **Air Purifier** in its Entity Mapping.

## Features

- **On/Off Control** - Turn the air purifier on or off
- **Speed Control** - Adjust fan speed (if supported)
- **Preset Modes** - Auto mode and other presets (if supported)
- **Oscillation (Rocking)** - Maps fan oscillation to the Matter Rocking feature (v2.0.27+)
- **Wind Modes** - Natural Wind and Sleep Wind preset modes (v2.0.27+)
- **HEPA Filter Life Monitoring** - Show filter life remaining in Matter controllers

## HEPA Filter Life Monitoring

Matter's Air Purifier device type includes HEPA Filter Monitoring, which displays the remaining filter life in compatible Matter controllers (Apple Home, Google Home, Alexa).

### Automatic Detection

If your air purifier entity has any of these attributes, filter life monitoring is automatically enabled:

- `filter_life`
- `filter_life_remaining`
- `filter_life_level`

The value should be a percentage (0-100), where 100 = new filter and 0 = needs replacement.

### Using a Separate Sensor Entity

Many Home Assistant integrations expose filter life as a separate sensor entity (e.g., `sensor.air_purifier_filter_life`) instead of an attribute on the fan entity.

To use a separate sensor, configure it in **Entity Mapping**:

1. Go to your Bridge in the Dashboard
2. Find your air purifier entity
3. Click **Edit Mapping**
4. In the **Filter Life Sensor** field, enter your sensor entity ID (e.g., `sensor.luftreiniger_filter_life`)
5. Save the mapping

The sensor should provide a percentage value (0-100).

### Template Sensor Workaround

If your sensor does not report a percentage, create a template sensor that does and set it as **Filter Life Sensor** in the Entity Mapping.

Do not add `filter_life` to the fan through `homeassistant.customize`. Home Assistant does not evaluate templates there, so the filter stays at 100%.

## Change Indication

The filter monitoring automatically sets the `changeIndication` attribute based on filter life:

| Filter Life | Change Indication | Meaning |
|-------------|-------------------|---------|
| > 20% | **Ok** | Filter is fine |
| 6% - 20% | **Warning** | Filter life is low |
| 5% or less | **Critical** | Filter needs immediate replacement |

## Example Entity

```yaml
# Example air purifier entity with filter life attribute
fan.living_room_air_purifier:
  state: "on"
  attributes:
    percentage: 50
    preset_mode: "auto"
    preset_modes:
      - "auto"
      - "sleep"
      - "turbo"
    filter_life: 85  # 85% remaining
    supported_features: 15
```

## Compatibility

| Controller | Filter Life Display |
|------------|---------------------|
| Apple Home | ✅ Shows filter status |
| Google Home | ✅ Shows filter status |
| Amazon Alexa | ⚠️ Limited support |

## Composed Air Purifier

Since v2.0.27, air purifiers that share a Home Assistant device with temperature or humidity sensors can be exposed as a **Matter Composed Device** (per Matter spec section 9.4.4). This creates a parent endpoint with sub-endpoints for the air purifier, temperature and humidity, allowing controllers to display all readings in one unified device.

Composed air purifiers are automatically created when `autoComposedDevices` is enabled in Bridge Settings, the fan is mapped as Air Purifier, and it shares a device with temperature/humidity sensors or has them set in its Entity Mapping.

Since v2.2.0-alpha.1053 the options to restore the fan speed on power on (`fanRestoreSpeedOnPowerOn`) and to delay the fan slider (`fanSliderDebounceMs`) also work for a composed air purifier. Earlier versions, including Stable up to v2.1.2, ignore them there.

---

## Oscillation & Wind Modes

Since v2.0.27, air purifiers properly support:

- **Oscillation (Rocking)**, If your fan supports oscillation (`OSCILLATE` in `supported_features`), it is exposed as the Matter Rocking feature
- **Natural Wind**, Maps the "Natural" or "Nature" preset mode to Matter's naturalWind feature
- **Sleep Wind**, Maps the "Sleep" preset mode to Matter's sleepWind feature

Other preset names can be mapped with **Natural Wind Presets** and **Sleep Wind Presets** in the Entity Mapping (`fanWindPresets`). Before v2.2.0-alpha.1053, including Stable up to v2.1.2, the dialog hides both fields once **Air Purifier** is selected. Fill them in first there, the values are kept.

These features were previously missing from the air purifier device type.

---

## Troubleshooting

### Filter life not showing

1. Check that your sensor provides a numeric percentage value (0-100)
2. Verify the sensor entity ID is correct in Entity Mapping
3. Remove and re-add the device in your Matter controller (device capabilities changed)

### Filter always shows 100%

The sensor value might not be updating. Check in Home Assistant Developer Tools > States that the sensor is returning the correct value.
