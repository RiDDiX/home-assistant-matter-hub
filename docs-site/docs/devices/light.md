# Light

Home Assistant lights are automatically mapped to the appropriate Matter light type based on the entity's `supported_color_modes` attribute.

## Device Type Selection

| HA Color Modes | Matter Device Type |
|----------------|-------------------|
| None / `onoff` only | OnOffLight |
| `brightness` (no color/temp) | DimmableLight |
| `color_temp` (no HS/RGB/XY) | ExtendedColorLight (XY + ColorTemperature) |
| `hs`, `rgb`, `xy`, `rgbw`, `rgbww` | ExtendedColorLight (XY + ColorTemperature + HueSaturation) |
| `color_temp` + any color mode | ExtendedColorLight (XY + ColorTemperature + HueSaturation) |

> **Note:** Color-temperature-only lights use `ExtendedColorLight` internally (not `ColorTemperatureLightDevice`) to avoid Matter.js initialization issues. The behavior is identical, controllers still show a color temperature slider.

## Features

- **On/Off**, Power control via `light.turn_on` / `light.turn_off`
- **Brightness**, HA brightness (0-255) mapped to Matter Level (0-254)
- **Hold to dim**, sent as one long `transition` that ends when the button is released. It only looks smooth on lights that support transitions. Since v2.3.0-alpha.1064
- **Hold to change color**, sent as one step per second with a `transition` until the button is released. A hue without a release ends after 5 minutes. Since v2.3.0-alpha.1065
- **Color Temperature**, HA `color_temp_kelvin` mapped to Matter Color Temperature (mireds). Min/max range taken from `min_color_temp_kelvin` / `max_color_temp_kelvin` attributes
- **Color (Hue/Saturation)**, HA `hs_color`, `rgb_color`, `xy_color`, `rgbw_color`, or `rgbww_color` converted to Matter Hue/Saturation
- **Battery**, Optional battery level from entity attribute or mapped sensor
- **Adaptive Lighting**, Color changes while light is off are staged and merged on turn-on, by an On or by setting a brightness, which switches the light on as well (`executeIfOff` + `pendingColorStaging`). Up to v2.3.0-alpha.1063, and in Stable up to v2.2.0, only an On does

## Power & Energy Measurement

Lights can optionally report electrical power and energy consumption via Matter clusters:

- **Manual mapping** via Entity Mapping UI: `powerEntity`, `energyEntity`

Lights no longer pick up power/energy sensors automatically. Electrical clusters on a light endpoint break Aqara, so a light that previously showed an energy readout may drop it after upgrading. Re-add it by setting `powerEntity` / `energyEntity` explicitly on that light in the Entity Mapping dialog (#374).

### Apple Home shows wattage only on outlets

Apple Home (iOS 27) only shows live wattage on an outlet's tile, a light with the same power sensor shows nothing ([#484](https://github.com/RiDDiX/home-assistant-matter-hub/issues/484)). Switches already map to an outlet.

To get it for a light, set its **Matter Device Type** to **On/Off Plug-in Unit**. You lose brightness and color. **Show As -> Light** in the Home app brings the light icon back.

Apple's Energy view only lists devices paired directly, so bridged devices count towards the total but don't get their own entry.

## Entity Mapping Options

| Option | Description |
|--------|-------------|
| `batteryEntity` | Battery sensor entity ID (manual, or auto-detected with `autoBatteryMapping`) |
| `powerEntity` | Power measurement sensor entity ID (manual only, not auto-mapped for lights, see #374) |
| `energyEntity` | Energy measurement sensor entity ID (manual only, not auto-mapped for lights, see #374) |

## Color Conversion

The bridge converts between HA and Matter color formats:

| HA Attribute | Conversion |
|-------------|------------|
| `hs_color` | Direct HS → Matter Hue/Saturation |
| `rgb_color` | RGB → HS → Matter |
| `xy_color` | XY → HS → Matter |
| `rgbw_color` | RGBW → HS → Matter |
| `rgbww_color` | RGBWW → HS → Matter |

When setting color from a controller, Matter Hue/Saturation is converted back to HA `hs_color` format.

## Compatibility

| Controller | On/Off | Brightness | Color Temp | Full Color |
|------------|--------|------------|------------|------------|
| Apple Home | ✅ | ✅ | ✅ | ✅ |
| Google Home | ✅ | ✅ | ✅ | ✅ |
| Amazon Alexa | ✅ | ✅ | ✅ | ✅ |

## Troubleshooting

### Light turns on at 100% brightness (Google Home)

After a subscription renewal (~5 minutes), Google Home may set brightness to 100% when turning on a light. This is a Google Home behavior, not a bridge issue. See [Supported Device Types](../supported-device-types.md#light-brightness-reset-after-extended-off-period) for a Home Assistant Blueprint workaround.

### Light turns on at 100% brightness (Alexa)

Alexa may send an explicit `moveToLevel(254)` after turning on a light following subscription renewal. There is currently no bridge-side workaround for this Alexa behavior.

### Color temperature range differs

Matter and HA may have different min/max color temperature ranges. The bridge uses the entity's `min_color_temp_kelvin` and `max_color_temp_kelvin` attributes. If your controller shows a different range, check these attributes in HA Developer Tools.

### Battery level not showing

1. Ensure the entity has a `battery` or `battery_level` attribute, or configure `batteryEntity` in Entity Mapping
2. The battery sensor must return a numeric 0-100 value
3. You may need to remove and re-add the device in your controller after enabling battery support
