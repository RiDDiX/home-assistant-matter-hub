# Frequently Asked Questions

## I've got connectivity issues, what can I do?

Please follow the [troubleshooting guide](./guides/connectivity-issues.md).

## Why do I see IPv4 addresses in the logs if Matter requires IPv6?

Seeing an IPv4 address like `udp://10.0.40.151:5541` in the pairing log is **normal and expected**. Controllers like Amazon Echo run in a dual-stack environment and may open sessions over IPv4 while still using IPv6 for discovery and fabric communication.

If pairing works and devices remain reachable, everything is functioning correctly. There is no "IPv6 only" indicator in the logs.

**Important for VLAN setups:** If your Home Assistant and IoT devices are on different VLANs, you **must** configure ULA IPv6 addresses (`fd00::/8`) on your router. Link-local IPv6 (`fe80::`) cannot be routed across VLANs. See the [IPv6 section](./guides/connectivity-issues.md#ipv6) in the troubleshooting guide and [Discussion #39](https://github.com/RiDDiX/home-assistant-matter-hub/discussions/39) for details.

## I'd like to connect my bridge to multiple assistants

Please follow the [multi-fabric guide](./guides/connect-multiple-fabrics.md).

## I'm running HAMH as a docker image and want to access it via a reverse proxy

Please follow the [reverse proxy guide](./guides/reverse-proxy.md).

## Changes on names and labels in Home Assistant have no effect in HAMH

Renames and other registry changes reach the bridge on the next registry refresh, every 60 seconds by default. Since
v2.1.0-alpha.885 no bridge reload is needed for a rename; editing the bridge (even without changes) or restarting the
add-on forces the refresh right away.

What a controller does with the new name is its own choice. Alexa follows it. Apple Home reads the name once when the
accessory is added and keeps its own copy, so a rename never reaches an accessory that is already in the Home app:
rename it in the Home app, or the new name shows up on accessories you add after the rename
([#467](https://github.com/RiDDiX/home-assistant-matter-hub/issues/467)).

## I added a label to my entities, but HAMH won't find any device

- Labels and areas in Home Assistant are technically represented by their "slugs".
- Slugs are technical identifiers used in the background.
- Slugs are always lowercase and only allow a-z and underscores, so everything else will be replaced with an
  underscore.
- Even when renaming a label or area, the slug doesn't change. Never.
  You can retrieve the slug using the following templates in Home Assistant:
- `{{ labels() }}` - returns all labels
- `{{ labels("light.my_entity") }}` - returns the labels of a specific entity
- `{{ areas() }}` - returns all areas

If you just can't get it working with your labels, try to delete your label and re-create it.

## My Vacuum does not appear in the Apple Home App

1. **Use Server Mode**, Apple Home requires robot vacuums as standalone devices. Create a dedicated Server Mode bridge with only your vacuum.
2. **Update all Home Hubs**, Ensure **all** home hubs are updated to **iOS/tvOS/AudioOS 18.4** or later. If **any** hub is below 18.4, the vacuum won't show up.
3. **Re-pair**, After enabling Server Mode, remove the old accessory and pair the new bridge.

See the [Robot Vacuum Guide](./devices/robot-vacuum.md) for full setup instructions.

## Apple Home shows an old battery percentage

Apple's Matter framework treats `PowerSource.BatPercentRemaining` as changes-omitted
(`AttributeHasChangesOmittedQuality` in `MTRDevice_Concrete.mm`): subscription updates for it are
not stored, only the value from pairing or from a read is. The Home app shows that value until it
asks again. Charge state is not on that list and updates live. The bridge sends every change; a
loopback subscription test in the repo proves it.

## How do I access the Health Dashboard?

Click the heart icon (❤️) in the top navigation bar of the web UI, or navigate directly to `/health`.

## My bridge keeps failing and restarting

Auto recovery restarts bridges that failed to start. It only touches failed bridges, never healthy ones, and runs both on a timer and right after Home Assistant reconnects. Turn it off or change the interval under **Settings → Auto recovery**, and see recent attempts in the Health Dashboard.

If a bridge keeps failing:

1. Check the logs for specific error messages
2. Reduce the number of devices in the bridge
3. Verify all entities in the bridge are valid
4. Try factory resetting the bridge

## What happens to my devices when Home Assistant restarts?

They stay in your controller and keep their last state while Home Assistant is down. Once it runs again, entities whose integration is still loading (for example Zigbee2MQTT) show as unreachable until it reports, lights as off.

- An entity that exists in Home Assistant is never removed for being unavailable, no matter how long that lasts.
- An entity that is completely gone from Home Assistant is removed only after 5 minutes. The time counts from the moment Home Assistant is running again, not from the start of the restart.
- Entities without a unique ID (some YAML entities) exist only while their integration is loaded. Give them a unique ID. With one, the bridge feature flag **Stable Device Identity** also keeps their number if they do get removed.

You can also start Matter Hub later than Home Assistant, for example with an automation. Your devices show as offline until it runs.

## How do I use the Bridge Wizard?

1. Go to the Bridges page
2. Click the **Wizard** button
3. Follow the guided steps to create bridges
4. Ports are automatically assigned starting from 5540

## What sensors are supported?

Currently supported sensor types:

- Temperature (with auto humidity and pressure mapping)
- Humidity
- Pressure
- Flow
- Illuminance (Light)
- Air Quality (AQI, PM1, PM2.5, PM10, CO, CO2, NO2, ozone, radon, TVOC)
- Electrical Meter (power, energy, voltage, current)
- Battery

See [Temperature & Humidity Sensor](./devices/temperature-humidity-sensor.md) for how temperature, humidity, pressure, and battery readings of one sensor are exposed.

## The app keeps crashing or restarting on my HA Yellow / Raspberry Pi / VM

Low-resource devices (1-2 GB RAM) or VMs with limited memory allocation can run out of memory. The add-on and the Docker image size the Node.js heap to 50% of the available system memory (clamped between 256 MB and 2048 MB), and the add-on takes a `heap_size_mb` option to override that. An npm install uses the Node.js default. The startup log shows the calculated value: `Memory: total=4096MB, available=1024MB, cgroup=noneMB -> heap: 512MB`. The add-on line also names the value it used. The total process memory (including matter.js cluster definitions, SQLite, and V8 overhead) can reach 400-600 MB even before bridges start.

The telltale sign of an OOM kill is the log showing `Killed` with no error message or stack trace, this means the Linux kernel terminated the process.

If crashes persist:

1. Reduce the number of devices per bridge
2. Raise `heap_size_mb` if the machine has the memory or swap for it. Splitting entities across more bridges does not reduce memory, everything runs in one process
3. Stop other memory-heavy add-ons (Frigate, Whisper, Piper, Music Assistant, Python Matter Server)
4. For VMs (`qemux86-64`): increase RAM allocation to at least 4 GB
5. Consider using a device with more RAM

See the [Low-Resource Devices Guide](./guides/low-resource-devices.md) for detailed setup recommendations, and [#190](https://github.com/RiDDiX/home-assistant-matter-hub/issues/190) and [#141](https://github.com/RiDDiX/home-assistant-matter-hub/issues/141) for details.

A crash that ends with `# Fatal error in , line 0`, `# unreachable code` and `Trace/breakpoint trap` is not an OOM kill. The abort happens inside the V8 engine and HAMH cannot catch it; what triggers it is not known yet, and the Alpine-based add-on prints no native stack frames after it. Turn on the add-on's **Watchdog** switch so the Supervisor restarts it automatically, and report it with the log lines from just before the crash, see [#479](https://github.com/RiDDiX/home-assistant-matter-hub/issues/479).

## How do I make the add-on act as its own Home Assistant user?

By default the add-on talks to Home Assistant through the Supervisor, so its actions show up as the user `Supervisor` in the logbook and in `context.user_id`.

Set `access_token` in the add-on configuration to a long-lived access token of the user HAMH should act as. `home_assistant_url` is the address HAMH then uses, default `http://127.0.0.1:8123`. Change it when Home Assistant listens on another port or serves HTTPS itself, then with the host name the certificate is issued for. Leave `access_token` empty to keep the Supervisor connection.

```yaml
access_token: "your-long-lived-access-token"
home_assistant_url: "http://127.0.0.1:8123"
```

An administrator keeps everything working. A normal user (default Users group) works for entities and commands. The `hamh_action` event and the vacuum room segment lookup need an administrator, so HAMH asks Home Assistant once per connection whether the user is one. For a normal user it logs one INFO line, `Home Assistant user "<name>" is not an admin, hamh_action events and the vacuum segment lookup stay off`, and stops sending both. Everything else keeps working. A user in a restricted or read-only group does not work.

Home Assistant counts a wrong or deleted token as a failed login from `127.0.0.1`. If you have set `login_attempts_threshold` in the `http` integration, repeated starts with a bad token can ban `127.0.0.1`, and you then have to remove it from `ip_bans.yaml` by hand.

## Do I need a login?

It depends on how you open HAMH:

| How you open HAMH | Login needed? |
|-------------------|---------------|
| Add-on, from the Home Assistant sidebar | No, Home Assistant has already checked who you are. Since v2.1.2 a login set under **Settings** is skipped there. v2.1.1 and older ask for it and the page may not load. After an update to v2.1.2 the page opens again, and you can keep the login or remove it. |
| Add-on, through `allow_local_access` | Only when `local_api_password` or a login under **Settings** is set, see [the next section](#how-can-an-integration-on-the-same-host-reach-the-add-on-api). |
| Docker or standalone, at `http://localhost:8482` on the same machine | Only for installing, uploading or removing plugins, restoring a backup, restarting the app and downloading a backup with the Matter identity. |
| Docker or standalone, from another device or through the LAN address of the machine | Yes, or list the address of the device in `--http-ip-whitelist`. |

How to set a login, remove it or get back in after a lockout is described under [Configuration options](./getting-started/installation.md#23-configuration-options).

### What happens when I restore a Home Assistant backup?

Home Assistant puts the files and options of the add-on back itself, no HAMH login is involved. Your bridges, pairings, add-on options and a login set under **Settings** come back as they were when the backup was made.

The `403` in the v2.1.1 notes is about **Settings → Backup & Restore** inside HAMH on Docker and standalone.

## How can an integration on the same host reach the add-on API?

Available in the add-on since v2.1.0. In v2.1.0-alpha.990 setting `local_api_password` alone turned this on; since v2.1.0-alpha.991 it needs `allow_local_access`.

By default the add-on API only answers the Supervisor, so the sidebar panel works and everything else gets 403. Set `allow_local_access: true` in the add-on configuration to let clients on the Home Assistant host in, for example a custom integration in Home Assistant Core.

- URL: `http://127.0.0.1:<port>`. The add-on log prints it at start. The port stays the same until the add-on is uninstalled.
- Use `127.0.0.1`, not `homeassistant.local`. A request to the host name arrives from the LAN address and is refused.
- Login: `local_api_password` is optional. When set, local clients log in with basic auth, user name `hamh` and this password, and it replaces a password set under **Settings**. When empty, local clients need no login, unless a password is set under **Settings** in the HAMH UI. That one then applies to them.
- The sidebar panel keeps working without the local password.

```yaml
allow_local_access: true
local_api_password: "a-long-random-password"
```

With local access on, every process on the Home Assistant host can reach the API. Without a password each of them has full control of HAMH: they can create and delete bridges, download backups and install plugins, and a plugin runs code inside the add-on. Set a password unless you trust everything that runs on the host, and give the password only to software you trust that far. A reverse proxy on the same host that forwards to this port makes all of its clients local, so the password is then the only protection.

## Alexa loses connection after a few hours

Update to the latest version first. HAMH closes sessions without a subscription and without traffic on its own. If the devices still stop responding, open the Health Dashboard while Alexa fails and compare it with the log:

- **The bridge has no session, and the log shows `peer-ack-missing`**: the Echo asks for a connection but never confirms the answer, see [A controller reconnects but never confirms the answer](./guides/connectivity-issues.md#a-controller-reconnects-but-never-confirms-the-answer).
- **The bridge has no session, and the log shows no `Pairing request` line from the Echo**: the Echo does not ask for a connection. Check your network for multicast and mDNS problems, see [Connectivity Issues](./guides/connectivity-issues.md#2-network-equipment-blocking-mdnsmulticast).
- **The sessions come and go about every 30 minutes**: this can be one old Echo, see "One Echo keeps causing trouble" in the [Alexa section](./guides/connectivity-issues.md#alexa).

Removing the bridge in the Alexa app and pairing it again is the last resort. It can help for a while, but it does not remove the cause.

**Auto Force Sync** does not bring a lost connection back. It only pushes changed states to controllers that are connected.

See [#105](https://github.com/RiDDiX/home-assistant-matter-hub/issues/105) for details.

## Alexa stops responding to any device after running a script/scene

Script, scene, automation, and input_button entities are momentary, they report "on" then automatically reset to "off" about a second later, since there is no Matter scene device type to represent them properly. Some Echo devices get stuck on that on/off report pair: after running one of these, Alexa stops forwarding commands to the whole bridge until it is restarted.

If this happens on a bridge with script/scene/automation/input_button/button entities, open **Entity Mapping** for the affected entity and enable **"Do not report the on/off flip after a run"** (`disableMomentaryFlip`). The Home Assistant action still runs, but the entity no longer reports the flip, so Alexa has nothing to choke on.

See [#423](https://github.com/RiDDiX/home-assistant-matter-hub/issues/423).

## My cover / blinds show the wrong percentage or open and close are inverted

These are two different problems with two different fixes:

- **Percentage reversed** (Home Assistant shows 80%, Alexa shows 20): turn on **Use Home Assistant Percentage for Covers** (`coverUseHomeAssistantPercentage`) in the Feature Flags of the bridge. `coverDoNotInvertPercentage` does the same to the numbers and is kept for older setups. See [Percentage shows wrong value in Alexa](./devices/cover.md#alexa-percentage).
- **Open and close reversed**: enable `coverSwapOpenClose` on the cover itself in the Entity Mapping dialog. It swaps only the commands. The bridge-wide `coverSwapOpenClose` flag also changes the reported percentage. See [the cover page](./devices/cover.md#cover-swap-406).

See [#107](https://github.com/RiDDiX/home-assistant-matter-hub/issues/107), [#109](https://github.com/RiDDiX/home-assistant-matter-hub/issues/109).

## Battery shows as a separate device instead of being part of the sensor

HAMH has **Auto Battery Mapping** which automatically finds battery sensors on the same HA device and combines them with the primary sensor (temperature, climate, fan, vacuum). This feature is **disabled by default**, except for vacuums, which always get it. If batteries show separately:

1. Check that the battery entity belongs to the same HA _device_ as the primary entity
2. Make sure `autoBatteryMapping` is enabled in your Bridge Settings → Feature Flags
3. Alternatively, use **Entity Mapping** to manually set `batteryEntity` on the primary sensor

See [#99](https://github.com/RiDDiX/home-assistant-matter-hub/issues/99).

## My thermostat doesn't work correctly in auto mode

Matter's "Auto" mode means the thermostat automatically switches between heating and cooling based on temperature. This maps to HA's `heat_cool` mode, _not_ `auto`. Since v2.0.17:

- **Heat-only** thermostats (e.g. TRVs) are exposed with only the Heating feature
- **Cool-only** thermostats (e.g. ACs) are exposed with only the Cooling feature
- **Full HVAC** thermostats get Heating + Cooling + Auto features

This prevents Alexa from rejecting commands on single-capability thermostats. See [#143](https://github.com/RiDDiX/home-assistant-matter-hub/issues/143), [#136](https://github.com/RiDDiX/home-assistant-matter-hub/issues/136).

## My water heater / kettle max temperature is capped at 50°C

Previously the default Matter thermostat limits capped water heaters at 50°C. Since v2.0.17, HAMH reads the actual `min_temp` and `max_temp` from your HA entity and passes them correctly. Update to the latest version to fix this.

See [#145](https://github.com/RiDDiX/home-assistant-matter-hub/issues/145), [#97](https://github.com/RiDDiX/home-assistant-matter-hub/issues/97).

## Matter hub appears multiple times in Alexa / duplicate connections

This can happen when a bridge is factory-reset or re-created while still paired in Alexa. To fix:

1. Remove all duplicate entries from the Alexa app
2. Factory reset the bridge in HAMH (Bridge Settings → Factory Reset)
3. Re-pair the bridge in Alexa

See [#152](https://github.com/RiDDiX/home-assistant-matter-hub/issues/152).

## My binary sensor shows "Open/Closed" instead of "On/Off" (running, plug, power)

Binary sensors with device_class `running`, `plug`, `power`, `battery_charging`, or `light` are now mapped to **OnOffSensor** (On/Off) instead of ContactSensor (Open/Closed). This was fixed in v2.0.17.

If you're on an older version, update to get the correct mapping. See [#154](https://github.com/RiDDiX/home-assistant-matter-hub/issues/154).

## My devices are not assigned to the correct rooms

HAMH sends your Home Assistant area names to Matter controllers using the FixedLabel cluster (`label: "room", value: "<area name>"`). However, **no major controller** (Google Home, Apple Home, Alexa) currently reads this label for automatic room assignment. You need to assign rooms manually in each controller app during or after pairing.

The FixedLabel data is kept in the bridge for future controller support. The room name is limited to 16 characters per the Matter spec, longer HA area names are truncated automatically.

If the old Google Assistant cloud integration used to sort your devices into rooms, that worked through Google's own cloud API and its `roomHint` field. Matter has no equivalent a bridge could send, which is why the behavior changed ([#413](https://github.com/RiDDiX/home-assistant-matter-hub/issues/413)).

## How do I control Media Player playback?

Media players now support Play, Pause, Stop, Next Track, and Previous Track controls through Matter. However, not all controllers support these features yet. Volume control is also available.

## How do I control my vacuum's cleaning mode (Vacuum / Mop / Vacuum & Mop)?

HAMH needs a **cleaning mode select entity** to switch between modes. Dreame and Ecovacs vacuums have one auto-detected. For Roborock and others that don't expose one, you can create a Home Assistant **template select entity** with an automation that applies the correct fan speed and mop intensity settings.

See [Creating a Cleaning Mode Helper](./devices/robot-vacuum.md#creating-a-cleaning-mode-helper-roborock--others) in the Robot Vacuum guide for step-by-step instructions.

## Why does Apple Home show the same intensity options (Quiet / Automatic / Max) for both Vacuum and Mop mode?

This is an Apple Home limitation. Apple renders intensity labels based on Matter mode tags, and both fan speed and mop intensity use the same tags (Quiet, Auto, Max). The routing behind the labels is correct, selecting "Quiet" in Mop mode sets the mop intensity, while "Quiet" in Vacuum mode sets fan speed.

## My vacuum's mop intensity doesn't show in Apple Home

Mop intensity requires a **cleaning mode entity** to be configured. Without one, HAMH cannot determine when the vacuum is in Mop mode. If your integration doesn't provide a cleaning mode entity natively, create one using the [Cleaning Mode Helper](./devices/robot-vacuum.md#creating-a-cleaning-mode-helper-roborock--others) approach.

Also ensure you've set the **Mop Intensity Entity** in the Entity Mapping for your vacuum.

## What are select / input_select entities used for?

Since v2.0.26, `select` and `input_select` entities are automatically mapped to Matter **ModeSelectDevice**. Each option becomes a selectable mode in your controller. Use cases include washing machine programs, HVAC modes, irrigation zones, or scene selectors.

## How do I expose my alarm control panel to Matter?

Since v2.0.27, `alarm_control_panel` entities are automatically exposed as Matter **ModeSelectDevice**. Each alarm state (Disarmed, Armed Home, Armed Away, etc.) becomes a selectable mode. For controllers without ModeSelect support, such as Apple Home, set the device type to **On/Off Plug-in Unit** in Entity Mapping: turning "on" arms the alarm, turning "off" disarms it. See [#209](https://github.com/RiDDiX/home-assistant-matter-hub/issues/209).

## My Valetudo vacuum rooms aren't working

Since v2.0.27, HAMH has native Valetudo support. Room cleaning uses `mqtt.publish` with `segment_cleanup` instead of `vacuum.send_command`. Requirements:

1. Valetudo firmware with MQTT autodiscovery enabled
2. Home Assistant MQTT integration configured
3. A `sensor.*_map_segments` entity on the vacuum's device, or a `segments` attribute on the vacuum, with room data
4. Server Mode bridge for Apple Home / Alexa

If rooms still don't appear, check the HAMH logs for segment detection messages. See [#205](https://github.com/RiDDiX/home-assistant-matter-hub/issues/205).

## My thermostat crashes with "CoolingAndHeating" conformance error

Fixed in v2.0.27. Devices with `auto` + `cool` but no explicit `heat` mode (e.g. SmartIR ACs) were reporting `CoolingAndHeating` as the control sequence, which Matter.js rejected for non-AutoMode devices. HAMH now dynamically sets `CoolingOnly` or `HeatingOnly` based on the device's actual capabilities. See [#28](https://github.com/RiDDiX/home-assistant-matter-hub/issues/28).

## My zoned AC (heat_cool only) doesn't show the correct mode in Apple Home

Fixed in v2.0.27. Devices with only `heat_cool` mode (no explicit `heat` or `cool`) now dynamically report `CoolingOnly` or `HeatingOnly` based on `hvac_action`, and the `systemMode` switches between Heat and Cool accordingly. See [#207](https://github.com/RiDDiX/home-assistant-matter-hub/issues/207).

## After updating to HA 2026.4, my device names changed and voice commands stopped working

Home Assistant 2026.4 changed how `friendly_name` is composed. Entity names now always include the device name as a prefix (e.g. "Motion Sensor Temperature" instead of just "Temperature"). This affects HAMH because Matter's `nodeLabel` is derived from `friendly_name`.

Since Matter has no concept of aliases, `nodeLabel` is a single string (max 32 characters), there is no way for HAMH to pass multiple names to a controller.

**Workaround:** Use **Entity Mapping** in the HAMH UI to set a `customName` for affected entities. The `customName` always takes priority over `friendly_name`. Go to the bridge detail page → Entity Mappings → Add/Edit mapping → set your preferred name.

HA's automatic migration adds old names as Assist voice aliases, but those only work for HA's built-in voice assistant, not for external controllers like Alexa, Google Home, or Apple Home. Each controller has its own device renaming UI that you can use as an alternative.

See [#276](https://github.com/RiDDiX/home-assistant-matter-hub/issues/276) for discussion.

## How do I move a device to another integration without losing it in my voice assistant?

HAMH identifies a device by its `entity_id`: the Matter unique id is a hash of it and the endpoint number is stored under it. As long as the new entity ends up with the exact same `entity_id`, controllers keep the device with its rooms, groups and automations.

1. Stop the HAMH add-on (a stopped bridge keeps its endpoint numbers, a device that just disappears while the bridge runs loses its number after a grace period).
2. Migrate the device (e.g. unpair from the old hub, pair to the new stick).
3. Rename the new entity to the exact old `entity_id` in Home Assistant.
4. Start HAMH again. The device re-attaches under the same Matter identity.

Keep the custom names and entity mappings too: they are keyed by `entity_id`, and a `customName` also feeds the stored endpoint identity, so changing it counts as a new device.

With **Stable Device Identity** turned on, this also works if you renamed the entity or gave it a custom name after pairing. Versions before v2.3.0-alpha.1069 add such a device again.

## What's the difference between Stable and Alpha?

- **Stable** (v2.2.0): Production-ready, recommended for daily use
- **Alpha**: Ahead of Stable (v2.2.0); fixes and features land here first and may contain bugs

See the [Alpha Features Guide](./guides/alpha-features.md) for details on alpha features.

## How do I keep my entity mappings during a restore?

Since v2.2.0, uploading a backup with **Include entity mappings** checked replaces all mappings for each bridge you restore. If the backup has no mappings for that bridge, HAMH clears its current mappings. Earlier versions merged the two sets.

To keep your mappings, upload the ZIP under **Settings → Backup & Restore** and uncheck **Include entity mappings** before choosing **Restore**. If the backup is in **Stored Backups**, download it first. Restoring directly from that list always includes mappings.

If a restore is interrupted, check the startup log for a `.restore-failed-` directory in the HAMH data folder. Its `previous` subdirectory may contain your only copy of the original pairing keys. Keep these files private and retain them until you have verified your pairings.

## How do I restore onto another Home Assistant or a standby instance?

A full backup holds the pairings, the node ID and the endpoint numbers of a bridge. Restored into another HAMH it is the same bridge, and controllers can use it without a new pairing.

Whether a single device stays the same depends on the entities of the other Home Assistant. With **Stable Device Identity** turned on in the bridge settings:

| Entity on the other Home Assistant | Device in the controller |
|------------------------------------|--------------------------|
| Same integration, same entity type and same unique ID, any entity ID | Stays the same |
| Different unique ID, same entity ID | Stays the same |
| Different unique ID and different entity ID | Is a new device, the old one is gone |

The unique ID is the one that the integration gives the entity. The registry ID of the entity and the device ID in Home Assistant do not matter. Give template and other YAML entities the same `unique_id` on both sides. Without Stable Device Identity only the entity ID counts.

**Preparation**

1. Turn on **Stable Device Identity** for the bridges on the main instance and download a **Full Backup (with Identity)** under **Settings → Backup & Restore**. Keep the file private, it holds the pairing keys and can hold passwords and lock PINs. Download a new one whenever you added devices, paired another controller or changed a lock PIN. An older backup brings the old PINs back.
2. Compare the devices. This needs HAMH on the standby without these bridges. If it still has them from an earlier failover, [clear its old data](#clearing-old-data-via-ssh--cli) first. Otherwise the old copies come online as soon as HAMH starts, and your controllers can lose or mix up the devices that you added since. Then start HAMH on the standby, the main instance can keep running, and upload the backup there. Since v2.3.0-alpha.1069 the restore dialog shows for each bridge how many of its saved devices have a matching entity here, and lists the entity IDs of the others. Choose **Cancel** afterward, nothing has been changed, and stop HAMH on the standby again.
3. Give standby entities with a different unique ID the entity ID that the main instance uses. These are the entity IDs in the list from step 2. If another entity already has this ID, for example a mirror of the main instance, rename or remove that one first. Do all this before the restore. If you do it later, restore the same backup again.
4. If a bridge filters by area, label, device name or entity ID, give the standby the same ones before the restore.
5. Keep HAMH stopped on the standby until you need it, with **Start on boot** and **Watchdog** turned off. Stopping only the bridge is not enough, it starts again with the next start of HAMH.

The check in step 2 follows the table above. Some things to know about it:

- It expects that the entity mappings are restored too.
- For a bridge that already exists, it only shows with **Overwrite existing bridges** turned on.
- It only counts devices of entities with a unique ID. All others need the same entity ID on both sides.
- It does not look at the filter of the bridge. A mirror of the main instance with the same entity ID can count as a match, so look for mirrors yourself.
- An entity that is disabled or hidden on the standby is no match. Enable it or show it again before the restore. A hidden one counts if the bridge has **Include Hidden Entities** turned on.
- If an enabled and visible entity on the standby already has an ID from the list, it has no unique ID, it belongs to another device of the backup, or the entity with the unique ID from the main instance is there under another ID, but disabled, hidden or turned off by an entity mapping.
- If the entity with the unique ID from the main instance is there, enabled and visible, but with another entity ID, **Stable Device Identity** was off when you made the backup, or the backup has an entity mapping with **Disable this entity** for that other ID. Give the entity the ID from the list.
- The list can also name a device that was no longer in the bridge when you made the backup, for example because its entity is disabled or the filter leaves it out.
- HAMH reads the entities about once a minute, so wait a moment after a change before you upload the backup again.
- If a bridge shows no number at all, HAMH has not read the entities yet, or the backup has no devices to compare for it.

**Failover**

1. Make sure that HAMH on the main instance is stopped and cannot come back on its own. The same bridge must never run twice at the same time.
2. If the standby still has the bridges from an earlier failover, clear its old data first, as in step 2 of the preparation. Start HAMH on the standby, upload the backup and turn on **Overwrite existing bridges**, **Restore Matter identities** and **Restore app-wide data**. The last one brings the lock PINs. It also replaces the web login and the settings on the standby.
3. HAMH stops after the restore. If it does not start again on its own, start it by hand. That is the case for an add-on with **Watchdog** turned off and for a Docker container without a restart policy. The bridges go online right away.
4. Check what still refers to the main instance: bridges that filter by area, label or device name, or by a pattern or regular expression on the entity ID, and Entity Mappings that use another entity, for example a battery sensor. Since v2.3.0-alpha.1069 the log names each mapped entity that does not exist.

**Failback**

1. If you added or renamed devices, paired a controller or changed a lock PIN while the standby was in use, download a full backup there first.
2. Stop HAMH on the standby.
3. Start HAMH on the main instance. If you made a backup in step 1, restore it there right away, with the same three options. Until then your controllers see the older device list.
4. When everything works again, [clear the HAMH data](#clearing-old-data-via-ssh--cli) on the standby while it is stopped, so that the old copies of the bridges cannot come online at its next start.

**Versions before v2.3.0-alpha.1069, including Stable v2.2.0**

- The saved device identities only come back with **Restore app-wide data**. Without it, every entity with a different entity ID becomes a new device.
- An entity with a different unique ID becomes a new device even with the same entity ID, if it was renamed or got a custom name on the main instance after the controller had added it.
- A lock PIN belongs to the entity ID only. After the restore, check that a remote unlock still asks for the PIN.
- The bridge continues with the older event numbers from the backup. Apple Home can then ignore button, doorbell and lock events for a while.

**Going back to a version before v2.3.0-alpha.1069**

Download a new full backup first, and restore that one in the older version, with the three options from the failover turned on. Since v2.3.0-alpha.1069 the event numbers of a bridge are much higher than before. With older HAMH data, from a backup or an old data folder, the older version starts far below them, and Apple Home ignores its button, doorbell and lock events for good.

## I switched from Alpha to Stable (or vice versa) and lost all my devices / custom names

The Alpha and Stable add-ons use **different add-on slugs** (`hamh-alpha` vs `hamh`), which means they have separate data directories. A Home Assistant system backup only restores data to the same add-on slug it came from, it does **not** transfer data between Alpha and Stable.

To migrate your configuration (bridges, entity mappings, custom names, and Matter identity) between Alpha and Stable:

1. **Before switching:** Open HAMH → Settings → Backup → **Download** a full backup (with identity included)
2. **Before starting the other version:** Clear its old data directory so the add-on starts fresh (see below)
3. **After switching:** Open HAMH → Settings → Backup → **Upload** the backup file and restore it. Turn on **Restore app-wide data** if you also want the login, settings and lock PINs. Always turn it on if the version you switch to is older than v2.3.0-alpha.1069, such as Stable v2.2.0. Otherwise a renamed device can come back as a new one
4. HAMH stops after the restore. If the add-on does not start again on its own because **Watchdog** is turned off, press **Start**. The bridges go online right away

The built-in backup includes Matter identity data (keypairs, fabric credentials), so your controllers (Google Home, Apple Home, Alexa) will recognize the devices without re-commissioning. Without this step, all devices will appear as new and need to be set up again.

Never run both add-ons with the same Matter identity at the same time: stop the old one before the restored one starts. If a bridge already exists in the target add-on, turn on **Overwrite existing bridges**, otherwise it keeps its own identity and HAMH shows a warning after the restore.

A full backup can contain lock credentials, the web login, saved device identities and [plugin settings](./guides/plugin-system.md#backing-up-plugin-settings). Choose **Restore app-wide data** to restore the login, settings and lock credentials. HAMH stops all running bridges before restoring app-wide data and has to start again afterward, see step 4. Since v2.3.0-alpha.1069 the saved device identities of a bridge come back with **Restore Matter identities**. Earlier versions restore them only with the app-wide data, and then for all bridges.

### Why clearing old data matters

When you start the other add-on version, it immediately loads whatever bridge configuration already exists in its own data directory. If old bridges are present, they start with their old Matter identity **before** you can access the WebUI to restore your backup. This causes controllers to see "new" devices and lose custom names and room assignments.

Clearing the data directory first ensures the add-on starts with no bridges, giving you a clean slate to restore into.

### Clearing old data via SSH / CLI

Connect to your Home Assistant host via SSH (e.g., the **Terminal & SSH** add-on) and look at the folders first. Only one of the two paths exists:

```bash
# Terminal & SSH add-on since version 10.5.0
ls -d /app_configs/*_hamh*

# Older versions and other SSH add-ons
ls -d /addon_configs/*_hamh*
```

The folder that ends in `_hamh` belongs to Stable, the one that ends in `_hamh-alpha` to Alpha. If two folders end in `_hamh`, one of them belongs to another repository, for example the original t0bst4r add-on. Then use the full folder name instead of `*_hamh`.

Stop the target add-on and remove its data directory. This deletes everything HAMH has stored there, also the stored backups, the external plugins and bridges that exist only there, so download what you still need first. If your folders are in `/addon_configs`, change the path first. `rm -rf` prints no error for a wrong path:

```bash
# When switching from Alpha → Stable, clear the Stable data:
rm -rf /app_configs/*_hamh/data

# When switching from Stable → Alpha, clear the Alpha data:
rm -rf /app_configs/*_hamh-alpha/data
```

With Docker, stop the container and empty the folder that is mounted as `/data`.

Then start the add-on or the container and restore the backup via the WebUI.

See [#280](https://github.com/RiDDiX/home-assistant-matter-hub/issues/280) for details.

## How do I report an Alpha bug?

When reporting Alpha issues, include:

- Alpha version number (visible in Health Dashboard)
- Full logs from the add-on/container
- Steps to reproduce
- Controller type (Google, Apple, Alexa)

## My thermostat doesn't turn on when I set the temperature

Since v2.0.24, thermostats support **auto-resume**, when off and you set a temperature (even the same one), it automatically turns on. This works with all voice assistants.

If not working:

- Update to v2.0.36+ (current stable: v2.2.0)
- Only works for single-temp mode (not range/auto)
- Thermostat must be in "Off" state

## Vacuum shows "Paused" instead of "Docked"

Fixed in v2.0.24. Previously some vacuums (Ecovacs, some Roborock) reported `idle` while docked, showing as "Paused". Now correctly shows "Docked" when charging.

## Too many "No battery entity found" log messages

Fixed in v2.0.24. Battery sensor auto-mapping now uses caching and reduced log levels (debug only). Previously every entity without battery logged a warning.

## Bridge runs out of memory after several days

Fixed in v2.0.24. Endpoint disposal was improved in `BridgeEndpointManager` and `ServerModeEndpointManager`. Previously endpoints weren't cleaned up during restarts, causing memory leaks.

## How do I use the Dashboard landing page?

Since v2.0.24, the app opens with a **Dashboard** showing:

- Bridge count, device count, fabric connections
- Quick navigation to all pages
- Bridge Wizard and Create Bridge buttons
- Version and uptime

Refreshes every 15 seconds.

## What is "Auto Composed Devices"?

**Auto Composed Devices** (`autoComposedDevices`, since v2.0.20) changes the shape of a temperature sensor that has
humidity or pressure sensors on the same device:

- Off: each reading has its own endpoint, so controllers show separate devices. Up to v2.1.0-alpha.1005 and Stable v2.0.60, one endpoint carried all readings and Apple Home showed no humidity on it.
- On: a parent device with a sub-device per reading, battery on the parent. Apple Home shows humidity; pressure only
  where the compatibility matrix lists it; SmartThings does not look into sub-devices.
- On also forces battery, humidity and pressure auto-mapping on and unlocks Composed Sub-Entities and air purifier
  grouping.

Switch power/energy merging does not depend on it (lights need a manual mapping). Grouped devices show up as new
devices; existing devices change shape after a bridge restart. The stored key stays `autoComposedDevices`.

## I changed the device type in Entity Mapping but nothing happened

Saving an entity mapping (device type, custom name, or any other field) refreshes the bridge's devices right away. The old endpoint is deleted and recreated with the new config. You'll see a log line like `Mapping changed for media_player.tv, recreating endpoint`.

If changes still don't apply, check the logs for errors during endpoint recreation.

## How do I use the webhook event bridge (hamh_action)?

Since v2.0.26, HAMH fires `hamh_action` events on the HA event bus when controllers interact with exposed devices. You can use these in HA automations:

```yaml
trigger:
  - platform: event
    event_type: hamh_action
    event_data:
      entity_id: event.doorbell_press
      action: press
```

Event data includes `entity_id`, `action`, `data`, and `source` (either `matter_controller` or `matter_bridge`).
