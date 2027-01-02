<div align="center">

# Home-Assistant-Matter-Hub

!["Home-Assistant-Matter-Hub"](./docs-site/static/img/hamh-logo-small.png)

**Expose your Home Assistant devices to Matter controllers like Apple Home, Google Home, Alexa, SmartThings and Aqara Home**

[![GitHub Release](https://img.shields.io/github/v/release/RiDDiX/home-assistant-matter-hub?label=stable&color=green)](https://github.com/RiDDiX/home-assistant-matter-hub/releases)
[![GitHub Pre-Release](https://img.shields.io/github/v/release/RiDDiX/home-assistant-matter-hub?include_prereleases&label=alpha&color=orange)](https://github.com/RiDDiX/home-assistant-matter-hub/releases)
[![GitHub Issues](https://img.shields.io/github/issues/RiDDiX/home-assistant-matter-hub)](https://github.com/RiDDiX/home-assistant-matter-hub/issues)
[![GitHub Stars](https://img.shields.io/github/stars/RiDDiX/home-assistant-matter-hub)](https://github.com/RiDDiX/home-assistant-matter-hub/stargazers)
[![License](https://img.shields.io/github/license/RiDDiX/home-assistant-matter-hub)](LICENSE)
[![XERJ Corpus Hub contributor](https://hub.xerj.org/contributors/RiDDiX/badge.svg)](https://hub.xerj.org/contributors/RiDDiX.html)

[📖 Documentation](https://riddix.github.io/home-assistant-matter-hub) • [Discord](https://discord.gg/Kubv7sSGyW) • [🐛 Report Bug](https://github.com/RiDDiX/home-assistant-matter-hub/issues/new?labels=bug) • [💡 Request Feature](https://github.com/RiDDiX/home-assistant-matter-hub/issues/new?labels=enhancement)

</div>

---

> [!NOTE]
> 🔀 **Community Fork** - This is the actively maintained fork and successor of the original [t0bst4r/home-assistant-matter-hub](https://github.com/t0bst4r/home-assistant-matter-hub), which was discontinued in January 2026 and has since been archived. We continue active development with bug fixes, new features, and community support. Thank you **[@t0bst4r](https://github.com/t0bst4r)** for the original work! ❤️
>
> **📦 Migrating?** See [Migration Guide](#migration-from-t0bst4r) - your paired devices will continue to work! For a side-by-side feature list, see the [fork comparison](https://riddix.github.io/home-assistant-matter-hub/getting-started/fork-comparison). The add-on slugs are `hamh` (stable), `hamh-alpha` and `hamh-testing`.

---

## 📝 About

This project simulates bridges to publish your entities from Home Assistant to any Matter-compatible controller like
Alexa, Apple Home, Google Home, SmartThings or Aqara Home. Using Matter, those can be connected easily using local communication without the need
of port forwarding etc.

---

## 📦 Releases & Branches

| Channel | Branch | Current Version | Description |
|---------|--------|-----------------|-------------|
| **Stable** | `main` | v2.2.0 | Production-ready, recommended for most users |
| **Alpha** | `alpha` | v2.3.0-alpha.1069 | Ahead of Stable, carries the additions listed under Alpha Features |
| **Testing** | `testing` | v4.1.0-testing.x | ⚠️ **Highly unstable!** Experimental features, may break |

### Which version should I use?

- **Most users**: Use **Stable** (`main` branch) - thoroughly tested
- **Early adopters**: Use **Alpha** (`alpha` branch) - currently level with Stable until the next pre-release lands
- **Developers/Testers**: Use **Testing** (`testing` branch) - bleeding edge, expect breakage

### Read this before updating to v2.2.0

Most setups have nothing to do: pairings, mappings and lock PINs stay as they are, in the add-on as well as in Docker and standalone. Check these points if you use one of them:

- **Restoring a HAMH backup**: a restore now replaces the entity mappings of each restored bridge, and a backup without mappings clears them. Before, both sets were merged. To [keep your current mappings](https://riddix.github.io/home-assistant-matter-hub/faq#how-do-i-keep-my-entity-mappings-during-a-restore), upload the file and uncheck **Include entity mappings**.
- **Door Lock mapping on something that is not a lock**: it is ignored now, and the log shows a warning. The device goes back to its default type, so your controller may show it as a different device and you may have to assign its room again.
- **Flow sensors** in `m³/min`, `m³/s`, `L/s`, `mL/s`, `ft³/h`, `ft³/min`, `gal/h` or `gal/d`: they were read as `m³/h` and now show the correct, different value. Check automations in your controller that use them.
- **Robot vacuums with both custom service areas and the Home Assistant area mapping**: your controller now shows the custom areas. Check automations and scenes that clean a room. See [Custom Service Areas](https://riddix.github.io/home-assistant-matter-hub/devices/robot-vacuum#custom-service-areas).
- **Locks with `lockUsercodeService`**: saving or deleting a PIN on the **Lock Credentials** page now also changes the code on the keypad of the lock. See [Programming the physical lock](https://riddix.github.io/home-assistant-matter-hub/devices/lock#programming-the-physical-lock-opt-in).

### Read this before updating to v2.1.1

- **Home Assistant add-on, opened from the sidebar**: nothing to do. Everything keeps working without a login, and restoring a Home Assistant backup does not need one either. Do not set a login under Settings on v2.1.1 or older, the sidebar page then asks for it too and may not load ([#585](https://github.com/RiDDiX/home-assistant-matter-hub/issues/585)). v2.1.2 fixes this: after the update the sidebar opens again, and you can keep the login or remove it under Settings. If you have to stay on v2.1.1, turn on `allow_local_access` and set any `local_api_password` in the add-on configuration, then restart the add-on. It needs both, and the sidebar only opens as long as both stay set. After a later update, clear `local_api_password` again if you want to change or remove the login under Settings.
- **Docker and standalone without a web login**: installing, uploading or removing plugins, restoring a HAMH backup, restarting the app and downloading a backup that contains the Matter identity now answer `403`, also in a browser on the same machine. Set `HAMH_HTTP_AUTH_USERNAME` and `HAMH_HTTP_AUTH_PASSWORD`, or a login under Settings, to use them. Addresses listed in `--http-ip-whitelist` keep working without a login.
- **Add-on with `allow_local_access` turned on**: without a `local_api_password` or a login under Settings, every program on the Home Assistant host can use all of these actions. Set `local_api_password` if you do not want that.
- The [FAQ](https://riddix.github.io/home-assistant-matter-hub/faq#do-i-need-a-login) lists who needs a login.

### Read this before updating to v2.1.0

- **Humidity and pressure become their own devices** ([#549](https://github.com/RiDDiX/home-assistant-matter-hub/issues/549)): a temperature sensor no longer carries humidity or pressure on its endpoint. After the update, controllers find each humidity and pressure reading as a new device, assign it to its room once. The temperature device keeps its identity. A humidity or pressure sensor that was disabled in its mapping or excluded to avoid a duplicate device is no longer reported, because the reading now only exists on that sensor's own device. Re-enable it or turn on Auto Composed Devices.
- **Docker and standalone without a web login**: the web UI and API now only answer the machine running the app, Home Assistant ingress and addresses listed in `--http-ip-whitelist`. Every other device gets a `403`. Set `HAMH_HTTP_AUTH_USERNAME` and `HAMH_HTTP_AUTH_PASSWORD` before you update, or set a login under Settings from the machine itself. The add-on through Home Assistant is not affected.
- **Add-on and older Supervisors**: the add-on now maps its storage as `app_config`. Update the Supervisor to 2026.07.1 or newer first. On an older Supervisor the add-on stops at start with a clear message instead of starting on empty storage.

### Read this before updating to v2.0.60

The web UI now checks the `Host` and `Origin` headers to block DNS rebinding and cross-site WebSocket access. Requests are only answered when the host is an IP address, `localhost`, a single-label name, or a name ending in `.local`, `.localhost`, `.home.arpa`, `.lan`, `.internal` or `.fritz.box`. Home Assistant ingress and direct access by IP keep working without any change.

If you reach HAMH through a reverse proxy on a public name such as `matter.example.org`, add that name before you update, or the UI answers with 403 until you do: `--http-allowed-hosts=matter.example.org` for a container, or `HAMH_HTTP_ALLOWED_HOSTS=matter.example.org` as environment variable. This is needed whether or not the proxy rewrites the `Host` header. The WebSocket also requires the basic auth credentials now when auth is enabled, browsers send them on their own. The Home Assistant add-on panel is not affected. See the [reverse proxy guide](https://riddix.github.io/home-assistant-matter-hub/guides/reverse-proxy) for detail.

### Upgrading from 2.0.46

A few entities re-pair once on the first start after the update and lose their room assignment in the controller:

- leak and freeze `binary_sensor`s (now Contact Sensors by default) and any entity using the **On/Off Switch** override
- a light may drop its auto power/energy readout, re-add it by mapping the sensor by hand

Re-assign the affected devices to their rooms after they reconnect. See the [docs](https://riddix.github.io/home-assistant-matter-hub/supported-device-types) for detail.

---

## 🎉 What's New

<details>
<summary><strong>📦 Stable Features (v2.2.0)</strong> - Click to expand</summary>

**New in v2.2.0:**
- **Several PINs per lock**: controllers that support it can set up to ten users with one PIN each on a lock whose PIN is kept by HAMH. The Lock Credentials page lists these PINs and can disable or delete each one. Any paired controller can remove a user or PIN, and a PIN that is already in use on the lock is rejected. Locks that program a keypad slot keep one PIN. See [Several PINs](https://riddix.github.io/home-assistant-matter-hub/devices/lock#several-pins) ([#583](https://github.com/RiDDiX/home-assistant-matter-hub/pull/583), thanks @Wheemer).
- **Wrong code lockout**: wrong PINs that arrive at the same moment are now counted one by one, so the lockout after three wrong codes holds.
- **Disabled lock users**: a user that a controller disables keeps its PIN, but the PIN no longer unlocks. A PIN added to that user later starts disabled too.
- **PIN display names**: each PIN on the Lock Credentials page can get a display name, also a PIN set by a controller. The name is set or cleared without entering the PIN. It stays in HAMH; a controller reads it, cut to the Matter limit of 10 bytes, only for a PIN that has no name set by a controller. See [Several PINs](https://riddix.github.io/home-assistant-matter-hub/devices/lock#several-pins) ([#584](https://github.com/RiDDiX/home-assistant-matter-hub/pull/584), thanks @Wheemer).
- **PIN removal**: a PIN whose removal could not be saved now stays in the list.
- **Lock events**: a lock now sends the Matter lock operation event on every lock, unlock and unlatch, also when the change comes from Home Assistant, the keypad or the thumb turn. Before, controllers only got the new lock state. A command from a controller names that controller as the source. A lock that locks after a jam sends the event too. See [Lock events](https://riddix.github.io/home-assistant-matter-hub/devices/lock#lock-events) ([#586](https://github.com/RiDDiX/home-assistant-matter-hub/discussions/586)).
- **Repeated thermostat mode**: an Off from a controller now reaches Home Assistant even when HA already shows the AC off, so a wrong state of an IR AC can be corrected by voice or app. With `climateForceTurnOn` a repeated mode such as Cool is passed on too. Block Off still wins. See [Forced turn on for IR ACs](https://riddix.github.io/home-assistant-matter-hub/devices/climate#forced-turn-on-for-ir-acs-opt-in) ([#572](https://github.com/RiDDiX/home-assistant-matter-hub/issues/572)).
- **Restoring a backup replaces the mappings** on each restored bridge. An empty set clears them. To [keep your current mappings](https://riddix.github.io/home-assistant-matter-hub/faq#how-do-i-keep-my-entity-mappings-during-a-restore), uncheck **Include entity mappings** when uploading the file. HAMH checks the bridge configuration and mappings before stopping the bridge.
- **Full backups** capture pending plugin changes. [Restore app-wide data](https://riddix.github.io/home-assistant-matter-hub/guides/plugin-system#backing-up-plugin-settings) can also recover settings for external plugins you already have installed.
- **[Bridge imports](https://riddix.github.io/home-assistant-matter-hub/getting-started/bridge-configuration#importing-and-copying-bridges)** preserve filters that require every include rule to match. You can select bridges from older exports without IDs. Imports reject duplicate IDs. Copies keep the session age limit and both identity suffixes.
- **Failed saves** leave your PINs, login, backup and recovery settings, and mappings intact. Clearing mappings keeps saved device identities and refreshes the bridge. Importing a mapping profile writes the changes in one batch.
- **Force Sync** sends all current states even when Auto Force Sync is off. A bridge stuck on startup no longer blocks recovery of other bridges. Entity isolation also works with older bridge IDs.
- **Rapid commands** reach Home Assistant individually, including button presses, toggles, volume steps and track skips.
- **Bridge setup** counts buttons, input buttons, lawn mowers, remotes and sirens in area totals. After enabling [Server Mode for a vacuum](https://riddix.github.io/home-assistant-matter-hub/devices/robot-vacuum#how-to-enable-server-mode), you can choose when to restart HAMH.
- **Restoring a backup warns about skipped pairings**: if a bridge already exists and **Overwrite existing bridges** is off, or the backup has no Matter identity for it, HAMH now names the bridge and what to do. See [Switching between Stable and Alpha](https://riddix.github.io/home-assistant-matter-hub/faq#i-switched-from-alpha-to-stable-or-vice-versa-and-lost-all-my-devices--custom-names) ([#572](https://github.com/RiDDiX/home-assistant-matter-hub/issues/572)).
- **Backups** no longer contain the storage lock files of the running app, and a restore ignores them in older backups. A restored lock could keep a bridge from starting.
- **Fans**: an Off from a controller reaches Home Assistant even when HA already shows the fan off. Setting a speed on a fan that is off no longer ends at another speed, and with `fanSliderDebounceMs` an Off is no longer lost.
- **Lights with `assumed_state`** get a brightness sent even when HA already shows it.
- **Lock PINs from controllers**: a PIN that is already in use or a slot that is taken now reaches the controller as that error instead of a failed command, and saving an unchanged PIN works next to an old duplicate ([#588](https://github.com/RiDDiX/home-assistant-matter-hub/pull/588), thanks @Wheemer).
- **Locks with `lockUsercodeService`**: saving or deleting a PIN on the **Lock Credentials** page now also sets or clears the code on the keypad. Such a PIN can no longer be switched off, delete it instead. When not every keypad of a lock took the PIN, the error says that the keypads written before the failure no longer hold the old PIN. See [Programming the physical lock](https://riddix.github.io/home-assistant-matter-hub/devices/lock#programming-the-physical-lock-opt-in).
- **Lock PINs** no longer end up in the log when Home Assistant repeats them in an error message. **Add credential** no longer replaces a PIN that is already there.
- **Covers**: moving the slider back to the current position while the cover moves is sent to Home Assistant. Covers with only tilt get one command for open and close instead of two. A cover that turns unavailable keeps its last position.
- **Device names in the web UI**: cards, lists and the network map show the Home Assistant entity name with the device name and area next to it. A custom name from the entity mapping still comes first. The name sent to Matter stays the same, so nothing is renamed in your controller ([#580](https://github.com/RiDDiX/home-assistant-matter-hub/issues/580), [#589](https://github.com/RiDDiX/home-assistant-matter-hub/issues/589)).
- **Search** on the devices page also finds entity ID, device name and area.
- **Failed devices** that HAMH isolated are listed with their real entity ID.
- **Anonymized diagnostic export**: entity IDs are now masked in the endpoint list, the failure reasons and the logs too, and so are controller labels. Room names can still appear in log lines.
- **Covers with an unknown position**: a position outside 0 to 100, like the `-1` that Shelly Gen1 covers report until they are calibrated, now counts as unknown. The cover shows fully open or fully closed from its state instead of closed. Covers exposed as a light read the same axis they move ([#591](https://github.com/RiDDiX/home-assistant-matter-hub/pull/591), thanks @teemow).
- **Apple Adaptive Temperature presets**: editing a preset in Apple Home now saves on heating-only and cooling-only thermostats ([#592](https://github.com/RiDDiX/home-assistant-matter-hub/pull/592), thanks @grgar).
- **Fans**: a percentage from Home Assistant outside 0 to 100 or with decimals is rounded and clamped, so the percentage and the speed in your controller stay in step.
- **Security updates**: vite, npm-check-updates and the packages behind the documentation site are updated to close the open security alerts. They are build tools only, the add-on and the Docker images did not ship the affected versions.
- **Labels page**: when you copy a second value right after the first, its checkmark now stays visible for the full two seconds.
- **Pairing refused by a controller**: the warning about a controller that stops at the device attestation now also shows up on the log page and in the diagnostics export, and links to the docs section that explains it. UniFi Network is listed there as a suspected case ([#593](https://github.com/RiDDiX/home-assistant-matter-hub/issues/593)).
- **Actions that need a login**: the `403` text now says where to set the login and that the Home Assistant sidebar does not need one. The plugins page shows why a request was refused, before it showed only `403 Forbidden`.
- **Login limits** ([#594](https://github.com/RiDDiX/home-assistant-matter-hub/issues/594)): Settings now refuses a username or password with more than 256 characters, line breaks or control characters. Before, a far too long login or one with such characters could be saved and lock you out of the web UI. A login that is already saved keeps working as before.
- **Failed loads**: the dashboard and the health page now show why loading failed. The bridge pages show that the bridges could not be loaded, before they said that the bridge was not found or opened an empty form.
- **API**: requests without a JSON body now get a `400`, before some routes answered with a `500`.
- **Vacuum start** ([#595](https://github.com/RiDDiX/home-assistant-matter-hub/issues/595)): a start from a controller stays on cleaning for up to 30 seconds until Home Assistant confirms it. Before, an update that still said docked put the tile back to docked while the robot was starting. Sending the robot home during that time now works too.
- **Vacuum jobs**: stop and go home keep the running job when Home Assistant cannot be reached. A queued room that fails to start shows as skipped, and rooms that are already done stay done. Room switches refuse a start with the reason when the readiness sensor says no.
- **Alexa and room selections**: a start from Alexa no longer cleans the rooms that were selected in Apple Home before. The Apple selection comes back after the job.
- **Wedge Watchdog**: a controller that stays quiet is reconnected after 1 hour, then 2, then at most every 4 hours, before it was about every hour. Testers in [#287](https://github.com/RiDDiX/home-assistant-matter-hub/issues/287) no longer saw the stuck "Updating" tile on iOS 27, so most setups can leave the setting off.
- **Door contact on locks**: a lock's entity mapping can name a door contact (`binary_sensor`). The lock then reports the open or closed door to controllers. Apple Home shows the door state and offers Lock After Closing: with a delay set there, the lock locks that long after the door closed, if the door was open since it was last locked. Unlocking without opening the door does not lock it again. Tested with Apple Home only so far. See [Door Position Sensor](https://riddix.github.io/home-assistant-matter-hub/devices/lock#door-position-sensor) ([#597](https://github.com/RiDDiX/home-assistant-matter-hub/pull/597), thanks @omerfaruk-aran).
- **Locks** ([#597](https://github.com/RiDDiX/home-assistant-matter-hub/pull/597)): while Home Assistant reports `locking`, the lock keeps its previous state until it confirms. A jam is no longer shown as locked for a moment. After an unlock with timeout, locking again by hand more than 30 seconds later drops the timer.
- **Removed entities**: an entity that disappears from Home Assistant reads as unreachable, also when it disappeared while the connection was down. A template or YAML reload that brings it back within 5 seconds is not shown.
- **Entity mapping**: Door Lock can only be chosen for `lock` entities. A saved Door Lock mapping on any other entity is ignored with a warning in the log, and the device goes back to its default type. A broken saved mapping is skipped and no longer blocks the others.
- **Custom service areas**: a robot vacuum with both custom service areas and the Home Assistant area mapping now shows the custom ones. Before, controllers showed the Home Assistant areas and selecting rooms cleaned nothing. See [Custom Service Areas](https://riddix.github.io/home-assistant-matter-hub/devices/robot-vacuum#custom-service-areas).
- **Air purifiers**: restoring the fan speed on power on and the fan slider delay also work for a composed air purifier. The wind preset fields stay visible in the entity mapping when Air Purifier is selected.
- **Flow sensors**: every Home Assistant flow rate unit is converted. Before, `m³/min`, `m³/s`, `L/s`, `mL/s`, `ft³/h`, `ft³/min`, `gal/h` and `gal/d` were read as `m³/h`, so those sensors now show different values.
- **Entity mapping**: the web UI no longer asks for a bridge restart after saving a mapping, changes apply right away.
- **API and plugins**: an unknown path under `/api` answers `404` instead of the web UI page. A plugin domain mapping also accepts `dimmable_plug_in_unit`.
- **Add-on base image** ([#598](https://github.com/RiDDiX/home-assistant-matter-hub/pull/598)): the add-on is built on the community add-on base image 22.0.0 with Alpine 3.25, the same Alpine version as the bundled Node.js. Before, it was Alpine 3.22.
- **Add-on start**: when the Supervisor returns no ingress port, the add-on stops with a clear error. Before, it kept running on a random port and the web UI could not be reached.
- **Smaller images**: the npm cache is gone from the add-on and the standalone image. The add-on image takes about 130 MB less disk space.

**Previously in v2.1.2:**
- **Login set under Settings** ([#585](https://github.com/RiDDiX/home-assistant-matter-hub/issues/585)): the add-on page in the Home Assistant sidebar no longer asks for it. Before, the page asked for that login as well and could fail to load. Access by address and port still needs the login.

**Previously in v2.1.1:**
- **Login handled by the proxy** ([#558](https://github.com/RiDDiX/home-assistant-matter-hub/issues/558)): the reverse proxy guide has a new section for a proxy that asks for its own login, such as Cloudflare Access, Authelia or Authentik. Leave the HAMH login unset, put the proxy's address in `--http-ip-whitelist` and the public name in `--http-allowed-hosts`, and there is no second HAMH login. See [Login handled by the proxy](https://riddix.github.io/home-assistant-matter-hub/guides/reverse-proxy#login-handled-by-the-proxy).
- **Login password** ([#558](https://github.com/RiDDiX/home-assistant-matter-hub/issues/558)): Settings refuses a password that starts or ends with a space. Before, it was stored trimmed and could then never log in.
- **Endpoint renumbering announced** ([#543](https://github.com/RiDDiX/home-assistant-matter-hub/issues/543)): an entity that disappears from Home Assistant for longer than the 5 minute grace comes back with a new endpoint number. The bridge now counts endpoint numbers in its topology check, so controllers always get a ConfigurationVersion bump for that, also when the entity returns within the 90 s settle window. Endpoint numbers of removed devices are still never given to another device.
- **Topology check during a refresh** ([#543](https://github.com/RiDDiX/home-assistant-matter-hub/issues/543)): the ConfigurationVersion check waits until a running device refresh has finished, and an isolated device that stays unmounted is now announced too.
- **Comma-separated lists in environment variables** ([#558](https://github.com/RiDDiX/home-assistant-matter-hub/issues/558)): `HAMH_HTTP_IP_WHITELIST` and `HAMH_HTTP_ALLOWED_HOSTS` take a comma-separated list. The log shows an error when no whitelist entry is valid. The config file route is documented, see [Login handled by the proxy](https://riddix.github.io/home-assistant-matter-hub/guides/reverse-proxy#login-handled-by-the-proxy).
- **All-rooms clean** ([#562](https://github.com/RiDDiX/home-assistant-matter-hub/issues/562)): an all-rooms clean started from a controller lists every room as pending in Service Area progress. This needs more than one room. Without a current room sensor, the first room is marked as the one being cleaned, the same as a clean of selected rooms. The room shown may not be where the robot is. With a current room sensor mapped you see the real room. See [Robot Vacuum](https://riddix.github.io/home-assistant-matter-hub/devices/robot-vacuum).
- **Suction change while cleaning** ([#563](https://github.com/RiDDiX/home-assistant-matter-hub/issues/563)): new per-vacuum Entity Mapping option `vacuumDirectModeChange` advertises the RvcCleanMode feature DirectModeChange. Off by default.
- **Apple Home Adaptive Temperature (iOS 26+)**, contributed by [@gongloo](https://github.com/gongloo) ([#561](https://github.com/RiDDiX/home-assistant-matter-hub/pull/561)): new opt-in bridge flag `appleAdaptiveTemperature`. It implies Server Mode, and the bridge identifies itself to controllers as an Aqara Thermostat Hub W200. Meant for a bridge paired with Apple Home only. Changing the option needs an app restart and a new pairing. It is unofficial and may stop working with an iOS update. See [Apple Adaptive Temperature](https://riddix.github.io/home-assistant-matter-hub/devices/climate#apple-adaptive-temperature-ios-26-opt-in).
- **matter.js 0.18.2**: updated from 0.18.0. It includes the upstream mDNS fix for several unpaired bridges being discoverable ([#478](https://github.com/RiDDiX/home-assistant-matter-hub/issues/478)) and the upstream fix for scene recall on color lights: every color light gets its stored color back, with the right transition time. A subscription follows a controller's newer session, and moving to it is no longer logged as all subscriptions lost.
- **Long vacuum names**: Service Area room names over 128 bytes and map names over 64 bytes are cut instead of failing the endpoint.
- **Two battery sensors on one device** ([#564](https://github.com/RiDDiX/home-assistant-matter-hub/issues/564)): the auto-mapped battery no longer swaps between them on every refresh, which rebuilt the endpoint. The first one that has a value is kept, even while it is unavailable, until it is removed or disabled. Set the **Battery Sensor** in the entity mapping to choose another.
- **Alexa port hint in the bridge wizard** ([#559](https://github.com/RiDDiX/home-assistant-matter-hub/issues/559)): the hint only shows when Alexa, Multi-Controller or no controller is selected. The port field can be emptied while typing and refuses a port outside 1 to 65535.
- **Ignore single controllers (experimental)**, contributed by [@skornehl](https://github.com/skornehl) ([#567](https://github.com/RiDDiX/home-assistant-matter-hub/pull/567), [#565](https://github.com/RiDDiX/home-assistant-matter-hub/issues/565)): the Health Dashboard lists the controllers of each fabric with an ignore action. The bridges stop serving an ignored controller and close its sessions silently. You can give it a name, and you get a warning before you ignore the last working controller of a fabric. While a bridge is being paired into a fabric and for 10 minutes after, the ignored controllers of that fabric are let through, so the commissioner can read the devices. The list is also available through `GET`, `POST` and `DELETE` on `/api/settings/ignored-controllers`. The anonymized diagnostic export masks the fabric id and the peer address. This is a workaround for old Echos ([#543](https://github.com/RiDDiX/home-assistant-matter-hub/issues/543)), it does not stop Alexa from re-adding devices. A paired controller that is not served is outside normal Matter behavior, the effect on real Echos is not verified yet, and the real fix belongs to the controller's vendor, so report the problem there too. See [Alexa](https://riddix.github.io/home-assistant-matter-hub/guides/connectivity-issues#alexa).
- **Endpoint number kept after a removal** ([#543](https://github.com/RiDDiX/home-assistant-matter-hub/issues/543)): with Stable Device Identity on, an entity that was gone from Home Assistant for longer than the 5 minute removal grace comes back on its old endpoint number. Before, it got a new number and controllers such as Alexa saw a new device. A vacuum's room switches keep their numbers too. Server mode does the same. Without the flag nothing changes.
- **No double bump on start** ([#543](https://github.com/RiDDiX/home-assistant-matter-hub/issues/543)): a slow or incomplete start no longer bumps the ConfigurationVersion twice.
- **Dreame fault codes** ([#568](https://github.com/RiDDiX/home-assistant-matter-hub/issues/568)): a Dreame vacuum (`dreame_vacuum`) in error reports the cause from its `faults` attribute instead of Stuck. An empty clean water tank shows as WaterTankEmpty. A missing dust bin, a mop pad that came off or is not installed, and a full dirty water tank show as their own Matter error. Other unambiguous codes map to DustBinFull, DirtyWaterTankMissing, Stuck and FailedToFindChargingDock, and unknown codes use UnableToCompleteOperation with the Dreame text. Codes the Dreame integration treats as warnings do not decide which error is shown. See [Dreame operational errors](https://riddix.github.io/home-assistant-matter-hub/devices/robot-vacuum#dreame-operational-errors).
- **Clean mode changes that cannot be sent** ([#568](https://github.com/RiDDiX/home-assistant-matter-hub/issues/568)): when the cleaning mode, suction or mop select is unavailable or has no matching option, the controller gets a failure and keeps the previous mode instead of showing a mode the vacuum never received. On Dreame, picking a suction level in mop mode still switches the vacuum to vacuuming first.
- **Invalid fan speed tags** ([#568](https://github.com/RiDDiX/home-assistant-matter-hub/issues/568)): `customFanSpeedTags` values that are not Matter RVC clean mode tags are dropped on save and when the mapping is loaded, so they can no longer stop the vacuum endpoint from loading.
- **Failed vacuum start clears the rooms** ([#562](https://github.com/RiDDiX/home-assistant-matter-hub/issues/562)): when the start of a clean fails in Home Assistant, or the vacuum reports an error before it starts cleaning, the room list and the room shown as being cleaned are cleared instead of staying on a docked robot. Other failed calls, such as a suction change, leave the job alone.
- **Room selection during a clean** ([#562](https://github.com/RiDDiX/home-assistant-matter-hub/issues/562)): picking rooms while a job with rooms runs keeps the current room list until the next start, so Apple Home no longer drops back to Preparing.
- **Update notes in the add-on changelog** ([#560](https://github.com/RiDDiX/home-assistant-matter-hub/discussions/560)): the "Read this before updating" notes of a stable version are copied as a warning box to the top of that version's release notes. Home Assistant shows only the add-on changelog, so the notes now appear in the update dialog and in the GitHub release.
- **OTBR warning only with the route**: the startup warning about the OTBR route trap now appears only when the host really has the `fc00::/7` route on the Thread interface, not whenever an OpenThread interface exists. The route can only break replies after a controller has reached the bridge, so it never explains a pairing attempt that never arrives.
- **Network check**: the global IPv6 warning and the IPv4 check only look at the interfaces the bridge advertises, so Docker, tunnel and Thread links no longer trigger them. The warning about several unpaired bridges is gone, because matter.js 0.18.2 answers for every unpaired bridge and Alexa finds each of them.
- **Backup restore**: restoring a bridge replaces its Matter storage with the one from the backup instead of mixing in newer files, and the app restarts afterwards so the bridge runs with the restored pairings. A Docker install without a restart policy and an add-on with **Watchdog** turned off have to be started again by hand after such a restore.
- **Google Home and older bridges** ([#545](https://github.com/RiDDiX/home-assistant-matter-hub/issues/545)): a bridge paired before v2.1.0 can still carry temperature sensors merged with humidity or pressure into one Matter device. The logs in #545 and #549 point to Google Home ignoring new and removed devices on such a bridge. Since v2.1.0 every reading is its own device. If Google still shows no new devices after the update, remove the bridge in Google Home and pair it again.
- **Software version of older bridges** ([#545](https://github.com/RiDDiX/home-assistant-matter-hub/issues/545)): a bridge created on an older version kept telling controllers that version, for example 2.0.48. It now reports the version that is running.
- **Bridge changes run in order**: edits, priority changes, imports and deletes of one bridge now run one after the other in the order they arrive. Before, two of them could overlap, so one save could undo another or fail with "Port already in use" on the bridge's own port. Importing a bridge that failed to load can now reuse its port.
- **Vacuum room switches**: a room switch that could not be added or removed is tried again on the next refresh, with one warning instead of one per refresh.
- **Roborock rooms**: the room lookup stops after `--ha-message-timeout` like other Home Assistant calls, so a Roborock integration that never answers no longer holds up the device refresh.
- **Unique names**: select options with the same text, and rooms with the same name on one map, now show as "Name" and "Name 2", because Matter needs unique labels there.
- **Refresh interval**: `--home-assistant-refresh-interval` is kept between 10 and 86400 seconds. A value that is not a number falls back to 60.
- **Rooms that cannot be cleaned** ([#568](https://github.com/RiDDiX/home-assistant-matter-hub/issues/568)): a room the vacuum cannot clean now fails with "Room not available". Before, the vacuum started a whole-home clean. This covers a room that is gone from the vacuum, an old HA area or room button, an integration without room cleaning, and a Dreame with several maps that cannot switch to the room's map. A running job keeps its rooms and progress, and a room switch stays off. See [Rooms that cannot be cleaned](https://riddix.github.io/home-assistant-matter-hub/devices/robot-vacuum#rooms-that-cannot-be-cleaned).
- **Dreame maps** ([#568](https://github.com/RiDDiX/home-assistant-matter-hub/issues/568)): the map select is found on the vacuum's device, so a renamed vacuum still switches maps. If the select already shows the room's map, no switch is sent.
- **Select options**: picking an option that does not exist, or one that reads "unavailable" or "unknown", now returns an error to the controller instead of a silent success.
- **Stored mappings**: fan speed tags that are cleaning types (Vacuum, Mop, Vacuum then mop) are dropped with a warning in the log. Custom service areas without a name or service, and wind presets that are not lists of text, are ignored when the mapping loads.
- **On/Off Switch note** ([#573](https://github.com/RiDDiX/home-assistant-matter-hub/issues/573)): the mapping dialog now shows a note when the Matter device type On/Off Switch is selected. Every controller shows this type as a light, so voice commands for all lights include it. Switches left on the default type show as a plug/outlet.
- **More controller notes** ([#573](https://github.com/RiDDiX/home-assistant-matter-hub/issues/573)): the mapping dialog also shows a note for door locks (Google Home has disabled voice unlock for Matter locks), covers (Google Home cannot use covers as actions in its Automations) and robot vacuums (Google Home has limited support: start and stop work, room selection and cleaning modes may vary). In the dialog the Google Home dot for robot vacuums now shows partial support, and the [Controller Compatibility](https://riddix.github.io/home-assistant-matter-hub/guides/controller-compatibility) guide marks door locks and robot vacuums as partial for Google Home.
- **Light transitions**: the transition time a controller sends is now passed to Home Assistant for brightness steps (Step and StepWithOnOff), color temperature steps, and color changes of only hue or only saturation. Before, these changed the light at once. Move to level, color temperature, hue plus saturation and xy color commands already passed it.
- **Covers as dimmable lights**: when the controller sends a transition time, the cover service call no longer carries a `transition` field. Home Assistant does not accept that field on cover services.
- **Attestation warning** ([#575](https://github.com/RiDDiX/home-assistant-matter-hub/issues/575)): when a controller reads the attestation and then cancels pairing with `armFailSafe` 0 before it asks for a CSR, HAMH now writes its attestation warning to the log at once instead of 30 seconds later. Controllers that just go quiet still get the warning after 30 seconds. The warning names the bridge, so logs with several bridges can be told apart. Philips Ambiscape on Ambilight TVs cancels like this because it only accepts CSA certified devices, and it still cannot pair. See [Connectivity Issues](https://riddix.github.io/home-assistant-matter-hub/guides/connectivity-issues#controllers-that-only-pair-with-csa-certified-products).
- **Google "too cold / too warm"** ([#576](https://github.com/RiDDiX/home-assistant-matter-hub/issues/576)): Google Home sends these as a SetpointRaiseLower command without a mode. HAMH now handles it: Heat on a heat-only thermostat, Cool on a cool-only one, the active mode on one that does both, and both setpoints in Auto.
- **Google brightness and volume** ([#41](https://github.com/RiDDiX/home-assistant-matter-hub/issues/41)): move to level and step commands (and their WithOnOff variants) sent without a transition time are accepted again on lights, media players and plugin dimmable devices. Plain move to level and step were rejected on matter.js 0.18.x.
- **Auto-only climate entities** ([#577](https://github.com/RiDDiX/home-assistant-matter-hub/issues/577)): a system mode write from a controller now maps to an HVAC mode the entity offers. Climate entities that only offer auto, or only fan or dry, no longer get a mode Home Assistant rejects.
- **Dependency updates**: updated dependencies to resolve security alerts. No change in behavior.
- **Login for risky actions**: without a login, plugin install, upload and uninstall, backup restore, restart and backup downloads that contain the Matter identity now answer 403, unless the request comes through Home Assistant ingress or from a whitelisted address. Set a login to use them from localhost. See [Reverse Proxy](https://riddix.github.io/home-assistant-matter-hub/guides/reverse-proxy).
- **Bridges with a broken filter**: a bridge whose entity filter fails when it loads stays in the list as Failed with the reason. It can be edited or deleted, and it starts right after an edit that fixes it. Bridge import rejects reserved ids such as `app`, `backups` and `plugin-packages`.
- **Valetudo**: a renamed Valetudo robot with a Valetudo identifier in its mapping now gets the MQTT segment command. The identifier field shows for every vacuum. See [Valetudo Support](https://riddix.github.io/home-assistant-matter-hub/devices/robot-vacuum#valetudo-support).
- **Vacuum rooms**: rooms with ids from 156 up, for example Dreame rooms on a second floor, now get a run mode. Existing mode numbers stay the same. A job that ends in an error marks the rooms it never reached as Skipped.
- **Valves**: an offline valve keeps its last state, and a moving valve reports where it is heading.
- **Power readings**: mapped power, voltage and current read empty while their sensor is unavailable.
- **Media player volume**: volume step commands from a controller now reach Home Assistant.
- **Air purifier sensors**: explicitly mapped temperature and humidity sensors outside the bridge filter are kept.
- **VeSync**: devices show as unreachable after three failed polls in a row.
- **Camera and security plugins**: a Home Assistant URL with a trailing slash works. A late camera answer for an ended or replaced session leaves the newer stream running.
- **Existing mappings**: adding a mapping for an entity that already has one shows a warning with an "Edit existing" button.
- **API and options**: PUT /bridges/priorities checks its body, a restart that meets a delete of the same bridge stops there, and `--ha-message-timeout` below 1000 falls back to 60000.
- **Standalone Docker image**: keeps its heap limit when NODE_OPTIONS is set.
- **Entity mappings**: a saved, deleted or imported mapping now applies right away. Before, a new custom name or device type only showed up after the next change in the Home Assistant registry ([#580](https://github.com/RiDDiX/home-assistant-matter-hub/issues/580)).
- **Device names**: an entity without a friendly name now uses its registry name instead of the entity id.

**Previously in v2.1.0:**
- **Vacuum room switches**: a vacuum with room switches that disappears from Home Assistant no longer breaks the bridge refresh during the 5 minute removal grace. Before, every refresh in that window failed and newly added entities got no state updates.
- **Long custom names**: an entity with a custom name that is very long in bytes, for example 60 Chinese characters, now gets a shorter endpoint id and mounts. Before, it failed with a file name too long error and never showed up. Names that already worked keep their id.
- **Stable device identity**: with the opt-in `stableIdentity` flag, a new entity that takes the old entity id of a renamed entity gets its own identity. Before, both could end up with the same Matter unique id and serial number.
- **Local API access in the add-on**: two new add-on options, `allow_local_access` (off by default) and `local_api_password` ([#551](https://github.com/RiDDiX/home-assistant-matter-hub/issues/551)). With the switch on, programs on the Home Assistant host, for example a custom integration in Home Assistant Core, reach the API at `http://127.0.0.1:<port>`; the add-on log prints the URL at start. With a password set, they log in with basic auth, user name `hamh`. Without a password they need no login, unless a password is set under **Settings** in the HAMH UI, and the add-on log warns at start that every process on the host has full control. With a password set and the switch off, local access stays closed and the add-on log says so. The sidebar panel keeps working without the password. See the FAQ entry "How can an integration on the same host reach the add-on API?" in the documentation.
- **IP whitelist log**: a client refused by `--http-ip-whitelist` now shows in the log as a warning, once per address and at most 50 per run, for all install types. Before, it was only visible at the lowest log level, or not at all for WebSocket. An entry that is neither an IP nor a CIDR is reported at start and ignored. Whitespace around an entry is trimmed.
- **Vacuum mode selects that go unavailable**: a vacuum whose cleaning mode, suction level and water volume selects go unavailable, as seen with Dreame, now keeps its mop modes in the clean mode list, also when the selects are already unavailable at start ([#552](https://github.com/RiDDiX/home-assistant-matter-hub/issues/552)). An unavailable suction or mop select no longer shows up as a made-up fan speed or mop level, and no `unavailable` option is sent back to Home Assistant. A vacuum attribute `cleaning_mode` of `unknown` is ignored, the cleaning mode select is used instead. These vacuums also no longer fail with "Can not use unsupported mode: 50".
- **Unavailable selects**: a `select` or `input_select` entity in state `unavailable` or `unknown` now keeps its last mode. Before, it jumped to the first option.
- **Fan and air purifier values at start**: a fan or air purifier that is unavailable while the bridge starts now keeps its last speed range instead of falling back to 3 steps, and an air purifier whose filter sensor is unavailable at start keeps its last filter condition instead of showing 100 % ([#505](https://github.com/RiDDiX/home-assistant-matter-hub/issues/505)). An auto-composed air purifier now picks up its sensors when they show up after the first refresh, without a restart.
- **Diagnostics**: the diagnostic export now carries the whole log buffer, 1000 lines on every host. The log names session, peer and fabric when a controller ends a subscription, and server mode logs the endpoint number before a device is removed after the grace window.
- **Start after a host reboot**: a paired bridge now waits up to 10 minutes for Home Assistant before it starts, instead of 30 seconds, so controllers no longer see an empty bridge while Home Assistant is still booting ([#543](https://github.com/RiDDiX/home-assistant-matter-hub/issues/543)). The log shows the wait once a minute. A bridge that is not paired yet still starts after 30 seconds.
- **Labels and areas at start**: when the label or area list fails to load on the first try, the bridge retries instead of starting without the entities matched by label.
- **Logs**: `Session closed` is now an info line unless a subscribed controller loses its last session unexpectedly. With Stable Device Identity off, renaming an entity in Home Assistant logs a hint that controllers will see it as a new device.
- **Lights unavailable at start**: a light that was unavailable in Home Assistant when the bridge started was exposed as a reduced light type and stayed that way. It now gets its full type, with dimming and color, once Home Assistant reports its real capabilities. Found while looking into [#549](https://github.com/RiDDiX/home-assistant-matter-hub/issues/549).
- **Light color**: a color change sent together with other light changes now reaches Home Assistant with a single color value instead of two conflicting ones. A color set by XY value no longer snaps back for a moment to the previous hue and saturation.
- **Refused commands**: a command Home Assistant refuses, for example an unsupported value, no longer counts toward temporarily blocking the entity. Only connection failures do.
- **Event entities**: an event entity with an empty or broken `event_types` list no longer fails to load.
- **Stable Device Identity**: when deleting an identity could not be written to disk, the write is now retried, so the deleted entry does not come back after a restart.
- **Start**: the per-bridge start timeout now covers the 10 minute wait for Home Assistant, so a paired bridge that is still waiting is no longer reported as `still pending after 5 min`.
- **Factory reset**: removing the bridge from the last controller could crash the whole app when the Matter port was taken at that moment, and the web UI stayed down until a restart. The bridge now resets through its own stop and start and retries, and the root unique id is renewed on that path too ([#549](https://github.com/RiDDiX/home-assistant-matter-hub/issues/549)). A stop or delete during a factory reset is no longer undone by the reset's own restart.
- **Runtime crashes**: after a fatal runtime crash the process now exits with code 1 instead of staying up without the web UI.
- **mDNS**: the startup warning about Docker interfaces and the matching Network Diagnostics check are gone, since matter.js announces each interface with its own addresses only ([#543](https://github.com/RiDDiX/home-assistant-matter-hub/issues/543)). The OTBR warning now names the `fc00::/7` route. New warnings show up for a container without host networking and for a configured mDNS interface that does not exist. The global IPv6 warning only looks at the pinned interface.
- **Add-on**: a cleared `mdns_network_interface` option no longer stops mDNS.
- **Labels and areas at start**: label and area lists that Home Assistant refuses for good, for example with a non-admin token, are no longer retried, which saves a few seconds per start.
- **Pairing**: the session supervisor no longer closes a session while a pairing is in progress.
- **Lights unknown at start**: a light that is `unknown` at start is no longer rebuilt once.
- **Add-on storage check**: if `/config` is not mapped to the Home Assistant host, as with a Supervisor older than 2026.07.1 that does not know the new `app_config` map type, the add-on now stops with a clear message instead of starting on empty storage. Existing data on the host is untouched ([#553](https://github.com/RiDDiX/home-assistant-matter-hub/issues/553)).
- **Add-on**: the manifest now uses the `app_config` map type, which removes the Supervisor warning `uses legacy map type 'addon_config'`. Same folder as before, nothing to migrate ([#553](https://github.com/RiDDiX/home-assistant-matter-hub/issues/553)).
- **mDNS**: an address change is now logged when the address set changes again while a refresh retry is pending.
- **Room Air Conditioner power state**: a climate shown as Room Air Conditioner (it has fan modes) now follows the Home Assistant power state also when the entity has no turn on/turn off support, or when `disableClimateOnOff` or `climateBlockOff` is set. Before, it always read Off there and a power command from the controller went nowhere. A blocked command is still not sent to Home Assistant ([#549](https://github.com/RiDDiX/home-assistant-matter-hub/issues/549)).
- **Entity taken off after an error**: an entity that was removed from the bridge after an internal error is now brought back once instead of staying away until the next restart.
- **Device refresh**: a refresh no longer subscribes all entities again at Home Assistant when the entity set did not change, which lowers the load on large bridges.
- **Battery**: the PowerSource cluster now reports Order 0 instead of 47.
- **Prefer Entity Alias**: new opt-in bridge flag `preferEntityAlias` (default off). With it on, the first Home Assistant alias of an entity (entity settings, Voice assistants, Aliases) is used as the Matter device name. A per-entity custom name still wins, the alias ranks above `preferEntityRegistryName`, and entities without an alias keep their normal name. Alias edits reach the bridge with the next registry refresh, about a minute. Home Assistant keeps the alias order from 2026.4 on, on older versions use a single alias per entity ([#555](https://github.com/RiDDiX/home-assistant-matter-hub/issues/555)).
- **Device names**: Bridge Mode and Server Mode now resolve device names in one place, so both behave the same. A blank registry name falls back to the original name, then the friendly name, in both.
- **Alarm control panel**: the description of the mode select is cut to the Matter limit of 64 bytes, so a very long panel name no longer exceeds it.
- **Server Mode**: `productLabel` now follows a per-entity `customProductName`, as Bridge Mode already did.
- **Security plugin**: when the alarm trips while the Home Assistant connection is down, its alerts (sirens, scripts) are sent once the connection is back, as long as the alarm is still triggered. A turn-off that failed during an earlier alarm no longer switches off a siren that a newer trip turned on.
- **Locks**: when a controller removes a user, the code is also cleared on the physical keypad (usercode passthrough) if the PIN was disabled in the web UI. "Clear all PIN credentials" (credential index 0xFFFE) now clears the PIN.
- **API**: the Home Assistant routes `/api/home-assistant/entities`, `/api/home-assistant/entities/:entityId` and `/api/home-assistant/devices/:id` and the bridge device list no longer return the camera `access_token` and `entity_picture` values. They read `[redacted]`.
- **HTTP login**: start stops with an error when only one of `--http-auth-username` and `--http-auth-password` (`HAMH_HTTP_AUTH_USERNAME`, `HAMH_HTTP_AUTH_PASSWORD`) is set. Before, the web UI started without a login.
- **Entity filters**: regex rules are evaluated with a 2 second budget. The filter preview rejects a pattern that takes longer. A running bridge with such a filter keeps its devices and logs an error, a bridge that starts with it shows as Failed with the reason. Before, such a pattern froze the whole app.
- **Vacuum**: a vacuum that was unavailable when its endpoint was built gets its rooms once they arrive, with one rebuild and the same endpoint number. For vacuums that clean one room per command, an error state ends the room queue and a plain clean no longer runs rooms left over from an earlier job. Room switches (`vacuumRoomSwitches`) keep their endpoint numbers when the vacuum is disabled in the mapping and enabled again.
- **Battery**: with auto battery mapping, the battery sensor of a device whose main entity is disabled in the mapping, or mapped to a different battery sensor, shows up as its own sensor again. Before it was shown nowhere. `disableBatteryMapping` is unchanged and still hides the sensor.
- **Air purifier**: a non-numeric `filter_life` attribute is ignored. Before it could stop the attribute reports of the whole bridge.
- **Server Mode**: a device whose mount failed is mounted on the next refresh. Before it was reported as added while missing.
- **Bridge reliability**: an entity closed after a runtime error gets a new remount attempt after one hour. Stopping all bridges ends a start-all that is still running. Auto recovery no longer restarts a bridge that was stopped during the pass. One broken stored bridge record no longer keeps the app from starting, and restore refuses bridge records without an id or basic information.
- **Alarm control panel**: the mode select keeps its last mode while the panel is triggered, arming, pending or unavailable. Before it showed Disarmed.
- **Thermostat, buttons and covers**: the SetpointRaiseLower command stays inside the min and max limits. Button event types `multi_press_1`, `multi_press_2`, ... report their own press count, before all counted as a double press. A cover without position support and with the open/close swap option sends a mid-range percent to the same end a position cover would.
- **Maintenance**: 12 unused dependencies and dead code removed.
- **Web login (action needed for Docker and standalone)**: without a login, the web UI and API now only answer requests from the machine running the app (`http://localhost:8482`), through Home Assistant ingress, and from addresses listed in `--http-ip-whitelist`. Every other device gets a `403`, and the log shows a warning at start. Set `HAMH_HTTP_AUTH_USERNAME` and `HAMH_HTTP_AUTH_PASSWORD`, or set a login under Settings from the machine itself. The add-on through Home Assistant is not affected. Before, an install without a login was open to the whole network.
- **Web login**: a login can only be removed in Settings from a device that still gets in afterwards, other devices get an error instead of locking themselves out. Usernames cannot contain a colon.
- **Backup restore**: the files of a bridge are staged first and the bridge is stopped only then. If a step fails, the old files and mappings are put back and the bridge starts again. A second restore or a restart during a running restore is refused.
- **Backup restore**: app-wide data (web login, settings, lock credentials, saved device identities) is only restored with the new option "Restore app-wide data" (`restoreAppData` in the API), off by default for uploads and stored backups. Before, every restore with identities replaced it. The restore result now shows the error texts, not only their count.
- **Backups**: stored backups get a unique file name, so two backups in the same second no longer overwrite each other, and backup and restored files are readable by the app user only. Full backups can contain plugin passwords and tokens in plain text, the UI and the README inside the ZIP say so.
- **Logs**: lock PINs, credential data, group keys and the pairing verifier are replaced with `[redacted]` in the Matter log lines.
- **Pairing logs** ([#549](https://github.com/RiDDiX/home-assistant-matter-hub/issues/549)): while a controller is commissioning a bridge, the Matter read and write requests are logged at debug level, also when the log level is `info`. The level returns when commissioning ends.
- **State updates**: a state write that failed is tried once more with the next update, and the log names the entity. A blank temperature attribute of a climate entity is no longer read as 0 degrees.
- **Bridges**: "Restart all" no longer waits forever on a bridge that does not stop or start, it logs the bridge and moves on. While a bridge is edited, its old and new port stay reserved.
- **Home Assistant connection**: the wait for Home Assistant at start ends after 10 minutes also when Home Assistant keeps the connection open without answering, and that connection is closed before the next attempt.
- **Web UI**: the pages for creating and editing bridges, area setup, network map, plugins and settings load on demand.
- **Bridge start** ([#543](https://github.com/RiDDiX/home-assistant-matter-hub/issues/543)): a paired bridge no longer goes online without a device whose Home Assistant state is still missing at start. It reloads the registry for up to 30 seconds, then starts. The wait of up to 10 minutes stays for the case that Home Assistant itself is not ready.
- **Bridge start**: a bridge that is stopped or restarted while it is still starting stays stopped. A start that finishes late no longer brings it back online.
- **Factory reset**: when the reset fails, the bridge keeps its saved device identities and shows Failed, so auto recovery starts it again, and the API answers `500`. Before, the identities were deleted first and the bridge stayed stopped.
- **Server mode**: the configuration version goes up when the endpoints of the device change, as it does for bridges since v2.0.60.
- **Device identities**: a stop or shutdown waits for a device identity write that is still running, so the last change is saved.
- **Logs** ([#543](https://github.com/RiDDiX/home-assistant-matter-hub/issues/543)): "All subscriptions lost", "Closing stale session" and "Closing dead session" are logged at INFO instead of WARN. They are the normal cleanup when a controller drops its session, as older Echo Dots do about 30 minutes after subscribing.
- **Large bridges**: a device refresh no longer compares every entity with every endpoint.
- **Bridge start** ([#543](https://github.com/RiDDiX/home-assistant-matter-hub/issues/543)): a paired bridge also waits when a device it already had could not be created or added at start. It retries for up to 30 seconds, then starts without it.
- **Device class filter** ([#543](https://github.com/RiDDiX/home-assistant-matter-hub/issues/543)): a filter on a device class remembers the last class of each entity and uses it while the state is missing, unavailable or unknown. Before, such a device could drop out of the bridge until its state came back.
- **Bridge refresh**: a refresh while Home Assistant is not running, or with an empty registry, keeps the last good device list.
- **Home Assistant data**: a changed device class triggers a registry reload, also when it arrives over the live subscription.
- **Cover percentage flags** ([#448](https://github.com/RiDDiX/home-assistant-matter-hub/discussions/448)): a changed cover percentage flag reaches the controllers when the bridge is saved. Before, the old number stayed until the cover moved in Home Assistant or the bridge restarted.
- **Web UI** ([#448](https://github.com/RiDDiX/home-assistant-matter-hub/discussions/448)): the cover chip on the endpoint card follows the cover flags of the bridge. With "Use Home Assistant Percentage for Covers" on, a cover at 80% in Home Assistant was shown as 20% open.
- **Cover tilt**: open and close tilt on covers that only take a tilt position go to the right end when a cover percentage flag is on, and follow the per-cover open/close swap.
- **Cover positions**: a fractional Home Assistant position such as 66.7 is rounded before it goes to Matter, and position commands reach Home Assistant as whole percent.
- **Cover flag texts**: the descriptions of the three cover flags, the wizard option (now "Swap Cover Open/Close") and the cover docs say what each flag does. With "Use Home Assistant Percentage for Covers" on, exactly 0% still opens and exactly 100% still closes, because Alexa sends open and close that way.
- **Temperature, humidity and pressure sensors** ([#549](https://github.com/RiDDiX/home-assistant-matter-hub/issues/549)): humidity and pressure no longer share the endpoint of the temperature sensor. Each reading is its own device with one device type. Before, the temperature endpoint carried two or three device types. The temperature device keeps its identity, controllers find humidity and pressure as new devices, and no new pairing is needed. With Auto Composed Devices on, the readings stay sub-devices of one device as before.
- **Auto Humidity Mapping and Auto Pressure Mapping**: with a temperature sensor in the bridge, the humidity and pressure sensors of the same Home Assistant device are added as their own devices, also when the filter does not match them. Exclude rules, hidden entities and "Disable this entity" on the sensor are honored.
- **Upgrade note**: a humidity or pressure sensor that was disabled in its mapping or excluded to avoid a duplicate device is no longer reported, because the reading now only exists on that sensor's own device. Re-enable it or turn on Auto Composed Devices. The bridge logs one warning per sensor and lists it on the Diagnostics page.
- **Humidity and pressure sensor in the entity mapping**: the picked sensor needs a humidity or pressure device class, or no device class and a unit of % or a pressure unit. Anything else is ignored with a warning. Before, any sensor was accepted.
- **Battery**: with Auto Battery Mapping on, the battery of a sensor shows on its temperature device only, not also on its humidity and pressure devices.
- **Standalone devices**: a standalone device with a temperature sensor gets the humidity and pressure sensors of the same Home Assistant device as separate devices too, within the limit of ten.
- **Sub-path header**: behind a reverse proxy that removes a sub-path from the URL, `X-Forwarded-Prefix` is now the header for that sub-path. `X-Ingress-Path`, the header Home Assistant ingress sends, keeps working. When both arrive, `X-Forwarded-Prefix` wins, thanks [@felipecrs](https://github.com/felipecrs) ([#557](https://github.com/RiDDiX/home-assistant-matter-hub/pull/557))
- **Removed sub-path** ([#557](https://github.com/RiDDiX/home-assistant-matter-hub/pull/557)): a request with `X-Forwarded-Prefix` for a sub-path the proxy had already removed got a 400 "URL ... does not match base url ...", also when both headers were present. Home Assistant has an open proposal to send `X-Forwarded-Prefix` on ingress ([home-assistant/core#193747](https://github.com/home-assistant/core/pull/193747)). With it, every add-on page would have failed.
- **Query strings through ingress** ([#557](https://github.com/RiDDiX/home-assistant-matter-hub/pull/557)): query strings of requests through ingress are no longer rewritten. Before, `?u=a//b` arrived as `?u=a/b`.
- **Sub-path kept in the URL (deprecated)** ([#557](https://github.com/RiDDiX/home-assistant-matter-hub/pull/557)): the setup of the old guide, where the proxy keeps the sub-path in the URL and also sets `X-Forwarded-Prefix`, still works, and HAMH logs a warning once. Use `--http-base-path` for a kept sub-path, or let the proxy remove it.
- **Sub-path header value** ([#557](https://github.com/RiDDiX/home-assistant-matter-hub/pull/557)): the sub-path header must be a plain path such as `/hamh`. Only letters, digits and `/ - _ . ~ %` are accepted, anything else gets a 400. Before, a backslash or a tab in the header could point the page's base URL at another host.
- **Base path behind a proxy** ([#557](https://github.com/RiDDiX/home-assistant-matter-hub/pull/557)): with `--http-base-path` behind a proxy that removes a sub-path, opening `/` redirects inside the proxy's sub-path. Before, it redirected to the bare base path.

**Previously in v2.0.60:**
- **Dependency updates** for open security alerts (multer, undici, handlebars, vite and others)
- **Fans pick up speed and direction added later**: a fan that got its speed or direction after the bridge started (LocalTuya set up later, for example) stayed an on/off device. It is now rebuilt with the new controls ([#515](https://github.com/RiDDiX/home-assistant-matter-hub/issues/515))
- **Cooling temperature turns an Off thermostat back on**: on heat and cool thermostats, a cooling temperature sent while Off was dropped. It now switches the thermostat to Cool, the same way a heating temperature already switched it to Heat. Both show the new mode right away instead of Off until Home Assistant confirms, which Alexa answered with "not responding" ([#519](https://github.com/RiDDiX/home-assistant-matter-hub/issues/519))
- **Block Off for thermostats**: the new **Refuse Off from Matter controllers** switch in a climate entity's mapping stops controllers and voice commands from turning it off. Changing the temperature still works. It is meant for heating-only thermostats where Off also stops the schedule, since Apple Home always shows them with a power button ([#527](https://github.com/RiDDiX/home-assistant-matter-hub/discussions/527))
- **Model name instead of model number**: the new **Product Name from Model** bridge option, off by default, sends the model Home Assistant shows for the device (like `Smart Lock Pro`) instead of its model ID (like `178`). Apple Home shows it under Model ([#507](https://github.com/RiDDiX/home-assistant-matter-hub/discussions/507))
- **Docs**: leave the **Wedge Watchdog** bridge setting off on bridges that only Google Home uses. Google hubs stay quiet between updates, so the watchdog would reconnect them about every 50 minutes for nothing ([#526](https://github.com/RiDDiX/home-assistant-matter-hub/issues/526))
- **A factory reset gives the bridge a new unique ID**: the bridge kept its unique ID through a factory reset, which Matter does not allow. After a bridge is switched out of server mode, Alexa can refuse every new pairing with error GS014. Delete the device in the Alexa app, factory-reset the bridge in HAMH and pair again ([#530](https://github.com/RiDDiX/home-assistant-matter-hub/issues/530))
- **Fewer false certificate warnings**: the log warning for a controller that stops after checking the bridge certificates now waits 30 seconds instead of 10. An Echo that paired fine took 14 seconds ([#530](https://github.com/RiDDiX/home-assistant-matter-hub/issues/530))
- **Backup restore keeps every mapping setting**: restoring a backup, uploaded or picked from Stored Backups, dropped about 16 entity mapping settings, among them custom product and vendor names, vacuum charging and current room sensors and several climate options. All of them are restored now
- **Room names survive a failed Home Assistant query**: when Home Assistant did not answer the request for its areas, HAMH treated every room as deleted and refreshed all bridges, then again once the answer came. Devices added in that moment got no room name. The last known rooms now stay
- **Docs**: the connectivity guide lists Linksys Velop and other routers with "Express Forwarding" under Known Affected Equipment. With it on, Google Home on Android finds the bridge but never connects; turn Express Forwarding off ([#523](https://github.com/RiDDiX/home-assistant-matter-hub/issues/523))
- **Log level `silly` works**: the add-on and the command line offer `silly`, but the app crashed at startup with `Unsupported log level "silly"`. `--log-level debug` with a space instead of `=` crashed too. `MATTER_*` environment variables and a `~/.matter/config.json` are now ignored, as they were meant to be
- **A new bridge port takes effect right away**: after you changed a bridge's port, it kept listening on the old one until the whole app restarted. A running bridge, or one that failed to start on a taken port, now restarts on the new port; a stopped one uses it when it starts
- **Alpha no longer offers a downgrade**: the update check showed the older stable release as an update on every alpha. It now only reports a release that is newer than the installed version
- **Bridge pages ready for translation**: bridge details, status, diagnostics and the health dashboard had English texts built in. Status chips, tooltips and code labels now show in your language; the remaining texts stay English until each language adds them
- **Vietnamese translation**: new `vi` language for the web UI, thanks [@nhok3296](https://github.com/nhok3296) ([#537](https://github.com/RiDDiX/home-assistant-matter-hub/issues/537))
- **Vacuum modes match the robot when only the vacuum is exported**: with the cleaning mode select outside the bridge filter, the vacuum offered vacuum, mop, vacuum and mop and vacuum then mop even when the robot supports fewer. The select's options are read anyway and the select stays unexported, thanks [@Alexander-Hue](https://github.com/Alexander-Hue) ([#533](https://github.com/RiDDiX/home-assistant-matter-hub/pull/533))
- **Vacuum & Mop on combined-only robots**: a cleaning mode select with `vacuum` and `vac_and_mop`, as the official Roborock integration offers since Home Assistant 2026.8, had `vac_and_mop` read as mop only. The water intensity modes are now Vacuum & Mop Low/Medium/High and start the combined mode. On a Roborock that also offers `mop`, Apple Home's Mop mode now runs mop only and a separate Vacuum & Mop mode appears, thanks [@Alexander-Hue](https://github.com/Alexander-Hue) ([#532](https://github.com/RiDDiX/home-assistant-matter-hub/pull/532))
- **One fan speed per Apple Home intensity**: Apple Home's Max picked Turbo on robots where Turbo and Max shared the Max tag. Each intensity tag (Quiet, Automatic, Max) now goes to one fan speed. The other speeds keep their mode but lose the tag, for example Dreame `strong` or Ecovacs `max`. A Custom Tag Mapping decides which speed gets a tag, thanks [@Alexander-Hue](https://github.com/Alexander-Hue) ([#534](https://github.com/RiDDiX/home-assistant-matter-hub/pull/534))
- **Roborock error causes reach the controller**: every vacuum error was reported as Stuck. With the Roborock error sensor, found automatically or set as Operational Error Sensor in the entity mapping, causes like a missing dust bin, jammed wheels or a dock that cannot be found map to their Matter error codes and carry the cause text. An offline vacuum now reports Stopped instead of an error, thanks [@Alexander-Hue](https://github.com/Alexander-Hue) ([#535](https://github.com/RiDDiX/home-assistant-matter-hub/pull/535))
- **Roborock jobs survive a recharge mid-clean**: when a Roborock went back to charge in the middle of a job, the Matter job ended there. With the Roborock Cleaning binary sensor enabled, the job stays active through the return, charging and the resume, and completes once at the real end. Restart the add-on after enabling the sensor, thanks [@Alexander-Hue](https://github.com/Alexander-Hue) ([#536](https://github.com/RiDDiX/home-assistant-matter-hub/pull/536))
- **Vacuum readiness sensor (opt-in)**: the vacuum entity mapping has a new Readiness Entity, for example the Roomba+ readiness sensor. While the robot saves or downloads a map, the controller shows Updating Maps and refuses Start; other not-ready values report that the robot cannot start right now. Without this mapping nothing changes, thanks [@zebulah](https://github.com/zebulah) ([#538](https://github.com/RiDDiX/home-assistant-matter-hub/pull/538))
- **New web UI shell**: a labeled sidebar replaces the icon row in the top bar, which was cut off on tablets, and phones get a menu drawer. Colors meet WCAG AA in light and dark, keyboard focus is visible and cards share one flat style
- **No more blank page or request loop**: a failed bridge or device request no longer blanks the whole web UI, and Area Setup no longer asks the backend for the area summary in a loop
- **Create and Edit Bridge**: the extra Submit button that did nothing is gone, Save is the main button
- **Health page**: leaving it no longer leaves a connection behind, and the Translation Editor opens on demand, so the page loads quickly
- **Bridge import applies right away**: imported bridges show up and start without an app restart, an overwrite import changes the running bridge, and a port that is already taken moves to the next free one. A bridge that fails validation is listed with a short reason
- **Cleared bridge fields stay cleared**: emptying Country Code, the serial number or unique ID suffix or the session age, or picking the Auto icon, now removes the stored value instead of keeping it
- **Factory reset needs a running bridge**: a stopped bridge answers with an error and keeps its device identities, and the menu entry is disabled until the bridge runs
- **Bridge menu**: Start or Stop, Clone and Export for each bridge, with a spinner while sync, reset, start or stop are running
- **Mapping profile import matches by domain**: a profile entry now applies to the one entity of its domain on the target bridge, as the preview showed
- **Lock PINs keep their switch**: editing a PIN no longer turns a disabled credential back on, and the name can be cleared
- **Web UI fixes**: copy buttons work over plain http on the LAN, Stop All, Restart All, clearing logs, uninstalling a plugin and deleting a mapping ask first, Save cannot create a bridge twice, filtering devices on a later page no longer shows an empty page, a failed refresh keeps the last data, leak and motion sensors read Detected or Clear, the status chip shows the real health state and links to Health, and the language menu sits in the sidebar and works with the keyboard
- **More of the web UI can be translated**: about 440 texts that were fixed English now go through the translation files, and Polish is listed in the language menu
- **Web API hardening**: a request with a broken percent escape, a backup download named `.` or an oversized backup upload no longer stops the hub; backup restore and bridge icon upload refuse bridge ids that point outside the storage folder; the installed plugins list no longer returns plugin secrets; plugin install accepts a version or tag only, not a URL or path, and npm runs without the hub's tokens
- **Backups carry more and restore cleanly**: the zip now includes lock PINs, the web UI login, frozen device identities and plugin settings, backup.json no longer carries the pairing code or runtime status, restore stops the affected bridges first and migrates bridge settings from older releases, and a restore that applied nothing answers with its errors
- **Bridges no longer trip over themselves**: two device refreshes at once (for example a recovery start during a Home Assistant restart) ran in parallel and could mark devices as failed or, in server mode, leave one device broken until restart; refreshes now run one after another, and Stop, Delete or a port change wait for a start that is still running (at most 60 s)
- **Shared bridge lifecycle**: Bridge Mode and Server Mode now share one lifecycle implementation, so guards and fixes can no longer drift apart
- **Cameras**: a live view whose connection dropped is cleaned up instead of leaving the stream open, snapshots give up after 15 s, a Home Assistant reconnect no longer replays old stream offers, and the unsupported SolicitOffer flow is refused instead of starting a stream nobody receives
- **Sensors**: pressure in bar, cbar and psi is reported (it was dropped before), out-of-range pressure is clamped, humidity above 100 % no longer sticks at the previous value
- **Mapping profiles keep every field**: export and import round-trip composed devices, select-as-switch, custom names and all other mapping settings
- **Smaller fixes**: deleting a bridge drops its mappings, the device refresh no longer scans the whole Home Assistant registry per device, a registry poll no longer overwrites a newer sensor value, plugin settings are written atomically, repeated brightness writes at the same level skip the Home Assistant call, the Devices and Network Map pages reload only the bridge that changed, SVG icons are served sandboxed, and the never-working `vacuumIncludeUnnamedRooms` flag is gone from the docs
- **Group sensors are ready before bridges start**: after a Home Assistant restart, a sensor group helper can still lack its device class when Home Assistant reports running, so its temperature, humidity or pressure devices were missing from the first device list and appeared a minute later as new devices on Google Home. The hub now waits up to 60 s for such groups before bridges start. A group that stays incomplete is named in the log and picked up by the next registry refresh as before (#540, thanks @KRZ303)
- **Factory reset during pairing**: a factory reset while a controller was still pairing (fail-safe armed after AddNOC) logged "Datasource not yet initialized" errors. The hub now rolls the open pairing back before it erases the bridge ([#541](https://github.com/RiDDiX/home-assistant-matter-hub/discussions/541)).
- **Unique ID Suffix help text**: the setting takes effect after a restart of the whole app (add-on), a bridge restart is not enough; a new bridge uses it right away.
- **Device fixes from a second code audit**: pumps switch again, Hue buttons send one press per tap, TVs and speakers without full power or volume support now control Home Assistant, the remote Mute key works, water heaters turn off with their own off mode, humidifiers show 0 while off and respect their humidity range, fan speed steps and wind modes work on preset-only fans and air conditioners, Fahrenheit setpoints are sent without rounding noise, and robot vacuums with two rooms of the same name stay on the bridge.
- **Units and composed devices**: mapped power, energy, voltage and current sensors in kW, mW, Wh, MWh, mV or mA are converted instead of being read as W or kWh. Composed sensors, air purifiers and climate fans refresh mapped power, battery and filter values.
- **Locks**: the PIN length in the web UI follows the lock's PIN length setting, wrong PINs are counted with the advertised lockout, and a PIN added to a slot a controller created stays enabled.
- **Plugins**: installs and uninstalls are no longer lost when a bridge saves plugin settings, uploads run one at a time, settings saved while a built-in plugin is disabled are kept, and a plugin that fails while reporting its settings no longer stops its bridge.
- **Reliability**: a Home Assistant service that rejects calls no longer blocks every device for 30 s, auto recovery records failed retries as failed, restarts no longer wait while the web UI is open, and a change of the Home Assistant unit system is picked up without a restart.
- **Backups**: the retention limit counts automatic backups only, manual backups are kept. A restore that includes app settings restarts the app.
- **Web API and Docker**: bridge import checks bridge ids and ports, websocket messages are size limited, the IP whitelist also applies to the websocket, the standalone image health check follows `HAMH_HTTP_PORT`, and npm installs report their version.
- **Google voice colors**: a voice color or brightness command on a light that is already on no longer sends a second empty turn on to Home Assistant. That second call cut the color fade short on lights such as the Shelly RGBW, so the light kept its old color ([#542](https://github.com/RiDDiX/home-assistant-matter-hub/issues/542)).
- **Session logs and switch callbacks**: a session close now logs the matter.js subscription ids, the stale session timer is cleared before it is re-armed, a close error is logged instead of swallowed, and a switch press reuses one callback instead of leaking a handler per press ([#543](https://github.com/RiDDiX/home-assistant-matter-hub/issues/543)).
- **Host and Origin checks**: the web UI and the WebSocket reject requests whose `Host` is not a local name or IP and browser requests whose `Origin` does not match, which blocks DNS rebinding and cross-site WebSocket access. Public proxy names go into the new `--http-allowed-hosts` option, see the warning above. The WebSocket upgrade now enforces basic auth, before it answered without credentials and sent the pairing codes of every bridge to any client. The IP whitelist runs before basic auth, so denied addresses get no login prompt. Plugin names starting with a dash are rejected, a backup restore is capped at 200 MB in total, and the ingress path is escaped in the page header.
- **Fans on Auto**: a fan or air purifier that Home Assistant reports as on without a speed, such as a Dyson in Auto, now shows as on instead of off, so the Apple Home tile no longer hangs on "Turning...". The stand-in speed is not saved, a restart does not push it back to the fan ([#546](https://github.com/RiDDiX/home-assistant-matter-hub/issues/546)).
- **Label renames and mDNS log**: a renamed Home Assistant label is picked up on the next refresh, a failed label or area fetch is logged as a warning, and the mDNS address warning lists which addresses were added or removed ([#545](https://github.com/RiDDiX/home-assistant-matter-hub/issues/545)).
- **Thermostat setpoint from Off**: a setpoint set while the thermostat is Off now resumes it and sends the mode together with the temperature. ZHA climate entities such as the Sonoff TRVZB ignored the temperature while still reading off ([#547](https://github.com/RiDDiX/home-assistant-matter-hub/issues/547)).
- **Raise and lower from Off**: a raise or lower command also resumes an Off thermostat and starts from a value inside its limits, water heaters included.
- **Wizard labels and mDNS retry**: the bridge wizard label filter now matches labels set on the device as well as on the entity, and the mDNS address check retries at most 3 times when every fabric fails ([#545](https://github.com/RiDDiX/home-assistant-matter-hub/issues/545)).
- **Vacuum jobs**: Dock from a controller ends a queued multi-room job instead of starting the next room, a vacuum that is unavailable for a moment during a clean no longer counts as finished, a room selection that spans two maps is rejected, and Ecovacs rooms with several ids per room are no longer treated as Dreame.
- **Lock PINs**: PINs no longer show in the diagnostics view, the `hamh_action` event or the debug log.
- **Home Assistant connection and bridges**: a dead connection is detected by a ping every 30 s and reconnected, and a refused reconnect is logged as an error. One broken stored bridge no longer stops the other bridges from starting, and a stored country code that is not two letters is dropped with a warning.
- **Plugins**: re-uploading a plugin keeps its saved config, reset starts the plugin again, an upgraded plugin needs an app restart and the message says so, and deleting a bridge removes its plugin files.
- **Sensors**: power, voltage and current show no value while the sensor is unavailable instead of the last one, EVSE states like ready to charge no longer show as charging, and moisture and cold sensors keep their battery level.
- **Climate, fans and covers**: setpoint changes in Dry and Fan only mode reach Home Assistant, the fan slider debounce no longer turns a fan back on after off, a water heater Boost survives a short unavailable, a lawn mower that is unavailable shows Stopped instead of an error, and tilt-only covers report their position.
- **Web UI and access**: the bridge wizard no longer keeps flags of a deselected controller profile, the mapping dialog blocks Save on invalid input, and IP whitelist denials answer 403 instead of 401.
- **Add-on access token**: the add-on can log in to Home Assistant with a long-lived access token of your own user through the new `access_token` and `home_assistant_url` options, so bridge actions show up as that user instead of Supervisor. Leave `access_token` empty to keep the Supervisor connection. See the FAQ for which user to pick.
- **Cross-site requests behind a reverse proxy**: requests that arrive through a proxy on the same host no longer skip the `Origin` check. A proxy that rewrites the `Host` header needs its public name in `--http-allowed-hosts`, as described under "Read this before updating to v2.0.60". Without it the page loads, but changes and live updates answer 403 and name the host to add. The Home Assistant add-on panel needs no setting.
- **Backup restore**: an archive with an invalid size field is refused, it could get past the 200 MB limit. An archive that is too large is refused before anything is written.
- **Error responses**: API errors answer as short JSON without stack traces or file paths.
- **Icons and device images**: a wrong file type answers 400 instead of 500, invalid ids are refused, and the browser can no longer read a served image as another content type.
- **Plugins**: package names that npm would read as a local file or folder are refused, and uninstalling with a version in the name removes the plugin from the list.
- **Pairing window reopens**: Matter closes the pairing window of a bridge that is still unpaired after 48 hours without telling anyone. The bridge now reopens it within 10 minutes and logs `Commissioning window expired before pairing, reopened it`.
- **Configuration version follows the device list**: when devices are added to or removed from a bridge, its configuration version goes up once, about 90 seconds after the list settles. Before, only plugin devices did this. The device list itself was always reported right away. A restart with the same devices changes nothing.
- **mDNS and container networks**: without a set mDNS interface, network links of other containers (`docker`, `veth`, `cni`) coming and going no longer make the bridges announce themselves again. `hassio` is still watched.
- **Network check**: the IPv6 check only looks at the interfaces the bridge advertises, and a new warning shows when more than one bridge is waiting to be paired, because Alexa finds only one unpaired bridge at a time. This applies up to Stable v2.1.0 (matter.js 0.18.0) and is fixed in v2.1.1 (matter.js 0.18.2).
- **mDNS warnings**: with `mdns-strip-global-ipv6` on, the startup warnings about Docker-internal and Thread interfaces now show too.
- **Live subscriptions stay open**: older sessions of a controller that still carry subscriptions are no longer closed when it opens a new session. The sweep of superseded sessions listed under v2.0.49 is removed: since matter.js 0.18.0 the bridge sends reports on the controller's newest session, so an older session can look quiet while its subscription is live, and closing it stopped those updates. Sessions without subscriptions are still closed once they go quiet.
- **Fast Session Recovery**: a session that just subscribed always gets the full 30 seconds before it can be closed as stale.
- **Wedge Watchdog**: requests count across all sessions of a controller, so a controller that talks on its newest session no longer looks silent on an older one.
- **Scenes, scripts and automations**: the switch back to off after a press restarts with every press, so a second press within a second no longer resets early, and the reset is no longer dropped while the device is busy.
- **Device type changes**: a device rebuilt with another device type under the same id now also raises the bridge's configuration version. The first start after the update only records the list.
- **Bridge shutdown**: a "mutex is closed" error while a bridge stops is ignored like the other shutdown errors and can no longer end the app.
- **Stored device identities**: a damaged entry is skipped with one warning instead of stopping every bridge from starting.
- **Incomplete refresh retried**: a device refresh that ended incomplete, for example because Home Assistant was not ready yet, memory was low or a device failed to mount, is retried on the next registry checks, up to three times, instead of waiting for the next change in Home Assistant ([#545](https://github.com/RiDDiX/home-assistant-matter-hub/issues/545)).
- **Slow bridges**: one bridge whose refresh takes longer than 2 minutes, or whose start takes longer than 5 minutes, no longer holds up the other bridges. It is logged and caught up afterwards.
- **Controllers in the log**: after "Device list changed" the log shows one line per paired controller with its sessions and subscriptions, for example `Controller fabric 2 (google 0x6006): 1 session, 2 subscriptions`. A controller without a subscription only sees the new device list when it subscribes again. Useful when a new device does not show up in a controller ([#545](https://github.com/RiDDiX/home-assistant-matter-hub/issues/545)).
- **Configuration version**: a failed update of the bridge's configuration version after a device list change is retried.
- **mDNS after an address change**: the re-announce is retried when it failed for one of several controllers, before only when it failed for all of them.
- **Non-admin Home Assistant token**: the bridge now asks Home Assistant once per connection whether the token's user is an admin. For a non-admin it logs one INFO line and no longer sends the `hamh_action` event or looks up vacuum segments, so the warning `Failed to fire event 'hamh_action': Unauthorized` and the matching error in Home Assistant are gone. Admin tokens and the add-on default behave as before ([#548](https://github.com/RiDDiX/home-assistant-matter-hub/issues/548)).
- **Add-on access token and URL**: the add-on trims `home_assistant_url` and passes the access token to the app through the environment instead of the command line, so it no longer shows in the process list. The app also trims the Home Assistant URL and removes repeated trailing slashes ([#548](https://github.com/RiDDiX/home-assistant-matter-hub/issues/548)).
- **Web UI password**: when the password is set, changed or removed, open `/api/ws` connections are closed and have to log in again ([#550](https://github.com/RiDDiX/home-assistant-matter-hub/issues/550)).
- **Device refresh retries**: an entity that failed to be created is retried by the next registry refresh, up to three times, instead of waiting for the next change in Home Assistant. A failure that keeps repeating is logged once and no longer costs retries on every change. A slow bridge whose late refresh ends incomplete is retried too, and a failed configuration version update is retried after 10 seconds and logged when it gives up ([#545](https://github.com/RiDDiX/home-assistant-matter-hub/issues/545)).
- **Sensor units**: power, voltage and energy sensors now convert every unit Home Assistant allows for them: GW, TW, BTU/h, µV, MV, J, kJ, MJ, GJ, mWh, GWh, TWh, cal, kcal, Mcal and Gcal. A unit missing from the table used to be read as W, V or kWh, so a GWh sensor showed a value a million times too small.
- **Empty sensor state**: a sensor with an empty state no longer reports 0 W, 0 kWh or 0 % battery. It counts as no reading.
- **Off thermostat without target**: a thermostat that is Off and reports no target temperature no longer drifts. Its setpoint used to rise by 0.01 degrees with every state update.
- **Registry refresh endpoint**: `POST /api/home-assistant/refresh` used to take a registry change without the bridges ever being refreshed for it. Bridges now follow on the next registry refresh interval.
- **Incomplete refresh retry**: a device refresh that ends incomplete, for example after a failed add, is now retried whatever started it: a bridge start or restart, a bridge edit or the manual refresh, not only the registry poll.
- **Entities without state**: an entity that matches a bridge filter but has no state in Home Assistant yet is no longer skipped silently. It shows in the failed entities list as "No state in Home Assistant yet", with one log line, and is added once it has a state.
- **Controller fabric log**: the "Controller fabric" line after "Device list changed" now also says when the controller was last heard and whether its subscription contains the device list at all ([#545](https://github.com/RiDDiX/home-assistant-matter-hub/issues/545)).
- **Diagnostic export**: the export now includes the matter.js interaction messenger lines. They were filtered out because of a wrong facility name.
- **Stable device identity**: with the opt-in `stableIdentity` flag, an entity renamed in Home Assistant and a different entity that then took its old name could end up on the same endpoint id, and one of the two devices stayed missing after every refresh. The renamed entity now keeps its endpoint id and number and the new one gets its own, also for entities without a unique id and also when both changes arrive in the same refresh on a running bridge. Stored records that already share an id are repaired on the next refresh, with one warning in the log.
- **Stored device identities after a downgrade**: an identity file written by a newer version is no longer overwritten after a downgrade, and entries the running version cannot read are kept as they are.
- **Incomplete refresh retry**: a bridge start, a bridge edit or a manual refresh that ends incomplete is retried again, also when earlier retries had already run out. Before, such a start waited for the next change in Home Assistant.
- **Bridge start waits for Home Assistant**: a bridge no longer goes online with an empty device list when Home Assistant is still starting or its first registry snapshot was not usable. It waits up to 30 s (the registry start waits up to 60 s for a usable snapshot), then starts with what it has. Controllers no longer see every device vanish and come back after such a restart ([#543](https://github.com/RiDDiX/home-assistant-matter-hub/issues/543)). The Alexa "Recently Added" reports in #543 come from the Echo dropping its subscription and are not changed by this.
- **Plugin devices at start**: camera, VeSync and external plugin devices are mounted before the bridge goes online, so they are in the first device list after a restart.
- **Battery at start**: a battery sensor that is unavailable or unknown at start is still merged into its device, so the device is not rebuilt once the value arrives.
- **Vacuum room switches**: a room switch keeps its endpoint number when the room is briefly missing from the vacuum's room list, with the same 5 minute grace as entities.
- **Stable device identity**: with two stored records on one endpoint id the mounted device keeps it. A renamed entity keeps its mapping when the mapping write fails once or when two entities swap entity ids, and a failed identity file write is retried.
- **Session handling**: the wedge watchdog rotates a controller at most once per 60 minutes per peer (the limit did not apply to the replacement session before), and a stopped bridge leaves no timers behind.
- **Bridge icon lookup**: a failed lookup of a custom bridge icon (network error) no longer raises an unhandled error on the dashboard, the device cards and the startup page. The bridge is shown without a custom icon instead.
- **Brightness that turns a light on**: a controller that turns a light on by sending a brightness (level with on/off, move or step) now sees it as on right away, and a colour sent straight after is applied instead of waiting for the next turn-on. A failed Home Assistant call returns it to the real state.
- **Thermostat setpoint over Off cycles**: a thermostat without a target temperature no longer gains 0.01 degrees with every switch to Off and back.
- **Blank sensor states**: a blank state is reported as unknown and not as 0. This now covers every numeric sensor, the air quality sensors and battery levels, also on binary sensors.
- **Serial numbers within 32 bytes**: a long serial number suffix, for example one in Chinese characters, could push the serial number past the 32 bytes Matter allows. It is now cut by bytes, also in server mode.
- **Sensors without a device class**: a sensor without a `device_class`, or with one HAMH has no device type for, is reported once as an entity warning instead of being skipped silently. With a device type override it is exposed as before.
- **Controller fabric log**: "last heard" and the silence warning look only at the session that holds the subscription, subscription ids match the ones in the Subscribe log line, and a device list change logs the new configuration version at INFO.
- **Bridge create and import**: a bridge whose settings could not be saved (a full disk, for example) no longer stays in the list unsaved.
- **Refresh ordering**: an older Home Assistant registry reload that finishes late no longer overwrites a newer one, and an entity taken out after an error waits for a running refresh to finish.

**Previously in v2.0.59:**
- 📡 **Clearer mDNS global IPv6 warning**: the startup log now says you can ignore it when devices work, and names `mdns_strip_global_ipv6` for the add-on and `--mdns-strip-global-ipv6` for a container ([#392](https://github.com/RiDDiX/home-assistant-matter-hub/discussions/392))
- ⚙️ **Failed label queries keep the last labels**: a failed Home Assistant label query no longer empties the label list, and before that a bridge filtering by label name could unmount its devices until the next refresh ([#500](https://github.com/RiDDiX/home-assistant-matter-hub/issues/500))
- 📡 **False mDNS re-announcement log is gone**: the log line "Triggered mDNS re-announcement after session cleanup" is gone, nothing was sent at that point ([#500](https://github.com/RiDDiX/home-assistant-matter-hub/issues/500), [#485](https://github.com/RiDDiX/home-assistant-matter-hub/issues/485))
- ⚙️ **Device list changes are one log line**: the log now has one line 'Device list changed: N removed, M added, K mounted' whenever a bridge changes its set of devices, with the added ones named and the bridge id in the logger name, so a log or diagnostic export shows whether the bridge itself changed what a controller sees ([#505](https://github.com/RiDDiX/home-assistant-matter-hub/issues/505))
- ⚙️ **Session cleanup no longer quotes a false 60s gap**: the session cleanup lines no longer say 'no subscriptions for 60s', because that number was the check interval and not the time without subscriptions ([#505](https://github.com/RiDDiX/home-assistant-matter-hub/issues/505))
- 🗺️ **Vacuum custom areas can carry a map and a floor**: custom service areas of a vacuum can carry a map name and a floor number, areas sharing a map name show up as one Matter map, and the same room name can sit on two maps ([#506](https://github.com/RiDDiX/home-assistant-matter-hub/issues/506))
- 📷 **Camera live view can work with SmartThings**: four bugs stopped it every time, SmartThings' stream setup was rejected, every offer failed, the bridge offered VP8 instead of H.264 and answered too late. Tested end to end with a simulated SmartThings controller, a test on real hardware is still missing ([#373](https://github.com/RiDDiX/home-assistant-matter-hub/issues/373))
- 📷 **Camera errors from Home Assistant are readable**: when HA refuses a live view request the log shows its error instead of `[object Object]`, and camera ids HA can't accept (like `camera.rtsp-lq`) are skipped at startup with a warning ([#373](https://github.com/RiDDiX/home-assistant-matter-hub/issues/373))
- 📷 **High resolution camera streams get through**: a 1440p keyframe overflowed the bridge's UDP receive buffer, so the controller never got a whole picture. The bridge now asks for 4 MB, which HAOS allows ([#373](https://github.com/RiDDiX/home-assistant-matter-hub/issues/373))
- 🔒 **Locks without a keypad can skip PIN codes**: the new **Lock has no keypad** switch in a lock's entity mapping exposes it without PIN codes, so controllers offer no access code setup. Other locks keep their PIN support ([#418](https://github.com/RiDDiX/home-assistant-matter-hub/issues/418))
- 🎨 **A color sent right after On is applied**: Alexa sends the color a moment after On, while Home Assistant still reports the light off. The color was held back and applied on the next turn-on instead. It now goes out with this one, and a color right after Off no longer switches the light back on ([#510](https://github.com/RiDDiX/home-assistant-matter-hub/issues/510))
- 🌀 **Fans and air purifiers keep their speed range while unavailable**: Home Assistant drops the speed step while a fan is unavailable, so the bridge changed the fixed SpeedMax from 100 to 3 and back on every outage. It now keeps the last value ([#505](https://github.com/RiDDiX/home-assistant-matter-hub/issues/505))
- 🧹 **Apple Home can clean all rooms of a CLEAN_AREA vacuum**: Apple sends "all rooms" as an empty selection and then starts with one room's run mode, so only that room got cleaned. The "Don't expose rooms as per-room cleaning modes" option in the entity mapping now also covers CLEAN_AREA rooms and rooms from the vacuum attributes, not only custom areas. Turn it on when only Apple Home starts the vacuum; Alexa and Google Home still need the room modes ([#511](https://github.com/RiDDiX/home-assistant-matter-hub/issues/511))
- 🧹 **Vacuums with one cleaning mode get a second "Auto" mode**: Matter needs at least two cleaning modes, and matter.js 0.18 refuses a vacuum with only one. Picking "Auto" is refused and nothing is sent to Home Assistant. Apple Home shows it as "Automatic"
- 🔌 **EV chargers list "Time of Use" next to Manual**: same rule for the EVSE mode list. Picking it is refused, Manual stays selected
- 🪟 **Shutters with tilt become exterior venetian blinds**: Matter 1.6.1 allows the Shutter type only with lift or tilt, not both. A tilting `shutter` cover now reports TiltBlindLift with ExteriorVenetianBlind, so already paired ones may show a different blind type. Covers also set a valid product type before their first state arrives
- 🔒 **Unlock with timeout reaches Home Assistant**: the command used to flip the lock state in the controller without calling Home Assistant. It now unlocks through Home Assistant like a normal unlock and locks again when the timeout runs out
- 🔘 **Long press events end released**: a `long_press` without a following release sent the press twice and left the button held. It now sends press, long press and release once
- 📺 **TVs without play or pause mount**: they failed to start because the playback cluster was left out
- 💡 **Color lights list RemainingTime** and the **pump mapping mounts**, it never did before
- 🧵 **matter.js 0.18.0 with Matter 1.6.1**: controllers now see spec version 1.6.1, a Groupcast cluster on the bridge root and newer device type revisions. With an mDNS network interface set, IPv4 announcements now go out on that interface too, not on the default route. Keep-alive reports ask the controller for an answer, like other Matter devices do, and bridges with cameras (Matter over TCP) keep every message within the size the controller announced. If something pairs or behaves differently than on v2.0.58, please open an issue with the diagnostic export
- 🔇 **matter.js device type checks stay off at runtime**: 0.18 can check every endpoint against its device type and log a warning for each deviation at every start. HAMH turns that off, the endpoint shapes are covered by its tests
- 🧵 **No local matter.js patch any more**: HAMH now runs matter.js 0.18 unchanged. The "Omit events in priming" bridge option is gone, it was never confirmed to help Google. The last failed subscription update and "Giving up on subscription" are logged at INFO again
- 🔁 **Session rotation is opt-in in server mode too**: server mode bridges no longer close controller sessions every 4 h. Set Session Rotation Max Age if you want it back. When HAMH closes a session itself, it closes its subscriptions first
- 🔌 **EV chargers answer charging target commands**: SetTargets, GetTargets and ClearTargets are accepted and stored, nothing is sent to Home Assistant
- 🧹 **Removed option cleaned from saved bridges**: a bridge saved with the old "Omit events in priming" option still listed it on the Diagnostics page and in the export. It is now dropped from storage on start
- 🪟 **Option to send cover open/close as a position**: some cover integrations, like Cover Time Based, stop when they get open or close while the cover is moving, and only reverse on a position. Turn on **Send open/close as position** in the entity mapping and open and close go out as `set_cover_position` 100 and 0. Off by default, covers without a position keep open/close ([#512](https://github.com/RiDDiX/home-assistant-matter-hub/issues/512))
- 🔌 **SmartThings shows power and energy on metered plugs**: a switch, plug or light with a mapped power or energy entity now links its meter to the device the way SmartThings expects, so it shows watts and kWh instead of a plain on/off switch. After updating, remove the device in SmartThings and add it again, SmartThings only picks this when a device is added ([#513](https://github.com/RiDDiX/home-assistant-matter-hub/issues/513))
- 🔌 **Plugs and switches advertise the Matter Lighting feature again**: Matter requires it on every plug type and on a cover shown as a light. Switches, input booleans, scripts, scenes, automations, buttons, remotes, sirens, on/off fans, select switches, vacuum room switches and alarm panels shown as a plug carry it now. Its timed and scene commands act like a plain on or off, so a controller can never turn something off later on its own. Paired controllers may need a re-discover to pick it up
- 🔋 **Smoke/CO alarms and solar power report a power source**: alarms without a battery and solar power endpoints carry the mains power source Matter requires. Solar also lists voltage, current and exported energy, unknown unless mapped. A mapped battery still wins
- ⚡ **EV chargers carry Device Energy Management**: report only, no forecast and no power adjustment, offline while the status entity is unavailable
- 🔢 **Same type parts are numbered**: composed devices and server mode nodes give same type siblings a numbered tag, as Matter requires
- 🎙️ **Cameras carry the Matter Audio feature**: live view keeps its sound, and the camera now answers audio stream requests the way the spec asks. SmartThings may show a microphone mute; muting stops the audio
- 📷 **Camera sessions that could not be answered are dropped**: before, a failed live view stayed listed on the camera for good
- 💡 **A timed on no longer turns lights off later on its own**: when a controller turns a light, or a switch or valve mapped as one, on for a while and then off by hand, the old timer used to fire later anyway. An off now ends it, as Matter requires
- 🔤 **Device names fit the Matter byte limits**: names, product, vendor and version strings are cut by bytes, not characters. A 32 character Chinese name used to go out as up to 96 bytes where Matter allows 32, the likely reason Aqara hubs hang on "registering device" ([#518](https://github.com/RiDDiX/home-assistant-matter-hub/issues/518))
- 📝 **Protocol log level in the add-on**: new `protocol_log_level` option for the matter.js packet logs, only needed when you are asked for a protocol log
- 🏷️ **Room labels fit the Matter byte limit**: the room name on each device is cut to 16 bytes instead of 16 characters, so Chinese, Japanese or Korean room names no longer run over ([#518](https://github.com/RiDDiX/home-assistant-matter-hub/issues/518))
- 🌀 **Reversed fans report Reverse**: HAMH read a fan attribute Home Assistant never sets, so every fan with a direction showed Forward. The controller now sees the direction HA shows ([#515](https://github.com/RiDDiX/home-assistant-matter-hub/issues/515))

**Previously in v2.0.58:**
- 🗂️ **Old backups get deleted again**: the automatic backup only runs while HAMH shuts down, and the add-on gets a few seconds to stop, so the backup could be cut off before it reached the cleanup. Every restart left one more half-written backup in the list. Old backups are now also cleaned up at startup, and a backup keeps a temporary name until it is complete, so a cut-off one never shows up ([#483](https://github.com/RiDDiX/home-assistant-matter-hub/issues/483))
- 🛡️ **Backup settings are checked**: the settings endpoint only takes a keep count from 1 to 100, and a failed write (a full disk, for example) fails that backup instead of crashing the app. The Turkish, Portuguese (Brazil) and Traditional Chinese texts no longer promise a scheduled backup
- 📖 **Docs**: the Alexa "never connects" entry drops the fresh bridge advice, a new bridge did not help in [#478](https://github.com/RiDDiX/home-assistant-matter-hub/issues/478), and says how to tell from the log whether the Echo reached the bridge
- 🔌 **Port 80 in the network check**: freeing it helped two users pair Alexa, so the Health Dashboard shows when it's in use ([#449](https://github.com/RiDDiX/home-assistant-matter-hub/issues/449), [#478](https://github.com/RiDDiX/home-assistant-matter-hub/issues/478))
- 💡 **Wattage for lights in Apple Home**: a light can be set to On/Off Plug-in Unit, Apple only shows wattage on outlets ([#484](https://github.com/RiDDiX/home-assistant-matter-hub/issues/484))
- 📖 **Docs**: Apple Home power readings since iOS 27, and the port 80 note for Alexa
- 🔌 **Each outlet of a power strip reports its own power** ([#488](https://github.com/RiDDiX/home-assistant-matter-hub/issues/488), thanks @barnabasbusa)
- 🔁 **A bridge that went quiet comes back on its own**: a subscription that died while starting left every device offline until a restart ([#487](https://github.com/RiDDiX/home-assistant-matter-hub/issues/487))
- 🧽 **Dishwashers understand Home Connect and SmartThings states** ([#486](https://github.com/RiDDiX/home-assistant-matter-hub/issues/486))
- 🧹 **Vacuum rooms reset when a clean finishes on its own**: the next clean started from Home Assistant could only match the old rooms ([#490](https://github.com/RiDDiX/home-assistant-matter-hub/issues/490))
- 💡 **No flash when Alexa dims a light that is off**: it now turns on straight at the new level instead of its old brightness first ([#491](https://github.com/RiDDiX/home-assistant-matter-hub/issues/491))
- 🧽 **Dishwashers on a power switch show their real state**: the Home Connect or SmartThings state sensor is picked up automatically ([#486](https://github.com/RiDDiX/home-assistant-matter-hub/issues/486))
- 🧺 **Washers and dryers on a power switch show their real state**: Laundry Washer and Laundry Dryer types pick up the state from Home Connect, SmartThings, Miele or LG
- ✅ **Vacuums and appliances report a finished clean or cycle**
- 🏠 **Every paired controller shows on the bridge card**: it only showed Google and Alexa, and 4448 now shows as Sengled
- 📖 **Controller support**: SmartThings added, Apple no longer warns about fans, air purifiers and air quality, and Google no longer warns about smoke alarms and dishwashers
- 🌀 **Fans and air purifiers follow Home Assistant again**: speed and mode changes from HA stopped reaching controllers in alpha.880 and 2.0.57, only on/off still followed ([#494](https://github.com/RiDDiX/home-assistant-matter-hub/pull/494), thanks @bigmike613)
- 🧹 **Apple Home drops the old rooms during a clean started elsewhere**: after a three room Apple job, a one room clean from Home Assistant still showed "cleaning 3 rooms" ([#492](https://github.com/RiDDiX/home-assistant-matter-hub/issues/492))
- 🧹 **Apple Home stays on Vacuuming after a start**: while the vacuum was still leaving the dock, Home flipped to "Ready, Resume Cleaning Later" for a few seconds ([#496](https://github.com/RiDDiX/home-assistant-matter-hub/issues/496))
- 🪟 **Dashboard cover chip shows how far it is open**: a closed cover showed "100% open", controllers were never affected ([#495](https://github.com/RiDDiX/home-assistant-matter-hub/issues/495))
- 🗺️ **Vacuum rooms stay in the run mode list**: Valetudo and auto-detected Roborock rooms fell out after the first Home Assistant update, CLEAN_AREA rooms right at startup, so controllers such as Alexa saw only Idle and Cleaning ([#497](https://github.com/RiDDiX/home-assistant-matter-hub/issues/497))
- 🔋 **Battery sensors stop showing up as their own device**: a battery that was unavailable during a refresh got its own device next to the temperature sensor and stayed, and a temperature sensor built in that moment never picked its battery up ([#498](https://github.com/RiDDiX/home-assistant-matter-hub/issues/498))
- 🧹 **Vacuum current room and room names in Apple Home**: the current room follows the robot through rooms outside the job, and a room renamed in Home Assistant reaches the room list without re-pairing ([#501](https://github.com/RiDDiX/home-assistant-matter-hub/issues/501))
- ↩️ **Failed Home Assistant calls no longer leave a stale state**: when a call fails after the command was accepted, the device goes back to its Home Assistant state within a second instead of staying "opening" or "on" ([#446](https://github.com/RiDDiX/home-assistant-matter-hub/issues/446))
- 🇳🇱 **Dutch translation**: new `nl` locale, thanks [@toineenzo](https://github.com/toineenzo) ([#503](https://github.com/RiDDiX/home-assistant-matter-hub/pull/503))
- 🇫🇷 **French translation completed**: about 316 strings that fell back to English are translated now, thanks [@iblur01](https://github.com/iblur01) ([#504](https://github.com/RiDDiX/home-assistant-matter-hub/pull/504))
- ☁️ **VeSync plugin**: Levoit, Cosori and Etekcity devices from your VeSync account mount when you switch them on, with no bridge restart. Cloud only, these devices have no local control. An air fryer cannot be started from a controller.
- ⚙️ **Saving a disabled built-in no longer wipes its settings**: a built-in plugin that has been disabled since the last restart keeps its stored settings when you save.

**Previously in v2.0.57:**
- 🧹 **Air purifiers stop rebuilding themselves**: a composed device never listed its battery entity, so the battery auto-map retry rebuilt the endpoint on every sensor update, burning CPU and raising unhandled rejections. A sensor without a device class now needs "batt" in its id to count as the battery, so a filter life or tank level percentage is no longer taken for one ([#461](https://github.com/RiDDiX/home-assistant-matter-hub/issues/461))
- 🪟 **Covers keep their position while a controller is talking to them**: endpoint state writes are serialized per device, and an update that arrives while the endpoint is busy waits for it instead of being dropped with a warning ([#464](https://github.com/RiDDiX/home-assistant-matter-hub/issues/464))
- 🔒 **Lock PIN handling reworked**: a PIN added or cleared through a controller takes effect immediately instead of on the next state change, empty and overlong PINs are rejected, Add, Modify and the creating fabric are enforced as the Matter rules require, a code the physical lock rejected is no longer reported as programmed, and hashing moved off the event loop so a PIN protected unlock stops freezing every bridge
- 🧠 **Heap limit is configurable**: the add-on takes a `heap_size_mb` option, the automatic sizing moved from a quarter to half of the available memory, and a `NODE_OPTIONS` you set yourself is honored instead of being silently overridden ([#459](https://github.com/RiDDiX/home-assistant-matter-hub/issues/459))
- 🧩 **Third-party plugins load again**: an installed plugin package is imported through its manifest entry point instead of its directory, plugin devices report their own name to controllers, and adding or removing one tells commissioned controllers that the bridge composition changed; contributed by Patrick Gu ([#458](https://github.com/RiDDiX/home-assistant-matter-hub/pull/458))
- 🚨 **Security plugin can mirror an existing alarm panel**: the new `sourceAlarmPanel` setting turns the four mode switches and the Alarm contact into a Matter view of an `alarm_control_panel.*` entity (Alarmo etc.), with arm and disarm flowing back to Home Assistant; contributed by Patrick Gu ([#457](https://github.com/RiDDiX/home-assistant-matter-hub/pull/457)). Panels that require an alarm code reject the bridge's arm/disarm calls, the switches then fall back to the panel's real state
- 🏷️ **A device renamed in Home Assistant reaches the controller**: the registry snapshot is pushed to the endpoints on every registry refresh, a rename counts as a registry change now so that refresh runs at all, and server mode pushes the renamed identity to its root node. Apple Home takes the accessory name when the device is added and keeps its own copy, so a rename shows up there only for accessories you add after it ([#467](https://github.com/RiDDiX/home-assistant-matter-hub/issues/467))
- 🔍 **Editing the entity filter takes effect right away**: a removed entity rode the five minute outage protection meant for Home Assistant restarts. It is removed on the spot now, its endpoint number stays reserved so re-adding restores the device with its groups, and a filtered-out vacuum takes its room switches along and brings them back on their old numbers ([#468](https://github.com/RiDDiX/home-assistant-matter-hub/issues/468))
- 🍳 **An oven exposed as a climate entity mounts in a Fahrenheit install**: registration multiplied the raw Fahrenheit number by 100 before the unit conversion had a chance to run, so a template climate with `max_temp: 500` failed with "Value 50000 is above the int16 maximum". Registration values are clamped into the Matter range now and the thermostat converts them on its first update ([#470](https://github.com/RiDDiX/home-assistant-matter-hub/issues/470))
- 💡 **Siri "set to 100%" works next to Alexa**: `alexaPreserveBrightnessOnTurnOn` now only suppresses the brightness reset for commands arriving over the Alexa fabric, before it swallowed the same command from Apple Home ([#460](https://github.com/RiDDiX/home-assistant-matter-hub/issues/460))
- 🪟 **Covers keep the same Matter fingerprint for life**: a cover that had been moved used to come back from a restart advertising an extra attribute it never had when the controller paired it ([#456](https://github.com/RiDDiX/home-assistant-matter-hub/issues/456))
- 🧩 **New `composedPrimaryOnParent` bridge option, off by default**: puts the primary entity of a self-grouped composed device on the parent endpoint, so Apple Home reads the accessory as a light instead of taking an icon from one of the grouped entities. Needs `autoComposedDevices` on as well. It changes the endpoint layout, so the device has to be removed and added again in the controller, and Apple Home has been seen to stop listing the grouped entities afterwards, so try it on one bridge first ([#469](https://github.com/RiDDiX/home-assistant-matter-hub/issues/469))
- 📡 **New `omitEventsInPriming` bridge option, off by default**: for Google fabrics that acknowledge every chunk of the initial subscription report but never answer the final one, leaving the device permanently offline. With it on, the initial report carries attributes only, live events afterwards are unaffected ([#424](https://github.com/RiDDiX/home-assistant-matter-hub/issues/424))
- ❄️ **Per-entity `climateForceTurnOn`**: sends `climate.turn_on` on every Matter On command, for IR controlled ACs where Home Assistant can report on while the device is off ([#462](https://github.com/RiDDiX/home-assistant-matter-hub/issues/462))
- 🔐 **A controller that refuses the bridge certificates says so in the log**: pairing that stops right after the attestation step left only a bare "Failed" on the controller and nothing in the HAMH log. Controllers that only pair with CSA certified products, like the Ambiscape feature on Philips Ambilight TVs, cannot be used at all ([#465](https://github.com/RiDDiX/home-assistant-matter-hub/issues/465))
- 🌡️ **The HAMH device cards follow Home Assistant's temperature unit**: a Fahrenheit install saw Celsius chips on every thermostat and temperature sensor, because the card printed the raw Matter value (Matter always carries 0.01 °C) with a hardcoded unit. The chips now read the unit out of the endpoint itself: thermostats and water heaters from their UI configuration cluster, sensors and weather from the entity's own `unit_of_measurement`. What the controllers show never changed, Apple Home and Alexa convert on their side ([#472](https://github.com/RiDDiX/home-assistant-matter-hub/issues/472))
- 🔔 **A controller that stops answering is logged as a warning**: the three "Error sending subscription update message" lines that precede a dropped subscription were logged at INFO, so a dying controller link was invisible to anyone filtering for warnings. The first two retries stay at INFO, the third one and the "Giving up on subscription" line are warnings now ([#471](https://github.com/RiDDiX/home-assistant-matter-hub/issues/471))
- 🌡️ **A temperature sensor outside the usual range keeps updating**: the sensor endpoint declared a -40 to 125 °C measurement window while writing anything int16 could hold, so an oven probe, a grill thermometer or a deep freezer was rejected by matter.js and the endpoint kept its last in-range reading forever. The declared window now covers everything the bridge can send
- 🔌 **A docked vacuum stops claiming it is charging**: with no charging signal of its own the bridge assumed a docked robot below 100% was charging, so Apple Home showed "Charging" for a robot that had long finished. If the vacuum's device has a charging sensor in Home Assistant (a `battery_charging` binary sensor, or a `..._charging_state` sensor as Xiaomi exposes), it is mapped automatically now and drives both the battery charge state and the status line. Devices without one keep the old assumption, and a charging sensor picked up this way still stays available as its own device ([#450](https://github.com/RiDDiX/home-assistant-matter-hub/issues/450))
- 🔌 **EV charger mode works from SmartThings**: SmartThings addresses EnergyEvseMode modes by list position, so the single Manual mode numbered 1 never showed and every mode change was refused. It is mode 0 now; a node that stored the old number still mounts. UserMaximumChargeCurrent is optional and read by no known controller, ModeSelect is not part of the EVSE device type, neither was added ([#475](https://github.com/RiDDiX/home-assistant-matter-hub/issues/475))
- 🧩 **Auto Composed Devices says what it does**: the description claimed a master toggle merging power and energy; those never depended on it. It changes the shape of a temperature sensor with humidity/pressure sensors (one device with a sub-device per reading), forces battery, humidity and pressure auto-mapping on and unlocks Composed Sub-Entities. Stored key unchanged ([#474](https://github.com/RiDDiX/home-assistant-matter-hub/issues/474))
- 🔋 **Battery percentage goes out with the write**: the percentage is a quieter Matter attribute, and matter.js reported its change ten seconds after the write, on its own. The charge state went with the write, the percentage late or, on Apple Home, never. Both go together now ([#450](https://github.com/RiDDiX/home-assistant-matter-hub/issues/450))
- 🔋 **A short outage no longer blanks the battery**: a device marked unavailable for a moment (a missed Roborock poll, an HA restart) got a null percentage and a flipped charge state, then the old values back 15 s later. The bridge keeps what the controller has; only a battery never seen stays null ([#450](https://github.com/RiDDiX/home-assistant-matter-hub/issues/450))
- 🧪 **Loopback subscription test**: a matter.js commissioner pairs with the vacuum node over loopback, subscribes, and checks that battery percentage and charge state arrive with the write. Off by default, `HAMH_LOOPBACK=1` runs it. This settled the Apple Home battery question: the bridge sends the value, Apple's framework treats `BatPercentRemaining` as changes-omitted and keeps only the value from pairing or from a read ([#450](https://github.com/RiDDiX/home-assistant-matter-hub/issues/450))
- 🔎 **Diagnostic export shows the connection attempts**: the export now keeps the PASE and CASE session setup lines and the failsafe expiry, lists every open session with its subscriptions, the host's network interfaces and mDNS settings (addresses replaced by their kind when anonymized), and the log levels it was taken at. A controller that never connects, or connects and never subscribes, is readable from the file instead of a debug log ([#477](https://github.com/RiDDiX/home-assistant-matter-hub/issues/477), [#478](https://github.com/RiDDiX/home-assistant-matter-hub/issues/478))
- 🧹 **Factory reset goes through the stop path**: the reset restarted the bridge without stopping it first, so the built-in plugins stayed registered and every reset logged "Plugin camera is already registered" ([#477](https://github.com/RiDDiX/home-assistant-matter-hub/issues/477), [#478](https://github.com/RiDDiX/home-assistant-matter-hub/issues/478))
- 💡 **Cool white lights load again after a restart**: a light that ran above 6800 K kept its color temperature in storage, and on the next start the bridge's default range no longer covered it, so matter.js refused the endpoint and the light was missing until the value changed. The range now widens around the stored value first ([#477](https://github.com/RiDDiX/home-assistant-matter-hub/issues/477)).
- 🔐 **The devices API keeps the camera's Home Assistant token to itself**: the WebRTC bridge lives in the camera endpoint's state, and the devices JSON behind the endpoint inspector printed its `haUrl` and `haToken`. The credentials are a private field now, and any key named token, secret or password is redacted in that output ([#155](https://github.com/RiDDiX/home-assistant-matter-hub/issues/155), [#373](https://github.com/RiDDiX/home-assistant-matter-hub/issues/373))
- 🏷️ **Prefer Entity Registry Name applies in server mode**: only bridged devices read the flag, a standalone device kept the friendly name ([#276](https://github.com/RiDDiX/home-assistant-matter-hub/issues/276))
- 🚫 **Water Leak Detector is marked unsupported on Alexa**: the mapping dialog warns before you pick the type that took a whole Alexa bridge offline ([#365](https://github.com/RiDDiX/home-assistant-matter-hub/issues/365))
- 🧹 **A rebuilt composed device drops its pending update**: after a mapping change the old endpoint was closed with a 50 ms update still queued, which then failed on the closed endpoint ([#461](https://github.com/RiDDiX/home-assistant-matter-hub/issues/461))
- 🔇 **Deleting a bridge no longer logs a mutex warning**: the shutdown guard looked for a message matter.js never sends
- 📖 **Docs**: the vacuum "Updating" section describes the Wedge Watchdog and the 60 s report interval ([#287](https://github.com/RiDDiX/home-assistant-matter-hub/issues/287)), the Alexa section covers the 11-digit manual code, the Echo models that stop after the certification prompt and the Unique ID Suffix ([#478](https://github.com/RiDDiX/home-assistant-matter-hub/issues/478), [#449](https://github.com/RiDDiX/home-assistant-matter-hub/issues/449), [#385](https://github.com/RiDDiX/home-assistant-matter-hub/issues/385)), heap warnings name the add-on's `heap_size_mb` option ([#459](https://github.com/RiDDiX/home-assistant-matter-hub/issues/459))
- 🧭 **The interface warning names your LAN interface**: on a Docker host the Network Diagnostics card and the startup log listed every interface, Docker bridges included, and left the choice to you. A compose bridge on a 172.x address no longer counts as a candidate, the suggestion reads "eth0 (192.168.5.161)", and the text says the warning only matters when a controller shows devices offline ([#482](https://github.com/RiDDiX/home-assistant-matter-hub/issues/482))
- 📖 **Docs**: the Alexa "never connects" entry lists the checks that helped in [#478](https://github.com/RiDDiX/home-assistant-matter-hub/issues/478) (firewall on UDP 5540, manual code, fresh bridge) instead of a theory

**Previously in v2.0.56:**
- 🔋 **Vacuum battery after HA 2026.8**: integrations that moved the battery to a separate sensor are picked up as the sensor appears, a missing percentage reports an unknown charge state instead of "charging forever", and terminal states like "not charging" stop counting as charging ([#450](https://github.com/RiDDiX/home-assistant-matter-hub/issues/450))
- 💡 **RGB-only lights pass controller conformance again**: the Extended Color Light always advertises the full mandatory feature set, which brings WLED and similar lights back to Alexa ([#452](https://github.com/RiDDiX/home-assistant-matter-hub/issues/452))
- 🌫️ **PM2.5, PM10 and CO₂ sensor overrides**: map a single-pollutant sensor to an Air Quality Sensor endpoint carrying just that concentration cluster via the Entity Mapping UI (Aqara renders them, Alexa partially)
- 🇰🇷 **Korean translation** by [@hyeok-yoo](https://github.com/hyeok-yoo) ([#455](https://github.com/RiDDiX/home-assistant-matter-hub/pull/455))
- 🔀 Debounced commands no longer swallow an explicit on/off that arrives next to a level or color change ([#453](https://github.com/RiDDiX/home-assistant-matter-hub/pull/453))
- 🌡️ Thermostats write their absolute limits before the user limits, so a flat heat range can no longer trip the range check on bring-up ([#454](https://github.com/RiDDiX/home-assistant-matter-hub/issues/454))
- 🪟 Cover end product type follows the feature map: a tilting curtain or shade reports the matching tilting product, a lift-only blind stops claiming InteriorBlind (follow-up to [#304](https://github.com/RiDDiX/home-assistant-matter-hub/issues/304))
- 🔍 **Three Alexa pairing diagnostics, off by default**: `advertiseSpecVersion151`, `supportTermsAndConditions` and `enableMatterTcp`, for Echos that stop right after the attestation step ([#449](https://github.com/RiDDiX/home-assistant-matter-hub/issues/449))
- 🧹 Session supervision and entity mapping sync now live in shared code instead of two near-identical copies per bridge flavour; no behavior change

**Previously in v2.0.55:**
- 🔗 Devices keep their Matter numbers when Home Assistant restarts, so controllers stop re-adding everything and losing groups and routines ([#438](https://github.com/RiDDiX/home-assistant-matter-hub/issues/438))
- 🔌 One plugin device no longer stalls every state update on its bridge, and plugin devices stop vanishing a minute after a refresh ([#445](https://github.com/RiDDiX/home-assistant-matter-hub/issues/445))
- 🚫 A command that cannot reach Home Assistant now fails instead of reporting success, so a cover no longer shows a position it never reached ([#446](https://github.com/RiDDiX/home-assistant-matter-hub/issues/446))
- 💡 Identify presses the identify button of the device, on everything rather than vacuums alone ([#447](https://github.com/RiDDiX/home-assistant-matter-hub/issues/447))
- 🌡️ Climate power-on reaches the device even when the cached state lags ([#441](https://github.com/RiDDiX/home-assistant-matter-hub/issues/441))
- 🌀 Fan speed zero picks the slowest mode the entity really has, and fan sliders can be debounced so bridged air conditioners stop beeping ([#442](https://github.com/RiDDiX/home-assistant-matter-hub/issues/442), [#443](https://github.com/RiDDiX/home-assistant-matter-hub/issues/443))
- 🎚️ Number feature flags render as number inputs, so the cover and fan debounce settings are reachable in the UI at last
- 🤝 A controller that is still being interviewed is no longer disconnected halfway, which could abort commissioning
- 📷 Camera devices carry the bridged information every device under a bridge needs ([#155](https://github.com/RiDDiX/home-assistant-matter-hub/issues/155))

**Previously in v2.0.54 (hotfix release):**
- 🔌 Plugin disable now sticks across restarts, for the security and camera plugins alike
- 👻 An unconfigured security plugin exposes no devices anymore; updating removes the ghost plugs
- 🔁 Disabling a plugin removes its devices immediately, re-enabling keeps their identity

**Previously in v2.0.53:**

- 🛡️ **Security plugin (experimental)**: the bridge becomes a small alarm system with Home/Away/Night/Vacation switches you arm from any controller or by voice, entry/exit delays, trigger and alert lists; for setups without an alarm integration
- 🤖 **Vacuum room switches**: opt-in per-room switches that controller routines can flip, an opt-in ascending room order for batch cleaning, and auto-resolved rooms survive state updates ([#355](https://github.com/RiDDiX/home-assistant-matter-hub/issues/355), [#368](https://github.com/RiDDiX/home-assistant-matter-hub/issues/368))
- 🔌 **Plugin settings dialog**: configure plugins right on the Plugins page; config survives restarts, stored secret fields are redacted from the plugin listing, and the page explains server mode instead of failing ([#432](https://github.com/RiDDiX/home-assistant-matter-hub/issues/432))
- 🔔 **Doorbell and electrical utility meter overrides**: opt-in Matter 1.4 device types for `event` entities and consumption sensors; SmartThings renders them, defaults stay unchanged
- 🚿 **Water heater management**: opt-in Matter 1.4 Water Heater with Boost/CancelBoost on top of the heating thermostat, for energy-management controllers ([#437](https://github.com/RiDDiX/home-assistant-matter-hub/pull/437))
- 🌀 **Fan modes follow the entity**: controllers are only offered the speeds and modes the HA fan actually accepts, no more phantom Medium or Auto ([#436](https://github.com/RiDDiX/home-assistant-matter-hub/pull/436))
- 🌡️ **heat_cool thermostats no longer crash-loop the add-on**: the auto deadband is zeroed, single-mode setpoints ignore the parked range, and an endpoint that still fails is contained instead of exiting ([#435](https://github.com/RiDDiX/home-assistant-matter-hub/issues/435))
- 🔒 **Lock stops re-adding itself**: a stale flag written by v2.0.7-v2.0.16 failed lock init on every start, so the lock re-paired as a new device each boot; it is cleared on load ([#433](https://github.com/RiDDiX/home-assistant-matter-hub/discussions/433))
- 💡 **Google room-off no longer relights dimmable lights**: the level Google sends after "turn off" is stored for the next turn-on instead of being applied ([#434](https://github.com/RiDDiX/home-assistant-matter-hub/issues/434))
- 🪟 **Cover stuck-moving paths closed**: the remaining cases that kept a cover reported as moving are fixed, and resolved cover flags are logged ([#429](https://github.com/RiDDiX/home-assistant-matter-hub/issues/429))
- 🔌 **Plugin devices receive controller writes again**: a wiring gap dropped attribute writes on the way to plugin devices
- 🧵 **matter.js 0.17.9**
- 📊 **Fork comparison page**: the docs compare this fork with the archived t0bst4r upstream, feature by feature

**Previously in v2.0.52 (hotfix release):**

- 🔌 The plugins page no longer fails with a 500 when a server mode bridge exists ([#430](https://github.com/RiDDiX/home-assistant-matter-hub/issues/430))

**Previously in v2.0.51:**

- 🐕 **Opt-in wedge watchdog**: rotates a controller session that keeps acking but stops talking at the interaction layer, the automated "Play Sound" fix for stuck Apple devices ([#287](https://github.com/RiDDiX/home-assistant-matter-hub/issues/287), [#428](https://github.com/RiDDiX/home-assistant-matter-hub/issues/428))
- 🧹 **Clean up orphaned records**: bridge menu action with a dry-run preview that removes identity and mapping leftovers of entities deleted from HA (7 day tombstone guards against false positives)
- 🚗 **EV charger support**: new EVSE device-type override with charging switch and current limit mapping, EnableCharging/Disable from the controller; Aqara and Home Assistant render it, keep it off Alexa bridges
- 🩺 **Subscription scope on the health card**: see whether each controller holds a whole-node wildcard or watches specific endpoints
- 📷 **Camera live view signaling completed**: the WebRTC answer now reaches the controller over the requestor cluster, plus full media path logging, HA signaling timeouts, trickle ICE and ICE server support (still experimental until verified on real hardware)
- 🪟 **Cover stop detection in every position space**: the v2.0.50 cover fix now also works with the Alexa percentage flag and the per-cover swap toggle, and swapped covers report the right direction ([#429](https://github.com/RiDDiX/home-assistant-matter-hub/issues/429))
- 🤖 **Vacuum on/off crash fixed**: state updates no longer throw on vacuums with the on/off toggle ([#428](https://github.com/RiDDiX/home-assistant-matter-hub/issues/428))
- 🌍 **Brazilian Portuguese completed**: 602 of 615 strings ([#420](https://github.com/RiDDiX/home-assistant-matter-hub/issues/420))

**Previously in v2.0.50:**

- 🆔 **Stable device identity (opt-in)**: endpoints keep their identity when an entity is renamed or re-registered, keyed on the unique ID that the integration gave the entity; enable the `stableIdentity` feature flag per bridge ([#404](https://github.com/RiDDiX/home-assistant-matter-hub/issues/404), [#407](https://github.com/RiDDiX/home-assistant-matter-hub/issues/407))
- ⚡ **Energy suite stage 1**: consumption sensors expose an **Electrical Meter** that Google Home and SmartThings render, home batteries become a **Battery Storage** device with signed charge/discharge power and lifetime energy, and voltage/current/energy sensors group onto one endpoint via new mapping fields
- 🪟 **Covers report their own movement**: controllers get the moving-to-stopped edge even when the integration never reports opening/closing, clears the stuck "Opening" on Echo Show ([#429](https://github.com/RiDDiX/home-assistant-matter-hub/issues/429)), and discrete commands cancel a pending slider action ([#411](https://github.com/RiDDiX/home-assistant-matter-hub/issues/411))
- 🧙 **Commissioning preflight in the wizard**: port, mDNS and controller checks with fix-it buttons before the QR code, plus a label guard and an empty-filter block
- 🔋 **Per-entity "Disable battery mapping"** switch ([#427](https://github.com/RiDDiX/home-assistant-matter-hub/issues/427))
- 🧩 **Auto-grouped sensors read sub-entities past the bridge filter** ([#426](https://github.com/RiDDiX/home-assistant-matter-hub/issues/426))
- 📡 **mDNS records refresh when interface addresses change**, recovers Google Home after an IPv6 prefix change ([#415](https://github.com/RiDDiX/home-assistant-matter-hub/issues/415)), and **mDNS IPv4 can be disabled** ([#417](https://github.com/RiDDiX/home-assistant-matter-hub/issues/417))
- 🖥 **Server mode shares the dead-session timeout and session diagnostics** ([#428](https://github.com/RiDDiX/home-assistant-matter-hub/issues/428))
- 🔒 **Per-lock PIN length overrides** and an **opt-in passthrough that programs the physical lock usercode** ([#418](https://github.com/RiDDiX/home-assistant-matter-hub/issues/418))
- 🔘 **Opt-in to suppress the momentary on/off flip for scripts** ([#423](https://github.com/RiDDiX/home-assistant-matter-hub/issues/423))
- 🚨 **Smoke alarms report battery, fault and expressed state** ([#408](https://github.com/RiDDiX/home-assistant-matter-hub/issues/408))
- 💡 **Light level and color-temperature step control** ([#412](https://github.com/RiDDiX/home-assistant-matter-hub/issues/412))
- 📷 **Camera bridges enable Matter-over-TCP** for SmartThings live view, and camera endpoints set the mandatory AV stream attributes ([#419](https://github.com/RiDDiX/home-assistant-matter-hub/issues/419))
- 🔧 **Valve and cover overrides route On/Off to their services** ([#65](https://github.com/RiDDiX/home-assistant-matter-hub/issues/65))
- 🌍 **Brazilian Portuguese** added ([#420](https://github.com/RiDDiX/home-assistant-matter-hub/issues/420))
- 🧵 **matter.js 0.17.9**
- ⬆️ Dependency vulnerabilities resolved (websocket-driver, react-router 8, fast-uri, js-yaml and friends)

**Previously in v2.0.49:**

- 🌀 **Fan speed restore**: speed is remembered across transactions and restarts, localized wind presets map through, Auto is gated on a real auto preset, and an opt-in restores speed on power-on ([#387](https://github.com/RiDDiX/home-assistant-matter-hub/issues/387))
- 📡 **Session recovery hardening**: subscription jitter dropped, superseded sessions of a reconnecting peer swept, stale sessions closed only after a real quiet period, plus opt-in fast recovery ([#386](https://github.com/RiDDiX/home-assistant-matter-hub/issues/386), [#400](https://github.com/RiDDiX/home-assistant-matter-hub/issues/400), [#398](https://github.com/RiDDiX/home-assistant-matter-hub/issues/398), [#287](https://github.com/RiDDiX/home-assistant-matter-hub/issues/287))
- 🩺 **Per-fabric controller health card** on the bridge page
- 🔢 **Endpoint number kept on mapping change** so Alexa no longer re-adds the device ([#404](https://github.com/RiDDiX/home-assistant-matter-hub/issues/404)), plus a **unique-id suffix** to shed stale controller records ([#385](https://github.com/RiDDiX/home-assistant-matter-hub/issues/385))
- 🔘 **`select` as an On/Off Switch** ([#356](https://github.com/RiDDiX/home-assistant-matter-hub/issues/356)), plus an **experimental mounted On/Off** control type ([#380](https://github.com/RiDDiX/home-assistant-matter-hub/issues/380))
- 🪟 **Tilt for `set_tilt_position`-only covers** ([#405](https://github.com/RiDDiX/home-assistant-matter-hub/issues/405)), and **tilt-only cover-as-light** uses the tilt channel ([#350](https://github.com/RiDDiX/home-assistant-matter-hub/issues/350))
- 🚨 **Warns on a non-5540 Alexa bridge** ([#401](https://github.com/RiDDiX/home-assistant-matter-hub/issues/401)) and on an **OTBR Thread mDNS interface** ([#388](https://github.com/RiDDiX/home-assistant-matter-hub/issues/388))
- 📷 **Camera plugin config scoped per bridge** ([#373](https://github.com/RiDDiX/home-assistant-matter-hub/issues/373))
- 🔌 **Clashing bridge port reassigned on load** ([#378](https://github.com/RiDDiX/home-assistant-matter-hub/issues/378))
- 🧩 **Composed sub-entities compose even outside the bridge filter** ([#408](https://github.com/RiDDiX/home-assistant-matter-hub/issues/408)), and **composed sensors list all device types** ([#214](https://github.com/RiDDiX/home-assistant-matter-hub/issues/214))
- 🔒 **Unbolt maps to `lock.unlock`** not open ([#397](https://github.com/RiDDiX/home-assistant-matter-hub/issues/397)), **level-to-brightness uses one scale** ([#402](https://github.com/RiDDiX/home-assistant-matter-hub/issues/402)), **button drops the Lighting feature** ([#182](https://github.com/RiDDiX/home-assistant-matter-hub/issues/182)), and **stale cooling/auto state is cleared** ([#384](https://github.com/RiDDiX/home-assistant-matter-hub/issues/384))
- 🌍 **Russian translations** added ([#409](https://github.com/RiDDiX/home-assistant-matter-hub/issues/409)) and **zh-TW completed**

**Previously in v2.0.48:**

- 🌡️ Cooling-only thermostats no longer drop and re-pair after a switch to cool; a leftover Heat setpoint limit was crashing init ([#381](https://github.com/RiDDiX/home-assistant-matter-hub/issues/381))
- 📝 The Settings update box now shows the full release notes instead of cutting them off

**Previously in v2.0.47:**

- 💧 Leak and freeze `binary_sensor`s now default to a Matter 1.3 **Contact Sensor** so Alexa stays stable; the Matter 1.4 Water Leak, Water Freeze, and Rain detector types are selectable per entity through the device-type override ([#365](https://github.com/RiDDiX/home-assistant-matter-hub/issues/365))
- 💡 **Lights no longer auto-attach power/energy clusters**; map a light's power or energy sensor explicitly with `powerEntity`/`energyEntity` if you want the readout ([#374](https://github.com/RiDDiX/home-assistant-matter-hub/issues/374))
- 🔘 The **On/Off Switch** device-type override now exposes a real On/Off Light instead of a no-op plug ([#380](https://github.com/RiDDiX/home-assistant-matter-hub/issues/380))
- 🔍 New **`manufacturer` entity-filter matcher** ([#382](https://github.com/RiDDiX/home-assistant-matter-hub/issues/382))
- 🌀 Opt-in: turning the **companion fan** off now turns the AC off too ([#309](https://github.com/RiDDiX/home-assistant-matter-hub/issues/309))
- 🩺 **Reliability & health**: configurable auto-recovery with failure timestamps, controller-compatibility warnings on each bridge page, and per-entity device-health on the dashboard
- 🖥️ **Standalone (non-vacuum) devices in server mode**, plus `lawn_mower` entities exposed as a robotic mower
- 🪟 Cover exposed as a **dimmable light** for Alexa routines ([#372](https://github.com/RiDDiX/home-assistant-matter-hub/issues/372)), per-entity **update throttle** ([#351](https://github.com/RiDDiX/home-assistant-matter-hub/issues/351)), **charging-state sensor** mapping ([#377](https://github.com/RiDDiX/home-assistant-matter-hub/issues/377))
- 📷 Experimental built-in **WebRTC camera plugin** (SmartThings-only, media path not verified yet)
- 🧵 **matter.js 0.17.9**

**Previously in v2.0.46:**

- ❄️ Opt-in **companion fan** for climate ACs: a per-entity toggle exposes the AC's fan as its own Matter fan endpoint, the setting is persisted, and fan-speed presets are now ordered low→high ([#309](https://github.com/RiDDiX/home-assistant-matter-hub/issues/309))
- 🌦️ **Weather domain support**: `weather.*` entities are exposed as a composed Temperature + Humidity + Pressure sensor read from the entity's attributes (pressure converted to hPa, shown on Google Home)
- 🤖 **Vacuum service-area editing**: edit area data inline in Entity Mapping and dispatch room cleaning in batches, plus a batch-room-data fix ([#291](https://github.com/RiDDiX/home-assistant-matter-hub/issues/291))
- 🔒 **Door Lock credential hardening**: safer access-code handling and fabric-index casting on the lock cluster ([#313](https://github.com/RiDDiX/home-assistant-matter-hub/issues/313))
- ⚡ **Skip unchanged endpoints on HA updates**: only endpoints whose entity or a mapped sub-entity actually changed are refreshed, so CPU no longer scales with entity count × event rate ([#351](https://github.com/RiDDiX/home-assistant-matter-hub/issues/351))
- 🔌 **Registry stays resilient when HA drops**: an initial reload failure no longer puts the add-on in a restart loop on a flaky HA boot, and a mid-flight "Connection lost" retries once ([#352](https://github.com/RiDDiX/home-assistant-matter-hub/issues/352))
- 🔁 **RVC sessions refreshed safely** so vacuum reactors don't go stale ([#287](https://github.com/RiDDiX/home-assistant-matter-hub/issues/287))
- 🪟 **Tilt-only covers** use the tilt channel for lift commands ([#350](https://github.com/RiDDiX/home-assistant-matter-hub/issues/350))
- 🔋 **Battery auto-mapping narrowed** to avoid false matches, plus support for enum battery states ([#359](https://github.com/RiDDiX/home-assistant-matter-hub/issues/359))
- 🔘 **`automation` entities are momentary**: turning one on triggers it and snaps back to off ([#364](https://github.com/RiDDiX/home-assistant-matter-hub/issues/364))
- 🌀 **Climate swing-mode handling fix**
- 🚨 **Non-5540 Alexa bridge warning**: a bridge on any other port now warns, since Alexa only pairs on port 5540
- 🧵 **matter.js 0.17.0**: upgraded from 0.16.11; the local LG-TV NOC-serial patch is dropped because upstream now tolerates 21-octet operational cert serials ([#305](https://github.com/RiDDiX/home-assistant-matter-hub/issues/305))
- 🧰 Build/runtime fixes: `bun:sqlite` `constants` export stubbed so the esbuild bundle builds against matter.js 0.17.0, add-on heap flag preserved ([#358](https://github.com/RiDDiX/home-assistant-matter-hub/issues/358))
- ⬆️ Dependency vulnerabilities resolved
- 📝 Docs: `hvac_action` requirement for the Auto running-state display ([#309](https://github.com/RiDDiX/home-assistant-matter-hub/issues/309)), Google Home ModeSelect label gap ([#356](https://github.com/RiDDiX/home-assistant-matter-hub/issues/356)), Alexa cover-routine limitation ([#312](https://github.com/RiDDiX/home-assistant-matter-hub/issues/312)), and the new weather domain

**Previously in v2.0.45 (hotfix release):**

- ⌨️ Typed text now binds in the entity-id autocomplete, so a partial entity id isn't dropped when you pick a suggestion ([#348](https://github.com/RiDDiX/home-assistant-matter-hub/issues/348))

**Previously in v2.0.44:**

- 🪟 Cover reliability overhaul: Matter state/target/current reports split and correctly ordered, deferred target writes de-duplicated, legacy position attributes dropped from updates, cluster profile aligned with the certified Eve blind, current position held during external motion ([#328](https://github.com/RiDDiX/home-assistant-matter-hub/issues/328))
- 🎚️ Per-bridge and per-entity cover slider debounce, window widened to 300 ms for smoother slider control ([#331](https://github.com/RiDDiX/home-assistant-matter-hub/issues/331))
- 🤖 Vacuum service-area handling: `customServiceAreas` preserved in dynamic `RvcRunMode` supported modes, custom areas dispatched sequentially, `currentArea` cleared on dock return and no longer inherited stale across restarts, `observedCleaning` set on every cleaning event ([#335](https://github.com/RiDDiX/home-assistant-matter-hub/issues/335))
- 🔋 Docked vacuum stops reporting charging once the battery is full ([#334](https://github.com/RiDDiX/home-assistant-matter-hub/issues/334))
- ❄️ Per-entity `climateKeepModeOnIdle` for off+idle ACs; mode kept through a cool→off transition, freeze applied immediately on off and cleared on `action=off` ([#340](https://github.com/RiDDiX/home-assistant-matter-hub/issues/340))
- 🔁 Matter session rotation: opt-in per-bridge setting, aged sessions rotated, RVC clean-mode reactor goes offline correctly, `pushKeepalive` guarded on construction ([#287](https://github.com/RiDDiX/home-assistant-matter-hub/issues/287))
- 🧠 Heap-headroom and force-sync pressure guard to reduce memory pressure ([#347](https://github.com/RiDDiX/home-assistant-matter-hub/issues/347))
- 🏷️ Per-entity `customVendorId` with Home Assistant device-registry serial fallback ([#290](https://github.com/RiDDiX/home-assistant-matter-hub/issues/290))
- 🔢 `serialNumberSuffix` now loads when editing a bridge and is preserved when the serial is trimmed to 32 characters ([#330](https://github.com/RiDDiX/home-assistant-matter-hub/issues/330))
- 🔍 Regex filters for entity and device labels, plus an `any_field_regex` matcher for grouped AND/OR filter rules ([#337](https://github.com/RiDDiX/home-assistant-matter-hub/issues/337))
- ⌨️ Entity-id autocomplete in the filter-rule editor ([#338](https://github.com/RiDDiX/home-assistant-matter-hub/issues/338))
- ⚡ Energy sensor endpoints default `activePower` to 0 and gain `PowerTopology` + `cumulativeEnergyImported` defaults ([#343](https://github.com/RiDDiX/home-assistant-matter-hub/issues/343))
- ⏱️ Home Assistant WebSocket message timeout is now configurable, default raised to 60 s ([#341](https://github.com/RiDDiX/home-assistant-matter-hub/issues/341))
- 🪟 `device_class=window` covers no longer emit `EndProductType.Unknown` ([#312](https://github.com/RiDDiX/home-assistant-matter-hub/issues/312))
- 🖼️ Bridge-icon existence check now uses the `/exists` endpoint instead of a HEAD probe ([#336](https://github.com/RiDDiX/home-assistant-matter-hub/issues/336))
- 🧩 JSON editor de-duplicates `@codemirror/state` ([#345](https://github.com/RiDDiX/home-assistant-matter-hub/issues/345))
- 🌍 Polish translation update, credited to [@stankiewiczmichal](https://github.com/stankiewiczmichal) ([#329](https://github.com/RiDDiX/home-assistant-matter-hub/pull/329))
- ✅ Added regression test coverage for the session-max-age parser ([#287](https://github.com/RiDDiX/home-assistant-matter-hub/issues/287))
- ⬆️ Dependency hygiene: transitive deps flagged by Dependabot patched, `serialize-javascript` bumped to 7.0.5 in docs-site

**Previously in v2.0.43:**

- 🤖 Vacuum `currentArea` updates when cleaning is started outside HAMH ([#281](https://github.com/RiDDiX/home-assistant-matter-hub/issues/281))
- 📡 Sensor reactors mark themselves offline when HA disconnects, so updates reach controllers on reconnect ([#327](https://github.com/RiDDiX/home-assistant-matter-hub/issues/327))
- 🪟 Lift+tilt window coverings pick a valid Matter Type ([#323](https://github.com/RiDDiX/home-assistant-matter-hub/issues/323))
- 🪟 Cover `device_class=window` maps to Rollershade ([#312](https://github.com/RiDDiX/home-assistant-matter-hub/issues/312))
- 🧹 UWANT and Xiaomi sweep/mop labels recognised, mop usage routed via `mode.vacuum_mop` ([#322](https://github.com/RiDDiX/home-assistant-matter-hub/issues/322))
- 🤖 Vacuum identify falls back to a sibling identify button when `vacuum.locate` is unsupported ([#320](https://github.com/RiDDiX/home-assistant-matter-hub/issues/320))
- ❄️ HA-auto AC `systemMode` stays put when `hvac_action` is idle, ha-auto-only ACs no longer expose Matter Auto ([#309](https://github.com/RiDDiX/home-assistant-matter-hub/issues/309))
- 🌡️ Climate setpoints snap to the entity `target_temp_step` ([#321](https://github.com/RiDDiX/home-assistant-matter-hub/issues/321))
- 🛰️ matter.js controller traffic captured in `/api/logs`
- 🇯🇵 Japanese translation by [@kimera257](https://github.com/kimera257) ([#325](https://github.com/RiDDiX/home-assistant-matter-hub/pull/325))
- 📝 Docs note for the iPhone-only stuck-on-updating vacuum workaround ([#287](https://github.com/RiDDiX/home-assistant-matter-hub/issues/287))

**Previously in v2.0.42 (hotfix release):**

- 🇯🇵 Aqara bridge registration no longer stalls, root `softwareVersionString` now matches the numeric `softwareVersion` ([#316](https://github.com/RiDDiX/home-assistant-matter-hub/issues/316))
- ❄️ Climate `auto` mode is clamped to `heat`/`cool` on devices without an `AutoMode` base ([#319](https://github.com/RiDDiX/home-assistant-matter-hub/issues/319))
- 🌀 Per-entity `disableClimateFanControl` mapping flag, falls back to `ThermostatDevice` when controllers like Aqara don't recognise `RoomAirConditioner` (`0x0072`) ([#318](https://github.com/RiDDiX/home-assistant-matter-hub/issues/318))
- 🗺️ Vacuum service area `selectedAreas` is kept after dispatch instead of being cleared

**Previously in v2.0.41:**

| Feature | Description |
|---------|-------------|
| 🌡️ Google Home AC offline fix | `DeadFrontBehavior` on climate OnOff cluster so RoomAirConditioner stops showing offline on Google Home ([#302](https://github.com/RiDDiX/home-assistant-matter-hub/issues/302)) |
| 🪟 Cover device_class mapping | Map HA `garage`/`gate`/`window`/`awning`/etc. to the matching Matter WindowCovering type so voice commands hit the right device type ([#304](https://github.com/RiDDiX/home-assistant-matter-hub/issues/304)) |
| 📺 LG TV commissioning patch | Local patch on matter.js 0.16.11 to accept long NOC operational cert serials ([#305](https://github.com/RiDDiX/home-assistant-matter-hub/issues/305)) |
| 💡 Alexa brightness-reset behind flag | Old Alexa brightness-reset heuristic moved behind `alexaPreserveBrightnessOnTurnOn`, default off, Apple Home "set room to 100%" works again ([#306](https://github.com/RiDDiX/home-assistant-matter-hub/issues/306)) |
| 🌀 Google Home fan speed | Uses `fan.set_percentage` so already-on fans pick up speed changes from Google Home ([#308](https://github.com/RiDDiX/home-assistant-matter-hub/issues/308)) |
| ❄️ Climate auto mode | Expose Matter Auto mode when HA reports `auto` in `hvac_modes` ([#309](https://github.com/RiDDiX/home-assistant-matter-hub/issues/309)) |
| 🆔 Server-mode root identity | Root identity now applies as a single transaction, so controllers don't drop devices mid-swap ([#311](https://github.com/RiDDiX/home-assistant-matter-hub/issues/311)) |
| 🪟 Lift-only blinds | No more `TiltBlindTiltOnly` on covers without tilt, fixes Alexa routines for roller blinds ([#312](https://github.com/RiDDiX/home-assistant-matter-hub/issues/312)) |
| 🏷️ Per-entity `disableClimateOnOff` | Turn off the OnOff cluster on climate endpoints per entity for controllers that prefer mode-only control, a climate with fan modes keeps its power state, which follows Home Assistant |
| 🔢 `serialNumberSuffix` per bridge | Append a suffix to every entity serial, useful if controllers like Aqara cache stale device data |
| 📝 `protocolLogLevel` option | Quiet matter.js logs independently from the app log level |
| 🖥️ Bridge HW/SW version strings | HA device-registry `hw_version`/`sw_version` now show up in Matter BasicInformation on server-mode endpoints |
| 🎨 Extended color light: XY + enhancedColorMode | XY feature added as mandatory, `enhancedColorMode` mirrors `colorMode` |
| 🎭 Groups + Scenes | Scenes and Groups clusters added on light, plug, and fan endpoints |
| 💧 Boolean state configuration | Cluster added on leak, freeze, rain, and contact sensors |
| 🌍 Spanish translation | New `es` locale ([#314](https://github.com/RiDDiX/home-assistant-matter-hub/pull/314), thanks [@Yllelder](https://github.com/Yllelder)) |
| 🧵 Matter.js 0.16.11 (pinned) | Kept pinned, local NOC serial patch applied |
| ⬆️ Dep bumps | Vite 8, jsdom 29, MUI x-tree-view 9, i18next 26, react-i18next 17, TypeScript 6.0.3, biome pinned 2.4.3, pnpm overrides for transitive CVEs |

**Reliability & resilience:** parallel bridge stop in `stopAll`/`restartAll`, parallel HA registry fetches, serialized bridge start/stop lifecycle, serialized `updateStates` with plugin listener detach, HA reconnect retry on transient network errors, 30s timeout on `sendMessagePromise`, port-conflict reject on web-api start, graceful shutdown on `/api/backup/restart`, `AppEnvironment` disposal on SIGINT, stale optimistic state sweep, pending debouncer clear, healthcheck 401 fix under basic auth, deep-equal entity attribute comparison, overlap guard for auto-refresh, safer mireds conversion, aligned `colorMode` publishing, surfaced bridge import errors, corrected thermostat running state for unknown modes + drying, unified Node version across Dockerfiles, sourcemaps excluded from npm tarball, unused deps dropped (rxjs, strip-color, lodash), unused `config-validator` utility removed.

**Previously in v2.0.39 & v2.0.40 (hotfix releases):**
- Fixed crash loop on startup caused by Node 22 native WebSocket dropping connections ([#297](https://github.com/RiDDiX/home-assistant-matter-hub/issues/297), [#299](https://github.com/RiDDiX/home-assistant-matter-hub/issues/299)), affects both aarch64 (RPi) and amd64
- Fixed service initialization errors being silently swallowed, causing the process to hang instead of exiting
- Registry fetch now waits for WebSocket reconnect between retries and has increased retry tolerance
- Fixed `select`, `input_select`, `siren` domains showing as unsupported in filter preview ([#298](https://github.com/RiDDiX/home-assistant-matter-hub/issues/298))

**Previously in v2.0.38:**

| Feature | Description |
|---------|-------------|
| **🏷️ Per-Entity Identity Overrides** | `customProductName`, `customVendorName`, `customSerialNumber` per entity mapping ([#277](https://github.com/RiDDiX/home-assistant-matter-hub/issues/277), [#290](https://github.com/RiDDiX/home-assistant-matter-hub/issues/290)) |
| **🪟 Garage & Gate Open/Close** | Discrete Open/Close mode for garage and gate covers ([#55](https://github.com/RiDDiX/home-assistant-matter-hub/issues/55)) |
| **🚿 Dishwasher Device Type** | Dishwasher override for switch entities |
| **🚨 Siren Support** | Siren domain as OnOff Plug-in Unit |
| **🏷️ productNameFromNodeLabel Flag** | Report node label as Matter productName for Aqara controllers |
| **🤖 Vacuum Room Progress** | Dynamic room progress tracking via `currentRoomEntity` sensor |
| **⚡ Startup Force Sync** | Immediate force sync on startup to beat stale Alexa queues ([#282](https://github.com/RiDDiX/home-assistant-matter-hub/pull/282)) |
| **🌐 Network Diagnostic API** | mDNS/network diagnostic endpoint with dashboard card |
| **🔌 Energy on Composed Devices** | Energy/power measurement clusters on composed endpoints |
| **🩺 Multi-Admin Fabric Diagnostics** | Per-fabric session info in health API |
| **🩺 Docker HEALTHCHECK** | Native healthcheck in the standalone image |
| **🔒 Admin Password Hashing** | Admin password stored hashed, `timingSafeEqual` for lock PIN verification |
| **🧵 Matter.js 0.16.11** | Updated Matter stack |
| **🌍 Polish + Traditional Chinese** | New `pl` and `zh-tw` locales |

**Fix highlights:** vacuum keepalive for Apple Home "Updating…" ([#287](https://github.com/RiDDiX/home-assistant-matter-hub/issues/287)), multi-phase clean progress ([#281](https://github.com/RiDDiX/home-assistant-matter-hub/issues/281)), GenericSwitch single/multi split for Apple Home buttons ([#289](https://github.com/RiDDiX/home-assistant-matter-hub/issues/289)), HA restart attribute guards ([#286](https://github.com/RiDDiX/home-assistant-matter-hub/issues/286)), fan speed restore on turn-on ([#275](https://github.com/RiDDiX/home-assistant-matter-hub/issues/275)), moisture sensor auto-map to HumiditySensor ([#273](https://github.com/RiDDiX/home-assistant-matter-hub/issues/273)), TV speaker override ([#293](https://github.com/RiDDiX/home-assistant-matter-hub/issues/293)), rain + radon sensor auto-mapping, composed sub-endpoint cleanup.

**Previously in v2.0.36:**

| Feature | Description |
|---------|-------------|
| **🏗️ User-Defined Composed Devices** | Create custom composed devices via composedEntities mapping ([#220](https://github.com/RiDDiX/home-assistant-matter-hub/issues/220)) |
| **🔌 Plugin Domain Mappings** | Domain mapping support in plugin API with cloud-mock example |
| **🔋 Valve & Pump Battery** | Battery support for valve and pump endpoints |
| **🌐 German + Russian Translations** | Complete German translation and new Russian language |
| **📡 Session Recovery** | Graceful session close, dead session cleanup, mDNS re-announcement ([#266](https://github.com/RiDDiX/home-assistant-matter-hub/issues/266)) |
| **🔗 Quick Link to Failed Devices** | Dashboard quick link to failed devices ([#270](https://github.com/RiDDiX/home-assistant-matter-hub/issues/270)) |
| **🌡️ Thermostat Fix** | Skip climate.turn_on when already on ([#269](https://github.com/RiDDiX/home-assistant-matter-hub/issues/269)) |
| **🪟 Cover Fix** | Correct stale targetPosition during external movement ([#268](https://github.com/RiDDiX/home-assistant-matter-hub/issues/268)) |
| **🌬️ Air Purifier Fix** | Sub-endpoints for composed air purifier, manual temp/humidity mapping ([#265](https://github.com/RiDDiX/home-assistant-matter-hub/issues/265)) |
| **🔥 Cooling-Only Thermostat Fix** | Prevent HeatingOnly on cooling-only thermostat ([#264](https://github.com/RiDDiX/home-assistant-matter-hub/issues/264)) |
| **↔️ Per-Entity Cover Swap** | Individual coverSwapOpenClose per cover ([#263](https://github.com/RiDDiX/home-assistant-matter-hub/issues/263)) |

</details>

<details>
<summary><strong>🧪 Alpha Features (v2.3.0-alpha.x)</strong> - Click to expand</summary>

**v2.3.0-alpha.1069:**
- **Restore onto another Home Assistant** ([#610](https://github.com/RiDDiX/home-assistant-matter-hub/issues/610)): **Restore Matter identities** now also brings back the saved device identities, and only those of the restored bridges. Before, they came only with **Restore app-wide data**, and then for all bridges. The FAQ has the steps for a standby instance and for the way back, see [How do I restore onto another Home Assistant](https://riddix.github.io/home-assistant-matter-hub/faq#how-do-i-restore-onto-another-home-assistant-or-a-standby-instance).
- **Check before you restore** ([#610](https://github.com/RiDDiX/home-assistant-matter-hub/issues/610)): the restore dialog shows for each bridge how many of its saved devices have a matching entity in this Home Assistant, and lists the entity IDs of the others. Nothing changes until you choose **Restore**. See the preparation steps in the [FAQ](https://riddix.github.io/home-assistant-matter-hub/faq#how-do-i-restore-onto-another-home-assistant-or-a-standby-instance).
- **Stable Device Identity**: a device that you set up again in Home Assistant under the same entity ID stays the same in your controllers, also if it was renamed or got a custom name earlier. Before, it became a new device in that case. A device that you rename to the entity ID of one you just removed keeps its own place in your controllers, before it took the place of the removed one until the next restart. If a removed device comes back later, it gets its own serial number, and the custom name and device type stay with the device that has its entity ID now.
- **Lock PINs follow a renamed lock**: when you rename a lock in Home Assistant, its PINs go with it. Before, they stayed on the old entity ID, and the renamed lock could be unlocked remotely **without a PIN**. If you renamed a lock earlier, set its PIN again on the Lock Credentials page. See [Renaming a lock](https://riddix.github.io/home-assistant-matter-hub/devices/lock#renaming-a-lock).
- **Events after a restore**: button, doorbell and lock events still arrive in Apple Home after you restore an older backup. Apple Home ignores an event with a lower number than it has seen before, so the numbers now always go up. Before you go back to an older version, download a new full backup and restore that one there, see the [FAQ](https://riddix.github.io/home-assistant-matter-hub/faq#how-do-i-restore-onto-another-home-assistant-or-a-standby-instance).
- **Missing mapped entities**: the log names each entity of a mapping that Home Assistant does not have, for example a battery sensor or a room button.
- **Anonymized export**: controller IDs stay readable, so a log line can be matched to a session. Short IPv6 addresses, the addresses of the host in the hex dumps of the debug log and the IDs of entities that are gone from Home Assistant are now masked too.
- **A controller reconnects but never confirms the answer** ([#609](https://github.com/RiDDiX/home-assistant-matter-hub/issues/609)): the connectivity guide explains the `peer-ack-missing` error that comes with an Echo whose devices stop responding, and what to check. See [the guide](https://riddix.github.io/home-assistant-matter-hub/guides/connectivity-issues#a-controller-reconnects-but-never-confirms-the-answer).

**v2.3.0-alpha.1068:**
- **Device missing?**: a new button on the **Devices** page. Pick an entity and HAMH tells you for every bridge whether it exposes the entity, and if not, why. See [A device is missing](https://riddix.github.io/home-assistant-matter-hub/getting-started/bridge-configuration#a-device-is-missing).
- **Last command**: the Health page shows when each controller last sent a command to a device on a bridge. If you give a command and the time does not change within half a minute, the command never reached HAMH.
- **Refused pairing**: the page of a bridge and the Health page tell you when a controller stopped a pairing right after the certificate check, or the pairing was cancelled there. So far only the log had this.
- **Network Diagnostics**: also reports missing host networking, an OpenThread border router route and an announced global IPv6 address.
- **Bridge Wizard**: pick areas and domains from a list, see which entities the filter matches before you create the bridge, and get the QR code right after. See [Bridge Wizard](https://riddix.github.io/home-assistant-matter-hub/getting-started/bridge-configuration#quick-start-with-bridge-wizard).
- **API**: `GET /api/matter/entity-check/:entityId` is new, and the detailed health has `lastCommands` and `pairingRefusedAt`. See the [API Reference](https://riddix.github.io/home-assistant-matter-hub/guides/api-reference).
- The new texts are in English and German, other languages show the English text. Details of a failed device and the network checks are English only.

**v2.3.0-alpha.1067:**
- **Pairing steps**, contributed by [@Wheemer](https://github.com/Wheemer) ([#603](https://github.com/RiDDiX/home-assistant-matter-hub/pull/603)): the page of a bridge or standalone device now lists the steps for Apple Home, Google Home and Alexa below the QR code, and also in the **Add Another Controller** dialog. The steps are in English and German, other languages show the English text. See [Pair the bridge](https://riddix.github.io/home-assistant-matter-hub/getting-started/bridge-configuration#pair-the-bridge).

**v2.3.0-alpha.1066:**
- **Translation Editor**, contributed by [@Soham1660](https://github.com/Soham1660) ([#607](https://github.com/RiDDiX/home-assistant-matter-hub/issues/607), [#608](https://github.com/RiDDiX/home-assistant-matter-hub/pull/608)): **Export JSON** and **Copy JSON** now hold every text, in English where a translation is missing. **Import JSON** skips texts that are still English and have no translation yet, so the progress bar stays correct.

**v2.3.0-alpha.1065:**
- **Hold to change color** ([#606](https://github.com/RiDDiX/home-assistant-matter-hub/pull/606)): holding a color button on a controller now moves hue, saturation, color or color temperature in Home Assistant, one step per second, and stops when you let go. It looks smooth on lights that support transitions. A hue without a release ends after 5 minutes. See [Lights](https://riddix.github.io/home-assistant-matter-hub/devices/light).
- **Hold to dim**: a light switched off in Home Assistant or at the wall while it fades out stays off when you let go. Some lights report off as soon as a fade starts, there it cannot be told apart.
- **Lights that report late**: an old brightness that comes in during a dim no longer cancels it, letting go stops the light again.

**v2.3.0-alpha.1064:**
- **Color set while a light is off**, contributed by [@SBellamy](https://github.com/SBellamy) ([#606](https://github.com/RiDDiX/home-assistant-matter-hub/pull/606)): when you set a color first and then a brightness, the light now comes on in that color. Before, only a separate On command used the color, a brightness lost it.
- **Hold to dim** ([#606](https://github.com/RiDDiX/home-assistant-matter-hub/pull/606)): holding a dimmer button now dims the light in Home Assistant and stops when you let go. It looks smooth on lights that support transitions. See [Lights](https://riddix.github.io/home-assistant-matter-hub/devices/light).
- **Color steps**: single hue, saturation and color steps from a controller now reach Home Assistant. A continuous color move is ignored until v2.3.0-alpha.1065.
- **Matter scenes**: a scene that keeps a light off no longer turns it on because of its brightness. The next On uses that brightness.
- **Colors sent as xy** no longer arrive shifted, red stays red.
- **Lights that are off**: a color or color temperature you chose is no longer overwritten when Home Assistant reports the light as off. Stepping the brightness up turns the light on, and a brightness equal to the last one turns it back on.
- **Switches and fans shown as a dimmer**: a brightness turns them on when they are off. The lowest level, or a change while they run, does nothing.

**v2.3.0-alpha.1063:**
- **Deleted vacuum rooms** ([#262](https://github.com/RiDDiX/home-assistant-matter-hub/issues/262)): a Home Assistant area is no longer shown when its rooms were deleted in the app of the robot. Works for Roborock, Ecovacs, Electrolux and Dreame (`dreame_vacuum`), and for `roomba_rest980` versions that report rooms. In any doubt the area stays. The room modes of the other areas keep their numbers. See [Robot Vacuum](https://riddix.github.io/home-assistant-matter-hub/devices/robot-vacuum#deleted-rooms).

**v2.3.0-alpha.1062:**
- **Vacuum rooms after a restart** ([#604](https://github.com/RiDDiX/home-assistant-matter-hub/issues/604)): Valetudo and Roborock vacuums get their rooms as soon as Home Assistant reports them. Before, a vacuum that was still offline when Matter Hub started showed a single Home area until the bridge restarted. Rooms you rename or add later are taken over once the vacuum is docked or idle. See [Robot Vacuum](https://riddix.github.io/home-assistant-matter-hub/devices/robot-vacuum#valetudo-support).
- **Composed devices**: a grouped entity that comes up late joins the device, and its battery, humidity and light modes are added when they appear. A grouped vacuum gets its Valetudo rooms, its Roborock error and job sensors, and room switches. Power, energy and cleaning mode sensors mapped to a composed device now update it.
- **Smoke and CO alarms, solar and electrical sensors** set as the device type now show the battery an entity reports as an attribute.
- **Vacuum HA areas**: when Home Assistant does not answer the lookup of the areas, the vacuum keeps the ones it had, or asks again later.
- **Keep last mode while off + idle** (climate option): an update of a battery or sensor mapped to the thermostat no longer ends it too early.
- **Late integrations** ([#604](https://github.com/RiDDiX/home-assistant-matter-hub/issues/604)): when many devices come online one after another, Matter Hub checks them together every 5 seconds instead of one by one.
- **Unit system**: a change in Home Assistant is noticed again when the connection was down while Matter Hub started.

**v2.3.0-alpha.1061:**
- **Integrations that load late** ([#604](https://github.com/RiDDiX/home-assistant-matter-hub/issues/604)): when Matter Hub starts before an integration such as Zigbee2MQTT is ready, humidity and battery of a device are added as soon as Home Assistant reports them. Before, they stayed missing until the bridge restarted. Fans that come online unchanged are no longer removed and added again.
- **Connection to Home Assistant** ([#604](https://github.com/RiDDiX/home-assistant-matter-hub/issues/604)): the first start waits for a slow Home Assistant without the limit of 10 minutes, and logs a warning every 10 minutes. State updates requested while the connection was down now start after the reconnect. Connection errors in the log are readable instead of a bare number.
- **Disable battery mapping**: the switch now also works for a climate entity that exposes its fan as a separate tile (`climateExposeFan`).
- **Docs**: the [FAQ](https://riddix.github.io/home-assistant-matter-hub/faq#what-happens-to-my-devices-when-home-assistant-restarts) explains what happens to your devices when Home Assistant restarts.

**v2.3.0-alpha.1060:**
- **German texts corrected** ([#602](https://github.com/RiDDiX/home-assistant-matter-hub/pull/602)): 24 texts that were wrong or hard to read are fixed, such as the help for energy sensors and for a locked out web login. Messages after starting or stopping all bridges and the bridge count on the health page now read correctly in German.

**v2.3.0-alpha.1059:**
- **German translation complete** ([#602](https://github.com/RiDDiX/home-assistant-matter-hub/pull/602), thanks [@chrisch4n](https://github.com/chrisch4n)): every text in the German language file is translated. Bridge settings, device type names and templates are still English.

**v2.3.0-alpha.1058:**
- **German web UI** ([#601](https://github.com/RiDDiX/home-assistant-matter-hub/pull/601), thanks [@NoRi2909](https://github.com/NoRi2909)): the texts now use the same terms as Home Assistant, such as Entität, Kopplung and Protokolle. Single counts read "1 Gerät" instead of "1 Geräte".
- **Translated labels**: the linked sensor chips, the IPv4 state and the button that formats the JSON editor were always English. They now follow the language, so far in German.

**v2.3.0-alpha.1057:**
- **Lock events** ([#586](https://github.com/RiDDiX/home-assistant-matter-hub/discussions/586)): a lock that comes back from unavailable in a different state now reports the change to controllers. Before, no event went out. Controllers also get events for a refused or failed lock command, a jammed lock, and users or PINs a controller changes. See [Lock](https://riddix.github.io/home-assistant-matter-hub/devices/lock).
- **Remote unlock with a PIN**: on a lock that programs a keypad slot, every enabled PIN now counts. Before, only the PIN of user 1 did, so without that one the lock could be unlocked without a PIN. If your lock now asks for a PIN, check the Lock Credentials page.
- **Smoke and CO alarms**: alarms, a low battery, a fault and the all clear now also go out as Matter events. While Home Assistant has no reading, the last state stays. Before, an outage looked like an all clear.
- **Buttons**: a double or triple press now sends an event for every single press, not only the total at the end.
- **EV chargers**: more status texts are understood, such as `available`, `unplugged`, `no_ev_connected`, `suspended` and `plugged_in`. See [Mapping Blueprints](https://riddix.github.io/home-assistant-matter-hub/guides/mapping-blueprints).
- **Plugins**: `thermostat`, `window_covering`, `occupancy_sensor` and `generic_switch` devices now report their state. Before, they were missing their main cluster. A plugin `door_lock` also sends lock events. See [Plugin System](https://riddix.github.io/home-assistant-matter-hub/guides/plugin-system).

</details>

<details>
<summary><strong>⚠️ Testing Features (v4.1.0-testing)</strong> - Click to expand</summary>

> [!CAUTION]
> Testing versions are **highly unstable** and intended for developers only!

**🏗️ Vision 1: Callback-based Architecture**

| Old (Legacy) | New (Vision 1) |
|--------------|----------------|
| Behaviors update themselves | Endpoint updates behaviors via `setStateOf()` |
| Behaviors call HA actions directly | Behaviors notify via `notifyEndpoint()` |

**New Callback-Behaviors:** OnOff, LevelControl, Lock, Cover, Fan, ColorControl, VacuumRunMode, VacuumOperationalState

**Updated Endpoints:** Switch, Lock, Cover, Vacuum, Button, Valve, Scene, Humidifier, Light, Fan

</details>

<details>
<summary><strong>📜 Previous Stable Versions</strong> - Click to expand</summary>

### v2.0.40
Filter preview domain fix, `select`, `input_select`, `siren` now show as supported ([#298](https://github.com/RiDDiX/home-assistant-matter-hub/issues/298))

### v2.0.39
Node 22 WebSocket crash loop fix ([#297](https://github.com/RiDDiX/home-assistant-matter-hub/issues/297), [#299](https://github.com/RiDDiX/home-assistant-matter-hub/issues/299)), service init error surfacing, registry retry hardening, support link added

### v2.0.37
Aqara productNameFromNodeLabel flag, Matter.js 0.16.11, Swedish locale update

### v2.0.35
HA 2026.3 Clean Area Support, Valetudo Identifier Mapping, Plugin System Hardening, Registry Fingerprint Fix, Roomba Battery Fix, Contact Sensor Fix, Script Momentary Fix, Docusaurus Docs

### v2.0.34
Automatic Backup, Vacuum Battery Auto-Map, Deprecated Feature Flags Fix

### v2.0.33
Endpoint Number Preservation, Binary Sensor Battery Auto-Map

### v2.0.32
Multi-Language Support, Plugin System, New Device Types (PIR, Rain, Electrical, AQ Sensors), Cluster Diagnostics, Dashboard Enhancements, Mapping Profile Export/Import, Fan & Air Purifier Fixes, Stale Session Cleanup, KNX Cover Fix

### v2.0.31
Controller Profiles & Area Setup, Fan Speed/Preset Fix, Optimistic State Fix, Cover Target Fix, Humidity Auto-Mapping Default

### v2.0.30
Mapped Entity Propagation Fix, API Error Surfacing

### v2.0.29
Light currentLevel Fix, Bridge Config Save Fix, Fan Device Feature Fix, Humidity Auto-Mapping Fix

### v2.0.28
Device Image Support, Custom Fan Speed Mapping, TV Source Selection, Reverse Proxy Base Path, On/Off-Only Fans, Light Brightness Fix, Fan Speed Fixes, Composed Air Purifier Fix, Dreame Multi-Floor Fix, Optimistic State Updates, Frontend Improvements

### v2.0.27
Valetudo support, Custom Service Areas, ServiceArea Maps, Vacuum Identify/Locate/Charging, Alarm Control Panel, Composed Air Purifier, Dashboard Controls, Vendor Brand Icons, Thermostat fixes, Air Purifier oscillation/wind

### v2.0.26
Authentication UI, Select entity support, Webhook event bridge, Cluster diagnostics, Matter.js 0.16.10, Docker Node 22, vacuum cleaning mode fallback, vacuum entity filter fix

### v2.0.25
Vacuum mop intensity, vacuum auto-detection, Roborock room auto-detect, live entity mapping, dynamic heap sizing, multi-fabric commissioning, fan speed label fix

### v2.0.24
Dashboard landing page, composed devices, bridge wizard feature flags, entity autocomplete, light transitions, live diagnostics, vacuum suction level, thermostat auto-resume, vacuum docked state, memory leak fix

### v2.0.19-v2.0.23
Bridge templates, live filter preview, entity diagnostics, multi-bridge bulk operations, entity health indicators, diagnostic export, EntityLabel/DeviceLabel filters, Power & Energy Measurement, Event domain (GenericSwitch)

### v2.0.17 / v2.0.18
Room Label (FixedLabel), thermostat overhaul, lock unlatch/unbolt, binary sensor fix, auto pressure mapping, vacuum fixes, dead session recovery, network map, mobile UI, Labels & Areas page, crash resilience, memory limit

### v2.0.16
Force Sync, Lock PIN, Cover/Blinds improvements, Roborock Rooms, Auto Entity Grouping, Water Heater, Vacuum Server Mode, OOM fix

### v1.10.4
Climate/Thermostat fixes, Cover position fix, Vacuum battery, Humidifier improvements, Entity Mapping, Alexa brightness preserve

### v1.9.0
Custom bridge icons, Basic Video Player (TV), Alexa deduplication, Auto-only thermostat, Health Check API, WebSocket, Full backup/restore

### v1.8.x
Graceful crash handler, PM2.5/PM10 sensors, Water Valve, Smoke/CO Detector, Pressure/Flow sensors, Air Purifier, Pump device

### v1.7.x
Dark Mode toggle, Device list sorting

### v1.5.x
Matter Bridge, Multi-Fabric support, Health Monitoring, Bridge Wizard, AirQuality sensors, Fan control, Media playback

</details>

---

## Supported Device Types

| Home Assistant Domain | Matter Device Type | Notes and Feature Flags |
|-----------------------|-------------------|-------------------------|
| `light` | Extended Color (color or color temperature), Dimmable, On/Off | `powerEntity`, `energyEntity` set by hand, lights don't get them auto-mapped ([#374](https://github.com/RiDDiX/home-assistant-matter-hub/issues/374)). Can be set to On/Off Plug-in Unit so Apple Home shows its wattage ([#484](https://github.com/RiDDiX/home-assistant-matter-hub/issues/484)) |
| `switch` | On/Off Plug-in Unit | Power and energy sensors of the same device are mapped automatically. Overrides: Dishwasher, Laundry Washer, Laundry Dryer, EV Charger, Pump, Water Valve, On/Off Switch, Mounted On/Off Control |
| `input_boolean` | On/Off Plug-in Unit | |
| `lock` | Door Lock | PIN credentials, unbolt when the lock can open |
| `cover` | Window Covering | `coverSwapOpenClose`, `coverExposeAsDimmableLight` ([#372](https://github.com/RiDDiX/home-assistant-matter-hub/issues/372)) |
| `climate` | Room Air Conditioner (with fan modes), otherwise Thermostat | `disableClimateFanControl`, `disableClimateOnOff`, `climateBlockOff` ([#527](https://github.com/RiDDiX/home-assistant-matter-hub/discussions/527)), `climateExposeFan` ([#309](https://github.com/RiDDiX/home-assistant-matter-hub/issues/309)), battery via `batteryEntity` |
| `fan` | Fan, On/Off Plug-in Unit without speed control | Oscillation, wind modes. Air Purifier override with `filterLifeEntity` |
| `humidifier` | Fan, the fan speed sets the target humidity | Matter has no humidifier type |
| `binary_sensor` | Contact, Occupancy, Smoke/CO Alarm, On/Off Sensor | Leak and freeze default to Contact Sensor (Alexa-safe); the Matter 1.4 Water Leak, Water Freeze and Rain detectors are overrides ([#365](https://github.com/RiDDiX/home-assistant-matter-hub/issues/365)) |
| `sensor` | Temperature, Humidity, Pressure, Flow, Light, Air Quality (CO₂, CO, PM1, PM2.5, PM10, TVOC, NO₂, ozone, radon), Electrical Meter (power, energy, voltage, current), Battery | `batteryEntity`, `humidityEntity`, `pressureEntity`. Overrides: Solar Power, Electrical Utility Meter, EV Charger, Battery Storage with power and energy |
| `event` | Generic Switch | Doorbell override (experimental) |
| `button`, `input_button` | On/Off Plug-in Unit, pressed when turned on | |
| `automation`, `script`, `scene` | On/Off Plug-in Unit, triggers when turned on | On/Off Switch override, needs a one-time re-pair ([#380](https://github.com/RiDDiX/home-assistant-matter-hub/issues/380)) |
| `select`, `input_select` | Mode Select | `selectExposeAsSwitch` for a select with on and off options |
| `alarm_control_panel` | Mode Select | On/Off Plug-in Unit override to arm and disarm |
| `media_player` | Speaker, Basic Video Player for TVs | |
| `valve` | Water Valve | |
| `vacuum` | Robot Vacuum Cleaner | `serverMode`, `roomEntities`, `customServiceAreas`, `vacuumRoomSwitches`, `vacuumOnOff`, `batteryEntity`, `cleaningModeEntity`, `suctionLevelEntity`, `mopIntensityEntity`, `chargingStateEntity` ([#377](https://github.com/RiDDiX/home-assistant-matter-hub/issues/377)) |
| `lawn_mower` | Robot Vacuum Cleaner, Matter has no mower type yet | `serverMode`, `batteryEntity` ([#301](https://github.com/RiDDiX/home-assistant-matter-hub/issues/301)) |
| `water_heater` | Thermostat (heating) | Override: Matter 1.4 Water Heater (0x050F) with Boost |
| `siren`, `remote` | On/Off Plug-in Unit | |
| `weather` | Temperature Sensor with humidity and pressure | |

Which controller shows which type is in the [Controller Compatibility](https://riddix.github.io/home-assistant-matter-hub/guides/controller-compatibility) matrix (Apple Home, Google Home, Alexa, Aqara Home, SmartThings).

> 📖 See [Supported Device Types Documentation](https://riddix.github.io/home-assistant-matter-hub/supported-device-types) for details

**Common per-entity flags:** `updateThrottleMs` rate-limits how often an entity pushes updates to controllers ([#351](https://github.com/RiDDiX/home-assistant-matter-hub/issues/351)), `coverExposeAsDimmableLight` exposes a cover as a dimmable light for Alexa routines ([#372](https://github.com/RiDDiX/home-assistant-matter-hub/issues/372)), `chargingStateEntity` maps a charging-state sensor ([#377](https://github.com/RiDDiX/home-assistant-matter-hub/issues/377)), `climateExposeFan` exposes a climate AC's fan as its own endpoint ([#309](https://github.com/RiDDiX/home-assistant-matter-hub/issues/309)).

### Entity Filters

Filter rules match on these matcher types: `pattern`, `regex`, `domain`, `platform`, `entity_label`, `device_label`, `entity_label_regex`, `device_label_regex`, `any_field_regex`, `area`, `entity_category`, `device_name`, `product_name`, `device_class`. The new **`manufacturer`** matcher matches the device manufacturer (or `default_manufacturer`) and supports `*` wildcards ([#382](https://github.com/RiDDiX/home-assistant-matter-hub/issues/382)).

### Reliability & Health

Auto-recovery you can configure in Settings, failure timestamps on the health dashboard and the bridge pages, controller-compatibility warnings on each bridge page, per-entity device-health diagnostics on the health dashboard, and a warning when a bridge exposes device types its controller does not support.

### Experimental: Camera Plugin

A built-in plugin exposes Home Assistant cameras as Matter Cameras (`0x0142`). Experimental and SmartThings-only as of 2026. Live view could not work until the [#373](https://github.com/RiDDiX/home-assistant-matter-hub/issues/373) fix; a loopback test that does what SmartThings' camera driver does now streams end to end, a test on real SmartThings hardware is still missing.

---

## 🤖 Robot Vacuum Server Mode

<details>
<summary><strong>⚠️ Important: Apple Home & Alexa require Server Mode for Robot Vacuums</strong> (click to expand)</summary>

### The Problem

Apple Home and Alexa **do not properly support bridged robot vacuums**. When your vacuum is exposed through a standard Matter bridge, you may experience:

- **Apple Home**: "Updating" status, Siri commands don't work, room selection fails
- **Alexa**: Vacuum is not discovered at all

This is because these platforms expect robot vacuums to be **standalone Matter devices**, not bridged devices.

### The Solution: Server Mode

**Server Mode** exposes a device as a standalone (non-bridged) Matter endpoint without the bridge wrapper. It works for any device type, not just vacuums, and a bridge can host standalone devices. For a robot vacuum this makes it fully compatible with Apple Home and Alexa.

### Setup Instructions

1. **Create a new bridge** in the Matter Hub web interface
2. **Enable "Server Mode"** checkbox in the bridge creation wizard
3. Add **only your vacuum** to this bridge
4. **Pair the new Server Mode bridge** with Apple Home or Alexa
5. Your other devices stay on your regular bridge(s)

### Important Notes

- A Server Mode node exposes each device as a standalone endpoint, up to 10 per node; extra entities are skipped
- For best results give a robot vacuum its own dedicated Server Mode bridge
- Other device types (lights, switches, sensors) also work on regular bridges
- After switching to Server Mode, Siri commands like "Hey Siri, start the vacuum" will work

### Documentation

For more details, see the [Robot Vacuum Documentation](https://riddix.github.io/home-assistant-matter-hub/devices/robot-vacuum).

</details>

---

## Installation

### Home Assistant Add-on (Recommended)

[![Open your Home Assistant instance and show the dashboard of an app.](https://my.home-assistant.io/badges/supervisor_addon.svg)](https://my.home-assistant.io/redirect/supervisor_addon/?addon=3fd9e6b0_hamh&repository_url=https%3A%2F%2Fgithub.com%2Friddix%2Fhome-assistant-addons)

### Manual steps (testing versions, etc.)
Add this repository to your Add-on Store:

```
https://github.com/RiDDiX/home-assistant-addons
```

Three add-ons are available:
- **Home-Assistant-Matter-Hub** (`hamh`) - Stable release
- **Home-Assistant-Matter-Hub (Alpha)** (`hamh-alpha`) - Pre-release, gets every fix first
- **Home-Assistant-Matter-Hub (Testing)** (`hamh-testing`) - Experimental, may break

### Docker

```bash
docker run -d \
  --name home-assistant-matter-hub \
  --network host \
  -v /path/to/data:/data \
  -e HAMH_HOME_ASSISTANT_URL=http://192.168.178.123:8123 \
  -e HAMH_HOME_ASSISTANT_ACCESS_TOKEN=your_long_lived_access_token \
  ghcr.io/riddix/home-assistant-matter-hub:latest
```

> **Note:** All environment variables require the `HAMH_` prefix.
> For remote web access, set `HAMH_HTTP_AUTH_USERNAME` and `HAMH_HTTP_AUTH_PASSWORD` together. You can also open the UI from the Docker host at `http://localhost:8482` and set a login under Settings.
> See the [Installation Guide](https://riddix.github.io/home-assistant-matter-hub/getting-started/installation) for all available options.

For alpha versions, use tag `alpha` instead of `latest`.

---

## Documentation

Please see the [documentation](https://riddix.github.io/home-assistant-matter-hub) for detailed installation instructions,
configuration options, known issues, limitations and guides.

---

## 🔧 Network Troubleshooting

<details>
<summary><strong>⚠️ "No Response" / Connection Drops, Common Network Causes</strong> (click to expand)</summary>

### The Problem

Your Matter devices suddenly show **"No Response"** (Apple Home), **"Unavailable"** (Google Home), or become **unresponsive** after some time, even though the bridge is still running and other controllers (e.g., Alexa) continue to work fine.

### Root Cause: Network Equipment Blocking mDNS/Multicast

Matter relies heavily on **mDNS (multicast DNS)** for device discovery and reachability. Many routers, access points, and managed switches have features that **filter, throttle, or block multicast traffic**, which breaks Matter communication silently.

> **💡 This was confirmed and documented thanks to the excellent systematic testing by [@omerfaruk-aran](https://github.com/omerfaruk-aran) in [#129](https://github.com/RiDDiX/home-assistant-matter-hub/issues/129).** The issue was traced to a TP-Link Archer AX50 (in AP mode) sitting between the Apple TV and the network, its default settings were blocking/limiting mDNS/Bonjour traffic over time.

### What to Check on Your Network Equipment

1. **IGMP Snooping**, Disable or configure it to allow mDNS (`224.0.0.251` / `ff02::fb`)
2. **Multicast Optimization / Multicast Enhancement**, Disable (often called "Airtime Fairness" or "Multicast to Unicast")
3. **AP Isolation / Client Isolation**, Must be **disabled** so devices on the same network can communicate
4. **mDNS / Bonjour Forwarding**, Enable if available (some enterprise APs have this)
5. **DHCP Server on secondary devices**, Disable DHCP on access points / switches that are NOT your main router (multiple DHCP servers cause IP conflicts)
6. **Firmware Updates**, Update your router/AP firmware, as multicast handling is frequently improved

### Affected Equipment (Known Cases)

| Device | Issue | Fix |
|--------|-------|-----|
| **TP-Link Archer AX50** (AP mode) | mDNS traffic blocked/limited over time | Firmware update + disable DHCP on the AP |
| **Ubiquiti UniFi APs** | IGMP Snooping can filter mDNS | Disable IGMP Snooping or enable mDNS Reflector |
| **Managed Switches** (various) | Multicast filtering enabled by default | Allow mDNS multicast groups |

### Quick Diagnostic Steps

1. **Does Alexa still work when Apple Home shows "No Response"?**
   - **Yes** → Bridge is online, the issue is network path / mDNS related
   - **No** → Bridge may actually be down, check HAMH logs

2. **Does removing a Home Hub (HomePod/Apple TV) fix it?**
   - **Yes** → The hub's network path is affected (AP/switch between hub and bridge)
   - **No** → May be a different issue

3. **Try binding mDNS to a specific interface:**
   ```
   --mdns-network-interface eth0
   ```
   (or `end0`, `enp0s18`, etc., check your system)

### Network Topology Tips

- **Keep the path simple**: Avoid placing access points or managed switches between your Matter bridge (Home Assistant) and your Home Hub (HomePod/Apple TV)
- **Use wired connections** where possible for Home Hubs and the Home Assistant host
- **Same subnet**: All Matter devices, controllers, and the bridge must be on the same Layer 2 network / subnet
- **IPv6**: Matter requires IPv6, do not disable it. For VLAN setups, configure **ULA addresses** (`fd00::/8`), not just link-local (`fe80::`). See [Troubleshooting](https://riddix.github.io/home-assistant-matter-hub/guides/connectivity-issues#ipv6) and [Discussion #39](https://github.com/RiDDiX/home-assistant-matter-hub/discussions/39)

</details>

---

## Migration from t0bst4r

Migrating from the original `t0bst4r/home-assistant-matter-hub` is easy. **Your Matter fabric connections and paired devices will be preserved!**

### Home Assistant Add-on

> In the Terminal & SSH add-on since version 10.5.0 the folder `/addon_configs` is called `/app_configs`. Change the path in all commands below, `rm -rf` prints no error for a wrong path.

1. **Backup your data:**
   ```bash
   cp -r /addon_configs/*_hamh /config/hamh-backup
   # Verify the backup was copied correctly
   ls /config/hamh-backup
   ```

2. **Uninstall the old add-on** (Settings → Add-ons → Uninstall) and make sure the old folder is removed:
   ```bash
   rm -rf /addon_configs/*_hamh
   ```

3. **Add the new repository:**
   ```
   https://github.com/RiDDiX/home-assistant-addons
   ```

4. **Install and start the new add-on once** (creates the data folder), then **stop it**

5. **Clear the new folder and restore your backup:**
   ```bash
   rm -rf /addon_configs/*_hamh/*
   cp -r /config/hamh-backup/* /addon_configs/*_hamh/
   ```

6. **Start the add-on again** - your devices should reconnect automatically

### Docker / Docker Compose

Simply change the image from:
```
ghcr.io/t0bst4r/home-assistant-matter-hub:latest
```
to:
```
ghcr.io/riddix/home-assistant-matter-hub:latest
```

Your volume mounts stay the same - no data migration needed.

> For detailed instructions, see the [full Migration Guide](https://riddix.github.io/home-assistant-matter-hub/getting-started/migration-from-t0bst4r).

---

## 🙏 Contributors & Acknowledgments

This project thrives thanks to the amazing community! Special thanks to everyone who contributes by reporting bugs, suggesting features, and helping others.

> Note: GitHub doesn't surface contributors on this repo because it's still a fork of the original. The list below is maintained by hand.

### 🏆 Top Contributors

Newest first.

| Contributor | Contributions |
|-------------|---------------|
| [@iblur01](https://github.com/iblur01) | 🌐 **Translator** - French translation completed ([#504](https://github.com/RiDDiX/home-assistant-matter-hub/pull/504)) |
| [@toineenzo](https://github.com/toineenzo) | 🌐 **Translator** - Dutch translation ([#503](https://github.com/RiDDiX/home-assistant-matter-hub/pull/503)) |
| [@qbattersby](https://github.com/qbattersby) | 🤖 **Code Contributor** - LevelControl transitionTime patch for matter.js 0.17, so Google Home can dim already-on lights ([#383](https://github.com/RiDDiX/home-assistant-matter-hub/pull/383)) |
| [@Yllelder](https://github.com/Yllelder) | 🌐 **Translator** - Spanish translation ([#314](https://github.com/RiDDiX/home-assistant-matter-hub/pull/314)) |
| [@stankiewiczmichal](https://github.com/stankiewiczmichal) | 🌐 **Translator** - Polish translation ([#288](https://github.com/RiDDiX/home-assistant-matter-hub/pull/288), [#329](https://github.com/RiDDiX/home-assistant-matter-hub/pull/329)) |
| [@aetasoul](https://github.com/aetasoul) | 🤖 **Code Contributor** - Immediate force sync on startup to beat stale Alexa queues ([#282](https://github.com/RiDDiX/home-assistant-matter-hub/pull/282)) |
| [@omerfaruk-aran](https://github.com/omerfaruk-aran) | 🌐 Turkish translation ([#260](https://github.com/RiDDiX/home-assistant-matter-hub/pull/260)) + 🔧 Network debugging for "No Response" issues ([#129](https://github.com/RiDDiX/home-assistant-matter-hub/issues/129)) |
| [@gustavakerstrom](https://github.com/gustavakerstrom) | 🤖 **Code Contributor** - Custom fan speed mapping ([#226](https://github.com/RiDDiX/home-assistant-matter-hub/pull/226)), template description fix ([#215](https://github.com/RiDDiX/home-assistant-matter-hub/pull/215)) |
| [@AmineDjeghri](https://github.com/AmineDjeghri) | 📝 Migration instructions for the addon data folder ([#171](https://github.com/RiDDiX/home-assistant-matter-hub/pull/171)) |
| [@markgaze](https://github.com/markgaze) | 🤖 **Code Contributor** - Ecovacs Deebot room support ([#118](https://github.com/RiDDiX/home-assistant-matter-hub/pull/118)) |
| [@codyc1515](https://github.com/codyc1515) | 🥇 **Top Reporter** - Climate/thermostat bugs (#52, #24, #21, #20), README badge & install steps ([#285](https://github.com/RiDDiX/home-assistant-matter-hub/pull/285)), binary sensor classes ([#66](https://github.com/RiDDiX/home-assistant-matter-hub/pull/66)), fan control init ([#10](https://github.com/RiDDiX/home-assistant-matter-hub/pull/10)) |
| [@AymericLeFeyer](https://github.com/AymericLeFeyer) | 📝 README YouTube video link |
| [@depahk](https://github.com/depahk) | 📝 Migration docs ([#32](https://github.com/RiDDiX/home-assistant-matter-hub/pull/32)) |
| [@Hatton920](https://github.com/Hatton920) | 🤖 **Vacuum Expert** - Intensive testing of Robot Vacuum Server Mode, Apple Home & Siri validation |
| [@razzietheman](https://github.com/razzietheman) | 🥈 **Active Tester** - Bridge icons (#101), sorting (#80), feature requests (#31, #30), extensive UI/UX feedback |
| [@SH1FT-W](https://github.com/SH1FT-W) | 💎 **Sponsor** + Vacuum room selection feature request (#49) |
| [@Chrulf](https://github.com/Chrulf) | 🔍 Google Home brightness debugging (#41), detailed logs & testing |
| [@Fettkeewl](https://github.com/Fettkeewl) | 🐛 Script import bug (#26), Alias feature request (#25) |

<details>
<summary><strong>📋 Issue Tracker - All Contributors</strong> (click to expand)</summary>

Thank you to everyone who helps improve this project by reporting issues!

| User | Issues |
|------|--------|
| [@omerfaruk-aran](https://github.com/omerfaruk-aran) | #129 |
| [@markgaze](https://github.com/markgaze) | #118 |
| [@BlairC1](https://github.com/BlairC1) | #117 |
| [@Giamp96](https://github.com/Giamp96) | #116 |
| [@NdR91](https://github.com/NdR91) | #115 #106 |
| [@Fry7](https://github.com/Fry7) | #114 |
| [@siobhanellis](https://github.com/siobhanellis) | #112 |
| [@Hatton920](https://github.com/Hatton920) | #110 |
| [@gette](https://github.com/gette) | #95 |
| [@400HPMustang](https://github.com/400HPMustang) | #103 |
| [@vandir](https://github.com/vandir) | #102 |
| [@razzietheman](https://github.com/razzietheman) | #101 #100 #80 #31 #30 |
| [@seitenprofi](https://github.com/seitenprofi) | #176 |
| [@semonR](https://github.com/semonR) | #99 #58 |
| [@italoc](https://github.com/italoc) | #78 |
| [@marksev1](https://github.com/marksev1) | #62 |
| [@smacpi](https://github.com/smacpi) | #60 |
| [@mrbluebrett](https://github.com/mrbluebrett) | #53 |
| [@anpak](https://github.com/anpak) | #45 |
| [@alondin](https://github.com/alondin) | #43 |
| [@Chrulf](https://github.com/Chrulf) | #41 |
| [@Weske90](https://github.com/Weske90) | #40 |
| [@didiht](https://github.com/didiht) | #37 |
| [@Dixiland20](https://github.com/Dixiland20) | #34 |
| [@chromaxx7](https://github.com/chromaxx7) | #29 |
| [@Tomyk9991](https://github.com/Tomyk9991) | #28 |
| [@datvista](https://github.com/datvista) | #27 |
| [@bwynants](https://github.com/bwynants) | #23 |
| [@Pozzi831](https://github.com/Pozzi831) | #22 |
| [@codyc1515](https://github.com/codyc1515) | #52 #24 #21 #20 |

</details>

### 💖 Sponsors

> **Donations are completely voluntary!** This project exists because of passion for open source, not money. Thank you to everyone who has supported it, it truly means a lot! ❤️

🥇 **First Sponsor:** [@thorsten-gehrig](https://github.com/thorsten-gehrig)

| | | |
|---|---|---|
| 💎 [@SH1FT-W](https://github.com/SH1FT-W) | 💎 [@ilGaspa](https://github.com/ilGaspa) | 💎 [@linux4life798](https://github.com/linux4life798) |
| 💎 [@torandreroland](https://github.com/torandreroland) | 💎 [@ralondo](https://github.com/ralondo) | 💎 [@bexxter85-ux](https://github.com/bexxter85-ux) |
| 💎 [@dinariox](https://github.com/dinariox) | 💎 [@JRCondat](https://github.com/JRCondat) | 💎 [@d3rby91](https://github.com/d3rby91) |
| 💎 [@nicoodeimos](https://github.com/nicoodeimos) | 💎 [@ustari28](https://github.com/ustari28) | 💎 Markus Müller ([@Dingosworld](https://github.com/Dingosworld)) |
| 💎 StefanS | 💎 Manny B. | 💎 Bonjon |
| 💎 TobiR | 💎 Franz Huber | 💎 Michele Larese de Prata |
| 💎 [@CNCB](https://github.com/CNCB) | 💎 [@pelican1997](https://github.com/pelican1997) | 💎 [@PeJanNL](https://github.com/PeJanNL) |
| 💎 [@bra1nbuster](https://github.com/bra1nbuster) | 💎 [@knuti1960](https://github.com/knuti1960) | 💎 [@ppttu](https://github.com/ppttu) |

🙏 *...and anonymous supporters who prefer not to be named.*

### 🌟 Original Author

- **[@t0bst4r](https://github.com/t0bst4r)** - Creator of the original Home-Assistant-Matter-Hub project

---

## ☕ Support the Project

> [!NOTE]
> **Completely optional!** This project will continue regardless of donations.
> I maintain this in my free time because I believe in open source.

If you find this project useful, consider supporting its development:

[![GitHub Sponsors](https://img.shields.io/badge/GitHub%20Sponsors-Donate-ea4aaa?logo=githubsponsors&style=for-the-badge)](https://github.com/sponsors/RiDDiX)
[![Ko-fi](https://img.shields.io/badge/Ko--fi-Donate-ff5e5b?logo=kofi&logoColor=white&style=for-the-badge)](https://ko-fi.com/riddix)
[![PayPal](https://img.shields.io/badge/PayPal-Donate-blue?logo=paypal&style=for-the-badge)](https://www.paypal.me/RiDDiX93)

Your support helps cover hosting costs and motivates continued development. Thank you! ❤️

---

## 📊 Project Stats

<div align="center">

![GitHub commit activity](https://img.shields.io/github/commit-activity/m/RiDDiX/home-assistant-matter-hub)
![GitHub last commit](https://img.shields.io/github/last-commit/RiDDiX/home-assistant-matter-hub)
![GitHub issues](https://img.shields.io/github/issues/RiDDiX/home-assistant-matter-hub)
![GitHub closed issues](https://img.shields.io/github/issues-closed/RiDDiX/home-assistant-matter-hub)
![GitHub pull requests](https://img.shields.io/github/issues-pr/RiDDiX/home-assistant-matter-hub)

</div>

---

