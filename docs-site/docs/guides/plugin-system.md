# Plugin System

Home Assistant Matter Hub supports plugins that register additional Matter devices on the bridge. Plugins can provide virtual devices or integrate third-party services.

## Installing a Plugin

### From npm

1. Open the **Plugins** page in the HAMH web UI
2. Enter the npm package name (e.g., `hamh-plugin-example`)
3. Click **Install**
4. Restart the bridge to load the plugin

The name takes a version or tag, not a URL or path, and npm runs without the hub's tokens in its environment.

### From a local `.tgz` file

Upload a packaged plugin via the API:

```bash
curl -X POST http://localhost:8482/api/plugins/upload \
  -H "Content-Type: application/octet-stream" \
  --data-binary @hamh-plugin-example-1.0.0.tgz
```

### From a local folder (development)

Link a local plugin directory:

```bash
curl -X POST http://localhost:8482/api/plugins/install-local \
  -H "Content-Type: application/json" \
  -d '{"path": "/path/to/your/plugin"}'
```

This creates a symlink. Once a plugin is loaded, changes to its source only apply after a restart of the app (add-on or container). A bridge restart keeps running the loaded copy. Note that locally linked plugins are not added to the internal `package.json` dependencies, they rely on the symlink persisting. This method is intended for development only.

Since v2.1.1, installing, uploading, linking or removing plugins needs a login unless the request comes through Home Assistant ingress or from an address in `--http-ip-whitelist`. Without a login these calls answer 403, so add `-u user:password` once a login is set.

## Backing up plugin settings

Use **Full Backup (with Identity)** or a stored backup in **Settings → Backup & Restore**. Keep the ZIP private because it can contain plaintext passwords and tokens. A **Config Backup** omits plugin settings.

Since v2.2.0, HAMH writes pending plugin changes before creating a full backup. When restoring, choose the options that match what you want to recover.

- **Restore Matter identities** restores the selected bridges' plugin files, including built-in settings such as the camera configuration.
- **Restore app-wide data** restores the saved web login, app settings and lock credentials when present, and can restart all bridges. Up to v2.3.0-alpha.1068 it also restores the saved device identities, later versions do that with **Restore Matter identities**. Since v2.2.0, full backups also contain external plugin settings, and this option restores them for matching package names. Install the packages you need on the destination first. HAMH leaves the installed package list and each package's automatic startup setting unchanged. Earlier versions, including Stable up to v2.1.2, do not back up these settings.

## Writing a Plugin

A plugin is an npm package that exports a class implementing the `MatterHubPlugin` interface.

### Minimal Structure

```
my-plugin/
  package.json
  index.js
```

**package.json:**

```json
{
  "name": "hamh-plugin-my-plugin",
  "version": "1.0.0",
  "main": "index.js",
  "type": "module",
  "hamhPluginApiVersion": 1
}
```

The `hamhPluginApiVersion` field declares which plugin API version your plugin targets. HAMH logs a warning if this doesn't match the current API version.

**index.js:**

```javascript
export default class MyPlugin {
  name = "hamh-plugin-my-plugin";
  version = "1.0.0";

  async onStart(context) {
    await context.registerDevice({
      id: "my-device-1",
      name: "My Device",
      deviceType: "temperature_sensor",
      clusters: [
        {
          clusterId: "temperatureMeasurement",
          attributes: { measuredValue: 2150 },
        },
      ],
    });
  }

  async onShutdown() {
    // Clean up timers, connections, etc.
  }
}
```

### Plugin Lifecycle

| Hook | When | Purpose |
|------|------|---------|
| `onStart(context)` | Bridge starts | Register devices, set up connections |
| `onConfigure()` | After all devices registered | Restore persistent state |
| `onShutdown(reason?)` | Bridge stops | Clean up resources |
| `getConfigSchema()` | On demand | Provide config UI schema |
| `onConfigChanged(config)` | User updates config | Apply new configuration |

### PluginContext API

The `context` object passed to `onStart` provides:

