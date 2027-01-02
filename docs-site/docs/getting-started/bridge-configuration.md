# Bridge Configuration

Using the User Interface you can set up multiple bridges and configure each to use different filters for your entities.
Each bridge will be completely independent of the others and uses its own port for matter.

## Quick Start with Bridge Wizard

The easiest way to create bridges is using the **Bridge Wizard**:

1. Open the web UI and go to the Bridges page
2. Click the **Wizard** button in the top right
3. Follow the guided steps:
   - Pick a template and the controller you want to pair
   - Enter a name for your bridge. The port is assigned automatically (starting from 5540)
   - Choose the entities: pick areas, domains or labels from a list, or enter a pattern. The preview lists the matching entities
   - Pick the feature flags
4. On the review step, **Create Bridge** creates the bridge and opens its page with the QR code. **Add Another** creates it and starts the next one

After several bridges the wizard lists them with a link to the pairing page of each.

Changed in v2.3.0-alpha.1068. Earlier versions, including Stable v2.2.0, have no preview, ask for domains and area IDs as text, and return to the bridge list after the last step. Open the bridge there to see its QR code.

## A device is missing

Since v2.3.0-alpha.1068: open the **Devices** page, click **Device missing?** and pick the entity. For every bridge you see whether it exposes the entity and if not, why: a filter rule, a disabled mapping, no matching Matter device type and so on. If the bridge does expose it, look at the controller instead.

## Pair the bridge

Open the selected bridge or standalone device. That page shows the QR code and pairing code. Since v2.3.0-alpha.1067 it also lists the steps below for **Apple Home**, **Google Home**, and **Alexa**. Use the section for the hub you are adding.

If the bridge is **already paired**, tap **Add Another Controller** on that page first, then follow the steps for the additional hub.

### Apple Home

Open the Home app. Tap **Add**, then **Add Accessory**. Scan the QR code on that page. If the camera cannot read it, enter the pairing code shown under the QR code. Follow the remaining prompts to finish adding the bridge.

### Google Home

Open the Google Home app. Tap **Add**, then **Device**. Scan the QR code on that page. If the camera cannot read it, enter the pairing code shown under the QR code. Follow the remaining prompts to finish adding the bridge.

### Alexa

Open the Alexa app. Open **Devices**, tap **+**, then **Add Device**. Tap **Matter**. If it is not in the shortcuts, scroll to **Other**, then **Matter**. Tap **Yes**. Tap **Scan QR Code** and scan the QR code on that page. If the camera cannot read it, tap **Try Numeric Code Instead** and enter the pairing code shown under the QR code. Follow the remaining prompts to finish adding the bridge.

## Manual Configuration

You can access the bridge configuration by opening the web UI:

