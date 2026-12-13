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
  ghcr.io/riddix/home-assistant-matter-hub:alpha
```

---

## Current Alpha Features

Alpha is ahead of Stable (v2.1.0). The reverse proxy guide explains how a proxy that asks for its own login, such as Cloudflare Access, Authelia or Authentik, reaches HAMH without a second HAMH login, see [Login handled by the proxy](./reverse-proxy.md#login-handled-by-the-proxy). Settings refuses a login password that starts or ends with a space. Without a login, plugin installs, backup restores, restarts and backup downloads with the Matter identity only work through Home Assistant ingress or from a whitelisted address, see [Reverse Proxy](./reverse-proxy.md). Controllers get a ConfigurationVersion bump when a device comes back with a new endpoint number. Apple Home Adaptive Temperature is available as an opt-in bridge flag, see [Climate](../devices/climate.md#apple-adaptive-temperature-ios-26-opt-in). Vacuums have an opt-in `vacuumDirectModeChange` mapping option, see [Robot Vacuum](../devices/robot-vacuum.md). With Stable Device Identity on, an entity that was gone from Home Assistant for longer than the 5 minute removal grace comes back on its old endpoint number. The Health Dashboard can let the bridges ignore single controllers, such as an old Echo, see [Alexa](./connectivity-issues.md#alexa). This is experimental. A paired controller that is not served is outside normal Matter behavior, the effect on real Echos is not verified yet, and the real fix belongs to the controller's vendor, so report the problem there too. See the alpha notes for each release. Standalone Devices graduated to Stable in v2.0.47, see [Standalone Devices](../getting-started/standalone-devices.md).

For a complete list of all supported features and device types, see [Supported Device Types](../supported-device-types.md).

---

## Tips for Alpha Testing

### Backup Your Data

Before upgrading to Alpha, backup your configuration:

```bash
# Docker
cp -r /path/to/data /path/to/data-backup

# Home Assistant Add-on
# Data is stored in /config/home-assistant-matter-hub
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
3. Your paired devices should reconnect automatically
4. Some new features may not be available

> [!NOTE]
> Configuration data is compatible between versions. Your bridges and settings will be preserved.