- **`registerDevice(device)`**, Register a Matter device on the bridge
- **`unregisterDevice(deviceId)`**, Remove a previously registered device
- **`updateDeviceState(deviceId, clusterId, attributes)`**, Push attribute updates to a device
- **`registerDomainMapping(mapping)`**, Map an HA domain to a Matter device type (see [Domain Mappings](#domain-mappings))
- **`storage`**, Persistent key-value store (survives restarts)
- **`log`**, Scoped logger (`info`, `warn`, `error`, `debug`)
- **`bridgeId`**, ID of the bridge this plugin is attached to
- **`homeAssistant`**, The bridge's Home Assistant connection (`url` and `accessToken`), can be undefined

### Supported Device Types

| Key | Matter Device |
|-----|--------------|
| `on_off_light` | On/Off Light (0x0100) |
| `dimmable_light` | Dimmable Light (0x0101) |
| `color_temperature_light` | Color Temperature Light (0x0102) |
| `extended_color_light` | Extended Color Light (0x010D) |
| `on_off_plugin_unit` | On/Off Plug-in Unit (0x010A) |
| `dimmable_plug_in_unit` | Dimmable Plug-in Unit (0x010B) |
| `temperature_sensor` | Temperature Sensor (0x0302) |
| `humidity_sensor` | Humidity Sensor (0x0307) |
| `pressure_sensor` | Pressure Sensor (0x0305) |
| `flow_sensor` | Flow Sensor (0x0306) |
| `light_sensor` | Light Sensor (0x0106) |
| `occupancy_sensor` | Occupancy Sensor (0x0107) |
| `contact_sensor` | Contact Sensor (0x0015) |
| `air_quality_sensor` | Air Quality Sensor (0x002C) |
| `thermostat` | Thermostat (0x0301) |
| `door_lock` | Door Lock (0x000A) |
| `fan` | Fan (0x002B) |
| `air_purifier` | Air Purifier (0x002D) |
| `window_covering` | Window Covering (0x0202) |
| `generic_switch` | Generic Switch (0x000F) |
| `water_leak_detector` | Water Leak Detector (0x0043) |

Up to v2.3.0-alpha.1056 `occupancy_sensor`, `thermostat`, `window_covering` and `generic_switch` mounted without their main cluster and could not report anything. Now `thermostat` supports heating and cooling, `window_covering` supports lift with a position, and `generic_switch` turns `currentPosition` 1 and 0 into press events. A `lockState` that the plugin pushes to a `door_lock` also goes out as a lock operation event.

### Custom endpoints (advanced)

If the device type or cluster you need is not in the table above, a plugin can supply its own matter.js `EndpointType` via `endpointType` instead of `deviceType`. This lets you expose any Matter device type, including ones with custom clusters and your own command handlers (a `Behavior` subclass), without changes to HAMH core.

```typescript
import { OnOffLightDevice } from "@matter/main/devices";

const MyDeviceType = OnOffLightDevice.with(MyCustomBehavior); // your Behavior with command handlers

await context.registerDevice({
  id: "my-device-1",
  name: "My Device",
  endpointType: MyDeviceType, // provide this OR deviceType, not both
  clusters: [], // optional initial attribute state
});
```

:::warning matter.js instance matters
A live `EndpointType` only works if it comes from the exact same matter.js instance the backend runs. The backend bundles `@matter/*`, while externally installed plugins live in a separate folder and resolve their own copy, so a live `endpointType` from an external package will not attach. Plugins that pass live matter.js objects therefore ship as built-ins (see below). External plugins are best for the `deviceType` + cluster-data flow, which crosses the boundary as plain data.
:::

### Built-in plugins

Some device types need a live matter.js `EndpointType` (custom clusters and command handlers), which only works from inside the backend bundle. These ship as built-in plugins. They show up in the Plugins page like any other plugin and are configured there; nothing to install.

Plugins run on standard bridges only. A bridge with Server Mode enabled hosts no plugins at all, including the built-in camera; the Plugins page lists it with a note saying so. If every bridge you have is in Server Mode, create a standard bridge and put the camera there. Apple Home does not render Matter cameras; as of 2026 SmartThings is the only controller that does.

A built-in plugin registers no devices until it is actually configured: the camera waits for camera entity ids, the security plugin for at least one trigger list or a source alarm panel, and vesync for account credentials and at least one device switched on. Until then nothing appears on your controllers, and once you save a real config the devices mount without a bridge restart. Disabling a plugin removes its mounted devices right away and the choice is stored per bridge, so a disabled plugin stays disabled across restarts until you enable it again.

**Camera** exposes a Home Assistant camera as a Matter Camera (0x0142). It implements the Matter `WebRtcTransportProvider` flow and bridges HA's WebRTC. To configure it, open the Plugins page and click the camera plugin (or its gear icon). A settings dialog opens; fill in the cameras and save:

| Setting | Description |
|---------|-------------|
| `cameras` | Camera entity ids, comma-separated, e.g. `camera.front,camera.garage`. This is the only field you need to set. Copy the ids from HA as they are, an id HA can't accept (uppercase, a hyphen) is skipped with a warning. |
| `haUrl` | Optional. Leave empty to reuse the bridge's Home Assistant connection. Only set it to point at a different HA. |
| `haToken` | Optional. Leave empty to reuse the bridge's connection, or set a long-lived token to match a custom `haUrl`. |
| `sensorWidth` / `sensorHeight` | Optional. Video sensor size in pixels reported to controllers. Default 1920 and 1080. |
| `maxFps` | Optional. Maximum frame rate reported to controllers. Default 30. |

Plugin config is stored per bridge, so set the cameras on each bridge that should expose them. Upgrading from a build before this split resets the config once, so re-enter the cameras after updating.

SmartThings live view needs Matter over TCP: the WebRTC offer the camera sends is far larger than Matter's UDP message size, so the stream stalls over UDP alone. A bridge with cameras configured turns on a Matter TCP listener on the bridge's operational port automatically, both on start and after you save the camera list. Host networking already covers this; a strict firewall must allow TCP on the bridge port. The TCP capability is advertised to every controller on that bridge, so if another controller misbehaves with it, keep the cameras on a dedicated bridge.

Live view answers now travel back to the controller: after the camera computes its SDP answer, the bridge invokes the `answer` command on the controller's `WebRtcTransportRequestor` cluster over the same session, so the handshake completes instead of stalling with the answer discarded. The answer SDP already carries the camera's gathered ICE candidates, so no separate candidate trickle is sent from our side.

Experimental. Until the [#373](https://github.com/RiDDiX/home-assistant-matter-hub/issues/373) fix no controller could ever get a picture, for four reasons: the camera rejected SmartThings' video stream allocation (it always sends watermark and OSD flags), every live view request failed with a ConstraintError (Matter 1.5 wants the session to name a video stream), the bridge offered VP8 where Matter cameras and go2rtc use H.264, and it answered the request only after pulling HA's stream, well past the roughly 2 s a controller waits. Now the request is answered at once and the SDP answer follows on the requestor. A loopback test where a matter.js controller does what SmartThings' camera driver describes (allocates a stream, offers audio and H.264 video bundled) gets video and audio end to end. Real SmartThings hardware still has to confirm it, and as of 2026 only SmartThings renders Matter cameras.

Setting up a stream asks Google's STUN server for the host's public address. If the host can't reach it, each side waits up to 5 s, so the first picture can take about 10 s.

A 1440p keyframe arrives as a burst of several hundred UDP packets. The bridge asks for a 4 MB socket receive buffer, which HAOS allows. Other Docker hosts cap it at `net.core.rmem_max`, often about 208 KB. If a high resolution camera stays black there, raise it with `sysctl -w net.core.rmem_max=4194304`. The `HA peer UDP receive buffer` log line shows what the bridge got.

Live view uses the ProvideOffer flow. SolicitOffer is refused with `RESOURCE_EXHAUSTED`, the bridge can't push an offer of its own yet. When the controller or HA stops answering for about 10 s, the bridge ends the live view by itself, and a snapshot HA doesn't deliver fails after 15 s instead of hanging.

**Security** is experimental and turns the bridge into a small alarm system for setups that have no alarm integration. It registers four exclusive mode switches (Home, Away, Night, Vacation) and an Alarm contact sensor. Arming is turning a mode switch on, from any controller or by voice: "Alexa, turn on Away". Turning the active switch off disarms, and all switches off means disarmed; the plugin turns the other three off whenever one goes on. The Alarm sensor opens while the alarm is tripped, so controller automations can react to it. There is no PIN: anything that can flip the mode switches can also disarm, so expose them only to controllers you trust.

Arming waits out the exit delay, then the mode's setters are invoked (each entity gets its domain's `turn_on`, so scripts and scenes run and switches turn on). While armed, `door`/`window`/`garage_door`/`opening` binary sensors get the entry delay; every other trigger class trips instantly. A trip turns on the mode's alerts plus the Always list and opens the Alarm sensor. After the trigger time the alarm returns to the state it was tripped from (the armed mode, or disarmed for a 24h trip while disarmed) and siren/switch/light alerts get a `turn_off` (scripts and scenes do not); a trigger time of 0 keeps it tripped until disarm. A 24h trip while disarmed with a trigger time of 0 has no single Matter-side clear: arm any mode and disarm again to reset it. The armed state is persisted, so a restart mid-armed comes back armed. Trigger events during a Home Assistant connection gap are lost; the connection resubscribes on its own once HA is back. Alerts of a trip that happens in such a gap are not lost: they are replayed on reconnect while the alarm is still triggered, and a newer trip cancels an older pending silence for the same entity. A silence or a mode's setters that hit such a gap are not lost: due `turn_off` calls are persisted until Home Assistant confirms them, and held setters are replayed on reconnect if that mode is still armed.

Every entity field is a comma-separated list, deduplicated on parse. Alert lists accept only `siren`, `switch` and `light` (turned off again when the alarm clears) plus `script` and `scene` (fire-only); entities from any other domain are dropped with a warning.

| Setting | Description |
|---------|-------------|
| `exitDelaySeconds` | Delay before an armed mode takes effect. Default 60, 0 disables. |
| `entryDelaySeconds` | Delay for perimeter (door/window/garage door/opening) sensors while armed. Default 60, 0 disables. |
| `triggerTimeSeconds` | How long the alarm stays tripped before returning to the state it was tripped from. Default 120, 0 keeps it tripped until disarm. |
| `sourceAlarmPanel` | Optional existing `alarm_control_panel.*` entity to mirror instead of running an independent alarm. |
| `homeSetters` / `awaySetters` / `nightSetters` | Entities invoked when that mode is reached, comma-separated. |
| `offSetters` | Entities invoked on disarm. |
| `homeTriggers` / `awayTriggers` / `nightTriggers` | Sensors that trip the alarm in that mode. |
| `homeAlerts` / `awayAlerts` / `nightAlerts` | Entities turned on when the alarm trips in that mode. Siren/switch/light and script/scene only. |
| `vacationSetters` / `vacationTriggers` / `vacationAlerts` | Independent lists; left empty they use the Away lists. |
| `triggers24h` | Trip the alarm in every state including disarmed, never with entry delay. Smoke, gas, water leak. |
| `alerts24h` | Entities turned on when a 24h trigger trips. Same domains as the mode alerts. |
| `alwaysAlerts` | Master alert list, fired on every trip in addition to the tier's alerts. |
| `haUrl` / `haToken` | Optional. Set both to point the plugin at a different Home Assistant; one without the other is ignored with a warning. Left empty the plugin dials its own socket with the bridge's credentials (the bridge connection itself is not reused). |

Arm and disarm calls carry no alarm code. A panel that requires a code for arming or disarming rejects those calls; the bridge logs the failure and the switches fall back to the panel's real state. The `armed_custom_bypass` state is not mapped and leaves the Matter view unchanged.

Known limits: changing `haUrl`/`haToken` while silences or setters are still pending can replay them against the new Home Assistant, and a silence that keeps failing is retried on every reconnect without a cap. Both are on the list for the next revision.

If you already run Alarmo or another alarm integration, keep it as the source of truth and set `sourceAlarmPanel` to its `alarm_control_panel.*` entity. The four Matter switches and Alarm contact sensor then follow the panel's initial state and subsequent `state_changed` events. Matter switch writes call `alarm_arm_home`, `alarm_arm_away`, `alarm_arm_night`, `alarm_arm_vacation`, or `alarm_disarm` on that entity. Local trigger, setter, alert, and silence logic stays inactive while a source panel is configured.

**VeSync** is the cloud behind Levoit, Cosori and Etekcity devices. The plugin signs in with your account email and password and talks to the VeSync cloud. There is no local control: these devices have no LAN API. Open the Plugins page, click vesync, enter the email and password, and save. Open the dialog again after a few seconds. It now lists one switch per device found on the account. Switch on the devices you want and save. They mount without a bridge restart. Devices stay hidden until switched on. The status line shows sign-in problems. Devices the plugin cannot handle yet are named in the dialog.

| Setting | Description |
|---------|-------------|
| `email` | The account you use in the VeSync app. |
| `password` | Hidden in the settings dialog and stored in the bridge's plugin configuration file. Full downloads and stored backups include this file with the password in plain text. Keep those backups private. A config-only backup omits the file. |
| `pollInterval` | Seconds between cloud polls. Default 60, from 30 to 3600. Raised on its own when polling would exceed the daily VeSync request quota of 3200 plus 1500 per device. That quota is shared with every other bridge and integration on the account. |
| Device switch | One per device found on the account, labeled with the device name. Off by default. |

A Cosori Dual Blaze TwinFry (CAF-TF101S or CAF-TF102S) becomes one on/off plug per basket, named Left and Right. A Dual Blaze (CAF-P583S) or TurboBlaze (CAF-DC601S) becomes one plug. The plug is on while a program is loaded, running or paused, and it turns off when the cook ends. Turning it off ends the cook. Turning it on does nothing and snaps back. The plugin never starts a cook remotely, because EU units refuse a remote start and a voice assistant should not switch on a heating appliance. Use the off transition for a "food is ready" automation.

Etekcity outlets and wall switches (ESW01, ESW03, ESW10, ESW15, ESWL01, ESWL03, WHOGPLUG, BSDOG and similar smart plugs) become an on/off plug. Levoit air purifiers (Core 200S, 300S, 400S and 600S, LV-RH131S, Vital 100S and 200S, EverestAir, Sprout) become a Matter air purifier with on/off and fan speed. Tower and pedestal fans (LTF-F422S, LPF-R432S) become a fan with speed. Auto mode cannot be selected from a controller. A purifier running in auto shows a low speed. Humidifiers (Levoit Classic 200S and 300S, Dual 200S, LV600S, OasisMist, Superior 6000S, Sprout) become an on/off plug plus a humidity sensor.

Not supported yet: bulbs, the ESWD16 dimmer, the two-socket outdoor plug, the 7A plug, LV-PUR131S, the thermostat, and the older CS137 and CS158 fryers. Accounts with two-factor sign-in cannot be used. Experimental: the request formats are ported from the pyvesync project and checked against captures of the real app, but ending a cook on a TwinFry has not been confirmed on real hardware yet. An offline device shows as unreachable. Since v2.1.1, devices also show as unreachable after three failed polls in a row.

Same rules as the other built-ins: standard bridges only, config per bridge, nothing registers until configured, and disabling removes the devices at once.

Plugin authors: `air_purifier` (Air Purifier, 0x002D) is a supported device type. A `fanControl` cluster needs `fanModeSequence` in the initial attributes, or the endpoint does not mount.

### Cluster IDs

Use Matter.js behavior key names as cluster IDs. Common ones:

| Cluster ID | Description |
|-----------|------------|
| `onOff` | On/Off state |
| `levelControl` | Brightness level |
| `colorControl` | Color (hue/saturation/temperature) |
| `pressureMeasurement` | Pressure (in 0.1 kPa units) |
| `flowMeasurement` | Flow rate (in 0.1 m³/h units) |
| `windowCovering` | Window covering position and motion |
| `temperatureMeasurement` | Temperature (in 0.01°C units) |
| `relativeHumidityMeasurement` | Relative humidity (in 0.01% units) |
| `booleanState` | Binary state (open/closed) |
| `occupancySensing` | Occupancy detection |
| `fanControl` | Fan speed and mode |
| `doorLock` | Lock state |

:::note matter.js 0.18
Since v2.0.59 (v2.1.0-alpha.930) the bridge runs matter.js 0.18. It checks initial attributes more strictly, so a value outside its spec range keeps the device from mounting, and some clusters select fewer features by default (for example `doorLock`). After updating, check that your devices still show up in the bridge's device list.
:::

### Handling Controller Commands

When a Matter controller writes an attribute (e.g., turns a light on), your device's `onAttributeWrite` callback is called:

```typescript
await context.registerDevice({
  id: "my-light",
  name: "My Light",
  deviceType: "on_off_light",
  clusters: [
    { clusterId: "onOff", attributes: { onOff: false } },
  ],
  onAttributeWrite: async (clusterId, attribute, value) => {
    if (clusterId === "onOff" && attribute === "onOff") {
      console.log(`Light turned ${value ? "on" : "off"}`);
      // Forward to your actual hardware/service
    }
  },
});
```

### Persistent Storage

Use `context.storage` to persist data across restarts:

```typescript
// Save
await context.storage.set("lastState", { temperature: 21.5 });

// Restore
const saved = await context.storage.get("lastState");
```

### Plugin Config Schema

Plugins can provide a JSON-schema-like config for the UI:

```typescript
getConfigSchema() {
  return {
    title: "My Plugin Config",
    properties: {
      pollingInterval: { type: "number", title: "Polling Interval (ms)" },
      apiKey: { type: "string", title: "API Key" },
    },
  };
}

async onConfigChanged(config) {
  this.pollingInterval = config.pollingInterval ?? 30000;
}
```

## Domain Mappings

Plugins can register domain mappings to tell HAMH how to handle HA entity domains that are not natively supported. Call `context.registerDomainMapping()` during `onStart`:

```javascript
async onStart(context) {
  // Map all "number" entities to dimmable lights
  context.registerDomainMapping({
    domain: "number",
    matterDeviceType: "dimmable_light",
  });
}
```

The `matterDeviceType` must be one of the [Supported Device Types](#supported-device-types). Since v2.2.0 `dimmable_plug_in_unit` works here too, older versions need `dimmable_plugin_unit` in a domain mapping. Plugin domain mappings are checked after user-configured overrides but before the built-in domain table, they only apply to domains that HAMH does not already handle. Since v2.2.0 `door_lock` is refused here, it only works for `lock` entities.

If multiple plugins register the same domain, the last one wins (a warning is logged).

## Cloud Provider / Device Source Plugins

Plugins can integrate external cloud services by discovering devices, polling for state, and forwarding controller commands. See `examples/hamh-plugin-cloud-mock/` for a full working example that demonstrates:

- Device discovery from an external API
- Periodic polling for state changes
- Forwarding Matter controller commands to the cloud API
- Storing API tokens securely via `context.storage` (never logged)
- Config schema for polling interval and credentials

Replace the `MockCloudApi` class with your real provider's SDK to build a production plugin.

## Error Handling

Plugins run in-process with a safety wrapper:

- **Timeout**: Each lifecycle call has a 10-second timeout
- **Circuit breaker**: 3 consecutive failures auto-disable the plugin
- **Recovery**: Use the **Reset** button in the Plugins UI to re-enable a disabled plugin
- **Unhandled rejections**: Fire-and-forget promises from plugins are caught at the process level and logged without crashing HAMH

The bridge continues running even if a plugin fails. See `examples/hamh-plugin-broken/` for a test plugin that exercises various failure modes.

## Troubleshooting

| Problem | Solution |
|---------|----------|
| Plugin not loading after install | Restart the bridge, plugins load on startup |
| "Circuit breaker tripped" | Check logs for the error, fix the issue, then click Reset |
| Device not appearing in controller | Verify `deviceType` is in the supported list above |
| Attribute updates ignored | Ensure `clusterId` matches a behavior key (e.g., `onOff`, not `OnOff`) |
| Plugin crashes on start | Check that `onStart` doesn't throw, wrap risky code in try/catch |

## API Reference

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/plugins` | GET | List plugins per bridge |
| `/api/plugins/installed` | GET | List installed packages |
| `/api/plugins/install` | POST | Install from npm (`{ packageName }`) |
| `/api/plugins/upload` | POST | Install from uploaded `.tgz` (binary body) |
| `/api/plugins/install-local` | POST | Link local folder (`{ path }`) |
| `/api/plugins/uninstall` | POST | Uninstall package (`{ packageName }`) |
| `/api/plugins/:bridgeId/:pluginName/enable` | POST | Enable a plugin |
| `/api/plugins/:bridgeId/:pluginName/disable` | POST | Disable a plugin |
| `/api/plugins/:bridgeId/:pluginName/reset` | POST | Reset circuit breaker |
| `/api/plugins/:bridgeId/:pluginName/config-schema` | GET | Get config schema |
| `/api/plugins/:bridgeId/:pluginName/config` | POST | Update config (`{ config }`) |