- If you are running the Home Assistant Add On: click on `Open Web UI`
- If you are running the docker container: open `host-ip:port` (default port is 8482 if you didn't change it)

> [!NOTE]
> You can use **one** bridge to connect to **multiple** controllers.
> See [this guide](../guides/connect-multiple-fabrics.md) for details how to set this up.

> [!WARNING]
> Alexa reliably completes pairing only on port `5540`. On another port the pairing usually rolls back about 20 seconds after AddNOC (#401); a few setups paired on other ports, so treat `5540` as the safe choice for the bridge Alexa uses.
>
> Recommended multi-bridge setup: keep one bridge on `5540`, widen its filters to cover every entity Alexa should see, and pair Alexa with it. Other controllers are not limited to `5540`, so they can pair the other bridges or join the `5540` bridge as an extra fabric (see [this guide](../guides/connect-multiple-fabrics.md)).
>
> Alexa may also refuse to pair a bridge with more than about 80-100 devices.
>
> Last resort: shuffle ports to pair several bridges one at a time.
> 1. Create a bridge with port 5540
> 2. Connect your Alexa with that bridge
> 3. Change the port of the bridge
> 4. Verify if it is still working
> 5. Repeat for the next bridge

Every bridge has to have a `name` (string), `port` (number) and `filter` (object) property. The filter property has to
include an `include` (array) and an `exclude` (array) property.

```json
{
  "name": "My Hub",
  "port": 5540,
  "filter": {
    "include": [],
    "exclude": []
  }
}
```

Each include or exclude rule has a `type` and a `value`. By default, an entity only needs to match one include rule (`"includeMode": "any"`). Set `"includeMode": "all"` inside `filter` to require every include rule. For example, combine the `light` domain and the `kitchen` area to expose only kitchen lights.

## Importing and copying bridges

Since v2.2.0, importing an exported bridge preserves `includeMode`. The import preview also lets you select individual bridges from older files without IDs. If two entries have the same ID, remove the duplicate before importing. Leave **Overwrite existing bridges** off to skip bridges already in HAMH.

Cloning creates a new bridge ID and assigns an available port. Since v2.2.0 the copy keeps the original session age limit, serial number suffix and unique ID suffix, and HAMH shortens long names to leave room for ` (Copy)` within the 32-character limit. Earlier versions, including Stable up to v2.1.2, do neither.

## Filter Types

| Type | Description | Example Value |
|------|-------------|---------------|
| `pattern` | Wildcard pattern matching entity IDs. Use `*` as wildcard. | `light.living_room_*` |
| `regex` | Regex tested against entity IDs only. For labels use `entity_label_regex` / `device_label_regex`. | `^light\.(kitchen\|bedroom)_.*` |
| `domain` | Match entities by their domain (the part before the dot). | `light`, `switch`, `sensor` |
| `platform` | Match entities by their integration/platform. | `hue`, `zwave`, `mqtt` |
| `entity_label` | Match entities by their label. Accepts display name or slug. Only checks entity-level labels. | `Voice Control` |
| `device_label` | Match entities by their parent device's label. All entities of that device match. | `smart_home` |
| `entity_label_regex` | Regex tested against entity-label slugs and display names. | `^(matter\|voice).*` |
| `device_label_regex` | Regex tested against device-label slugs and display names. All entities of a matching device are included. | `^(matter\|voice).*` |
| `any_field_regex` | One regex tested against a single-line haystack of all entity fields. Use lookaheads for AND, alternation for OR. | see below |
| `area` | Match entities by their area slug. | `living_room` |
| `entity_category` | Match entities by their category. | `config`, `diagnostic` |
| `device_name` | Match entities by their device name (case-insensitive, wildcards). | `Living Room*` |
| `product_name` | Match entities by their product/model name (case-insensitive, wildcards). | `Hue Color Bulb` |
| `manufacturer` | Match entities by their device manufacturer (case-insensitive, wildcards). Handy for MQTT or other generic integrations. | `*Sonoff*` |
| `device_class` | Match entities by their device class attribute. | `temperature`, `motion` |

> [!NOTE]
> The dropdown in the web UI now shows **tooltips** with detailed descriptions when hovering over each filter type.

> [!WARNING]
> The old `label` filter type is **deprecated**, use `entity_label` or `device_label` instead for clarity.

### Pattern vs Regex

**Pattern** uses simple wildcard matching:
- `*` matches any characters (zero or more)
- Example: `light.living_room_*` matches `light.living_room_lamp`

**Regex** uses full JavaScript regular expressions:
- More powerful for complex patterns
- Example: `^(light|switch)\.kitchen_.*` matches kitchen lights and switches
- Every regex rule is evaluated with a 2 second budget. The filter preview rejects a pattern that takes longer. A running bridge keeps its devices and logs an error, a bridge that starts with such a filter shows as Failed with the reason. Since v2.1.1 such a bridge can be edited or deleted and starts right after an edit that fixes it.

### Any Field Regex

`any_field_regex` runs one regex against a single-line haystack built per entity, with fields joined by spaces:

```
entity_id=... domain=... platform=... area=... entity_category=... device_class=... entity_labels=slug1,slug2 entity_label_names=Display 1,Display 2 device_labels=slug1 device_label_names=Display 1 device_name=... product_name=... manufacturer=...
```

To express AND, stack lookaheads. To express OR, use alternation. Example: include lights in the `living_room` area **or** switches carrying the `voice` label:

```
(?=.*\bdomain=light\b)(?=.*\barea=living_room\b)|(?=.*\bdomain=switch\b)(?=.*\bentity_labels=[^ ]*\bvoice\b)
```

`\b` anchors keep `domain=light` from matching `domain=lightning`. `[^ ]*` keeps the label match inside `entity_labels`, a plain `.*` would also match a device label or name. The same matcher also works in the `exclude` list, just give it the inverse pattern.

### Device Name Filter

The `device_name` filter matches against the device's name (not the entity ID):
- Case-insensitive matching
- Supports `*` wildcard for pattern matching
- Matches against: user-defined name → device name → default name
- Example: `*Philips*` matches all devices with "Philips" in their name

### Product Name Filter

The `product_name` filter matches against the device's model or product name:
- Case-insensitive matching
- Supports `*` wildcard for pattern matching
- Matches against: model → default model
- Example: `Hue*Bulb` matches all devices with a model name containing "Hue" and "Bulb"

### Device Class Filter

The `device_class` filter matches against the entity's `device_class` attribute:
- Exact match (case-sensitive)
- Common device classes: `temperature`, `humidity`, `motion`, `door`, `window`, `battery`, `power`, `energy`, `illuminance`, `pressure`
- Example: `temperature` matches all entities with `device_class: temperature`

The `value` property is a string containing the corresponding value. You can add multiple include or exclude rules which
are then combined.
All entities which match one of the include-rules will be included, but all entities which match one of the exclude
rules will be excluded.

Labels can be applied at the entity level or at the device level:
- Use `entity_label` to match labels assigned directly to entities
- Use `device_label` to match labels assigned to the parent device (all entities of that device will match)
- The old `label` type still works but only matches entity labels, use the new types for explicit control

> [!WARNING]
> A `device_label` filter matches through the parent device, so deleting that device in Home Assistant drops all of its entities from the bridge even when you keep the entities themselves. The `entity_id` does not change, but the label lived on the device, so the entities stop matching. Alexa reacts to the smaller bridge by re-importing every device and dropping room and group assignments; Apple Home is unaffected because it keys on the stable device id ([#407](https://github.com/RiDDiX/home-assistant-matter-hub/issues/407)). To curate safely, put the label on the entities (`entity_label`) instead of the device, or remove the label from just the entities you want to drop. If you must delete a device that a `device_label` filter depends on, expect a one-time Alexa rediscovery and reassign the rooms once afterwards.

You can use either the **display name** (e.g. `My Smart Lights`) or the **slug** (e.g. `my_smart_lights`) as the filter value. The display name is automatically resolved to the correct slug.

> [!TIP]
> Use the **Filter Reference** page in the web UI to browse all available filter values (domains, platforms, entity categories, device classes, device names, product names, labels, and areas) with click-to-copy functionality.

> [!NOTE]
> Changes in Home Assistant, like adding or removing a label, are picked up automatically with the next registry
> refresh, every 60 seconds by default (`--home-assistant-refresh-interval`).

## Examples

### Basic Configuration

```json
{
  "name": "My Hub",
  "port": 5540,
  "filter": {
    "include": [
      {
        "type": "label",
        "value": "my_voice_assist"
      },
      {
        "type": "pattern",
        "value": "light.awesome*"
      }
    ],
    "exclude": [
      {
        "type": "platform",
        "value": "hue"
      },
      {
        "type": "domain",
        "value": "fan"
      },
      {
        "type": "entity_category",
        "value": "diagnostic"
      }
    ]
  }
}
```

### Using Regex for Complex Matching

Match all lights and switches that start with "kitchen" or "living_room":

```json
{
  "name": "Main Rooms",
  "port": 5540,
  "filter": {
    "include": [
      {
        "type": "regex",
        "value": "^(light|switch)\\.(kitchen|living_room)_.*"
      }
    ],
    "exclude": []
  }
}
```

### Using Device Name Filter

Include all entities from Philips devices, exclude IKEA devices:

```json
{
  "name": "Brand Filter",
  "port": 5541,
  "filter": {
    "include": [
      {
        "type": "device_name",
        "value": "*Philips*"
      }
    ],
    "exclude": [
      {
        "type": "device_name",
        "value": "*IKEA*"
      }
    ]
  }
}
```

### Combining Multiple Filter Types

A bigger example using multiple filter types:

```json
{
  "name": "Living Room Hub",
  "port": 5542,
  "filter": {
    "include": [
      {
        "type": "area",
        "value": "living_room"
      },
      {
        "type": "label",
        "value": "voice_control"
      },
      {
        "type": "pattern",
        "value": "light.guest_*"
      }
    ],
    "exclude": [
      {
        "type": "entity_category",
        "value": "diagnostic"
      },
      {
        "type": "entity_category",
        "value": "config"
      },
      {
        "type": "regex",
        "value": ".*_battery$"
      },
      {
        "type": "device_name",
        "value": "*Test*"
      }
    ]
  }
}
```

This configuration:
- **Includes**: All entities in the "living_room" area, entities with the "voice_control" label, and all lights starting with "guest_"
- **Excludes**: Diagnostic and config entities, any entity ending with "_battery", and any device with "Test" in its name

## Feature Flags

Feature flags control advanced behavior of the bridge. Configure them in the **Bridge Settings → Feature Flags** section of the web UI.

> [!WARNING]
> **autoComposedDevices is a BREAKING CHANGE**: Enabling this flag changes the Matter endpoint structure for temperature sensors with auto-mapped humidity/pressure. Controllers will see these as **new devices** and you'll need to re-assign rooms, routines, and voice aliases. Only enable for new bridges or be prepared to reconfigure.

| Feature Flag | Description | Default |
|--------------|-------------|---------|
| `autoComposedDevices` | A temperature sensor with its humidity and pressure sensors becomes one device with a sub-device per reading, battery on the parent. With the flag off, the measurements use separate endpoints. Forces battery, humidity and pressure auto-mapping on, unlocks Composed Sub-Entities and air purifier grouping. **WARNING: Breaking change - see above.** | `false` |
| `autoBatteryMapping` | Automatically combines battery sensors with their parent device. With several battery sensors on one device, the first one that has a value is mapped and kept, even while it is unavailable, until it is removed or disabled; set the battery entity in the entity mapping to choose another | `false` |
| `autoHumidityMapping` | Automatically includes a humidity sensor from the same Home Assistant device as a selected temperature sensor | `true` |
| `autoPressureMapping` | Automatically includes a pressure sensor from the same Home Assistant device as a selected temperature sensor | `true` |
| `autoForceSync` | Check every 90 seconds and push changed states to controllers. Since v2.2.0, **Force Sync** on a running bridge resends all current states even with this flag off. | `false` |
| `coverSwapOpenClose` | Swap open and close commands for all covers on the bridge and report the HA percentage. To swap only the commands, set it per cover in Entity Mapping instead | `false` |
| `coverDoNotInvertPercentage` | Same effect on the numbers as `coverUseHomeAssistantPercentage`, kept for older setups (not Matter-compliant) | `false` |
| `coverUseHomeAssistantPercentage` | Controllers show the same percentage as HA. Exactly 0% and 100% act as open and close. Use this for Alexa (not Matter-compliant) | `false` |
| `includeHiddenEntities` | Include entities marked as hidden in Home Assistant | `false` |
| `stableIdentity` | Stable Device Identity: keeps a device the same in your controller when you rename its entity in Home Assistant. HAMH recognizes the entity by the unique ID that its integration gave it, not by the entity ID. Entities without a unique ID are not covered. Enabling it later does not re-add existing devices. Since v2.1.1 an entity that was gone from Home Assistant for longer than the 5 minute removal grace comes back on its old endpoint number | `false` |
| `serverMode` | Expose a [standalone device](./standalone-devices.md). Use a dedicated bridge for a [robot vacuum](../devices/robot-vacuum.md#how-to-enable-server-mode). Restart the entire HAMH application after changing this flag on an existing bridge. | `false` |
| `appleAdaptiveTemperature` | Enable Apple Home Adaptive Temperature (iOS 26+) on standalone thermostats. Runs the bridge in server mode without changing your `serverMode` setting, exposes a plain `Thermostat` (`0x0301`, no `FanControl` and `OnOff`) with Apple `0x1349` extensions. The bridge identifies itself to controllers as an Aqara Thermostat Hub W200 (vendor id `0x115F`, product id `0x4801`) and Apple Home may show it under that name. Meant for a bridge paired with Apple Home only, other controllers may treat it differently; unofficial, it can stop working with any iOS update. A change takes effect after an app restart, then remove the bridge from Apple Home and pair it again. Turning it off again changes the bridge type back after a restart, so remove and re-pair the bridge in that case too. A bridge saved while the option still wrote Server Mode itself keeps Server Mode until you turn it off by hand. See [Climate](../devices/climate.md#apple-adaptive-temperature-ios-26-opt-in) | `false` |
| `productNameFromNodeLabel` | Report the node label (custom name / entity alias with `preferEntityAlias` / registry name, then `original_name` with `preferEntityRegistryName` / friendly name, or the registry name, then `original_name`, when there is none / entity id) as Matter `productName`. Useful for Aqara controllers that show productName as the device name. A per-entity `customProductName` still wins. | `false` |
| `productNameFromModel` | Report the Home Assistant device model (e.g. `Smart Lock Pro`) as Matter `productName` instead of the `model_id` (e.g. `178`). Apple Home shows `productName` as Model. `customProductName` and `productNameFromNodeLabel` still win ([#507](https://github.com/RiDDiX/home-assistant-matter-hub/discussions/507)) | `false` |
| `preferEntityRegistryName` | Use the entity registry name (or `original_name`) as `nodeLabel` instead of the composed `friendly_name`. HA 2026.4 prefixes `friendly_name` with the device name, breaking voice commands that relied on the short entity name. `customName` still wins. Without it the registry name (or `original_name`) is only used when `friendly_name` is missing. The flag only changes the name sent to Matter: since v2.2.0 the web UI shows the entity name either way. | `false` |
| `preferEntityAlias` | Use the Home Assistant entity alias (entity settings, Voice assistants, Aliases) as `nodeLabel`. With several aliases the first one is used. Home Assistant before 2026.4 does not keep alias order, so use a single alias there. `customName` still wins, the alias ranks above `preferEntityRegistryName`, entities without an alias keep their normal name ([#555](https://github.com/RiDDiX/home-assistant-matter-hub/issues/555)) | `false` |
| `vacuumOnOff` | Add OnOff cluster to vacuum endpoints. Some Alexa setups need this for the vacuum to be discovered. Disabled by default in both Bridge Mode and Server Mode. | `false` |
| `alexaPreserveBrightnessOnTurnOn` | Ignore a 100% brightness command from Alexa within 200 ms of a turn-on for the same light. Workaround for Alexa resetting the brightness to 100% | `false` |
| `useHaRegistrySerial` | Use the Home Assistant device `serial_number` as the Matter serial number when the entity has no `customSerialNumber`. Changing it after pairing can confuse controllers | `false` |
| `coverSliderDebounceMs` | Milliseconds to wait after the last cover position write before it goes to Home Assistant, 0 to 5000. 0 keeps the built-in delay (400 ms, then 150 ms). A value on the cover itself wins | `0` |
| `fanSliderDebounceMs` | Milliseconds to wait after the last fan speed write before it goes to Home Assistant, 0 to 10000. 0 sends every write right away. A value on the fan or climate entity itself wins | `0` |
| `advertiseSpecVersion151` | Alexa pairing diagnostic: mask the Matter version identifiers as 1.5.1 in BasicInformation and the session parameters; the data model stays 1.6. Use on a dedicated test bridge, restart and re-pair after changing ([#449](https://github.com/RiDDiX/home-assistant-matter-hub/issues/449)) | `false` |
| `supportTermsAndConditions` | Alexa pairing diagnostic: advertise the Matter 1.4 TermsAndConditions feature and accept `SetTcAcknowledgements` instead of rejecting it. No terms are enforced. Restart and re-pair after changing ([#449](https://github.com/RiDDiX/home-assistant-matter-hub/issues/449)) | `false` |
| `enableMatterTcp` | Alexa pairing diagnostic: open a Matter TCP listener and advertise TCP next to UDP. Camera bridges do this automatically. Restart and re-pair after enabling, disabling needs a matterhub restart ([#449](https://github.com/RiDDiX/home-assistant-matter-hub/issues/449)) | `false` |
| `fastSessionRecovery` | When a controller drops all subscriptions, clean up the dead session and re-announce after 5 seconds instead of 60. For Google Home devices that go offline after a cancelled subscription ([#386](https://github.com/RiDDiX/home-assistant-matter-hub/issues/386)) | `false` |
| `wedgeWatchdog` | Rotate a session that still has subscriptions while its controller has sent no request for about 45 minutes. For stuck Alexa bridges and older Apple systems, not for Google Home. See [Wedge Watchdog](../devices/robot-vacuum.md#wedge-watchdog) | `false` |
| `composedPrimaryOnParent` | Applies to devices you group yourself with **Composed Sub-Entities** in the entity mapping, and needs `autoComposedDevices` on as well. Puts the primary entity on the parent endpoint instead of on an extra sub-endpoint, so the accessory announces its own device type. Without it the parent is a bare bridged node and Apple Home takes the accessory icon from one of the grouped entities, for example an outlet for a composed light. Automatically composed sensors, air purifiers and climate/fan devices are not affected. Changes the endpoint layout, so restart and re-add the grouped devices in your controller, and try it on one bridge first: Apple Home has been seen to stop listing the grouped entities once the parent carries its own device type ([#469](https://github.com/RiDDiX/home-assistant-matter-hub/issues/469)) | `false` |

## Issues with labels

> [!NOTE]
>
> You can use the label's **display name** (as shown in Home Assistant) directly as the filter value.
> For example, if your label is called "My Smart Lights", you can enter `My Smart Lights` as the value, it will be resolved automatically.
>
> If you prefer, you can still use the **slug** (e.g. `my_smart_lights`). Slugs are always lowercase and use underscores instead of spaces.

> [!WARNING]
>
> - If you renamed a label in Home Assistant, the slug does **not** change. In that case, use the current display name or the original slug.
> - Areas work differently, they still require the slug (e.g. `living_room`, not `Living Room`).
>
> You can retrieve slugs using the following templates in Home Assistant:
>
> - `{{ labels() }}` - returns all labels
> - `{{ labels("light.my_entity") }}` - returns the labels of a specific entity
> - `{{ areas() }}` - returns all areas

If you can't get it working with your labels, you can delete your label and re-create it.
