# Alpha Features Guide

This guide covers how to install and use the Alpha version of Home-Assistant-Matter-Hub.

> [!WARNING]
> Alpha versions are for testing only and may contain bugs. Use at your own risk!

## Installing the Alpha Version

### Home Assistant Add-on

1. Add the repository: `https://github.com/riddix/home-assistant-addons`
2. Install **Home-Assistant-Matter-Hub (Alpha)** from the Add-on Store
3. The Alpha add-on runs independently from the stable version

### Docker

Use the `alpha` tag instead of `latest`:

```bash
docker run -d \
  --name home-assistant-matter-hub-alpha \
  --network host \
  -v /path/to/data:/data \
  -e HAMH_HOME_ASSISTANT_URL=http://homeassistant.local:8123 \
  -e HAMH_HOME_ASSISTANT_ACCESS_TOKEN=your_token \
  -e HAMH_HTTP_AUTH_USERNAME="admin" \
  -e HAMH_HTTP_AUTH_PASSWORD="change-me" \
  ghcr.io/riddix/home-assistant-matter-hub:alpha
```

---

## Current Alpha Features

Alpha is ahead of Stable (v2.1.2). Controllers that support it can set up to ten PIN users on a lock, and the Lock Credentials page lists, disables and deletes them and can give each one a display name, see [Several PINs](../devices/lock.md#several-pins). Standalone Devices graduated to Stable in v2.0.47, see [Standalone Devices](../getting-started/standalone-devices.md).

Since v2.2.0-alpha.1051 a lock can report its door contact, and a controller can set a delay to lock again after the door closes, see [Door Position Sensor](../devices/lock.md#door-position-sensor).

Since v2.2.0-alpha.1040, **Force Sync** works with automatic syncing off, and repeated button presses and volume steps reach Home Assistant individually. [Importing a bridge](../getting-started/bridge-configuration.md#importing-and-copying-bridges) also keeps filters that require all include rules to match.

**Before restoring a backup**, decide whether to [keep your current entity mappings](../faq.md#how-do-i-keep-my-entity-mappings-during-a-restore). Restoring an empty set now clears the mappings on that bridge. Full backups can also restore [settings for installed plugins](./plugin-system.md#backing-up-plugin-settings).

For a complete list of all supported features and device types, see [Supported Device Types](../supported-device-types.md).

---

## Tips for Alpha Testing

### Backup Your Data

Before upgrading to Alpha, backup your configuration:

```bash
# Docker
cp -r /path/to/data /path/to/data-backup

# Home Assistant Add-on
# Stable: /addon_configs/*_hamh/data
# Alpha: /addon_configs/*_hamh-alpha/data
# In the Terminal & SSH add-on since version 10.5.0 use /app_configs instead of /addon_configs
```

### Run Alpha Separately

You can run both Stable and Alpha versions simultaneously:
- Use different ports (e.g., 8482 for stable, 8483 for alpha)
- Use different data directories
- Use different Matter ports for bridges

### Reporting Issues

When reporting Alpha issues, please include:
- Alpha version number
- Logs from the add-on/container
- Steps to reproduce the issue
- Controller type (Google, Apple, Alexa)

### Common Alpha Issues

**Bridge not starting:**
- Check logs for specific errors
- Verify port is not in use
- Try factory reset of the bridge

**Entities not appearing:**
- Verify filter configuration
- Check entity is supported
- Review logs for errors during device creation

**Controller not connecting:**
- Ensure IPv6 is enabled
- Check mDNS/UDP routing
- Verify port is accessible

---

## Reverting to Stable

If you encounter issues with Alpha:

1. Stop the Alpha add-on/container
2. Install the Stable version
3. With Docker and the same data directory, your paired devices should reconnect automatically
4. Some new features may not be available

> [!NOTE]
> With Docker, keep the same data directory and your bridges stay. The Alpha and Stable add-ons have separate data, so move your configuration with a backup, see [switching between Alpha and Stable](../faq.md#i-switched-from-alpha-to-stable-or-vice-versa-and-lost-all-my-devices--custom-names).
