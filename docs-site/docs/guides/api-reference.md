# API Reference

All endpoints return JSON unless otherwise noted. Default port: `8482`.

## Base URL

When using Home Assistant Ingress, endpoints are relative to the ingress URL:
```
/api/hassio_ingress/<ingress_token>/api/...
```

For standalone Docker deployments:
```
http://localhost:8482/api/...
```

## Authentication

If configured, the API uses HTTP Basic Authentication. Set credentials via the Settings page or environment variables.

---

## Health API

Base path: `/api/health`

### GET /api/health

Returns basic health status.

**Response:**
```json
{
  "status": "healthy",
  "version": "2.1.0-alpha.1",
  "uptime": 3600,
  "timestamp": "2026-01-27T12:00:00.000Z",
  "services": {
    "homeAssistant": { "connected": true },
    "bridges": { "total": 2, "running": 2, "stopped": 0, "failed": 0 }
  }
}
```

**Status codes:** `200` healthy/degraded, `503` unhealthy.

### GET /api/health/detailed

Returns detailed health including per-bridge info, fabric details, failed-entity diagnostics, and recovery status with recent attempts.

### GET /api/health/live

Kubernetes liveness probe. Returns `200 OK`.

### GET /api/health/ready

Kubernetes readiness probe. Returns `200` if Home Assistant is connected, `503` otherwise.

---

## Settings API

Base path: `/api/settings`

### GET /api/settings/recovery

Returns the auto-recovery settings: `autoRecoveryEnabled` (boolean) and `recoveryIntervalMs` (number).

### PUT /api/settings/recovery

Updates the auto-recovery settings. Body accepts `autoRecoveryEnabled` and `recoveryIntervalMs` (10000-3600000 ms). Applied live and persisted across restarts.

### GET /api/settings/ignored-controllers

Returns the controllers every bridge turns away ([#565](https://github.com/RiDDiX/home-assistant-matter-hub/issues/565)), a list of `{ compressedFabricId, nodeId, label? }`. `compressedFabricId` is the fabric as matter.js logs it in `fabric: <16 hex digits> (#index)`, the same on every bridge of that fabric. `nodeId` is the controller's node id as a decimal string, as in `peer=` of the HAMH log; a JSON number would round a 64-bit id.

### POST /api/settings/ignored-controllers

Adds one controller, body `{ compressedFabricId, nodeId, label? }`, and returns the new list. `compressedFabricId` is hex with or without `0x`, `nodeId` is decimal or `0x` hex. Adding a listed controller again sets the new label, or keeps the stored one when `label` is missing or empty. At most 64 entries, `label` up to 64 characters. Every bridge closes the controller's sessions at once, except on a bridge that is being paired into the controller's fabric: there the fabric's ignored controllers are let through during pairing and for 10 minutes after, so the commissioner can read the devices. This is a bridge-side workaround, the controller keeps retrying and may show devices as offline.

### DELETE /api/settings/ignored-controllers/:compressedFabricId/:nodeId

Removes one controller and returns the new list.

POST and DELETE work on the stored list and run one after the other, so two clients don't overwrite each other. The list is persisted across restarts.

---

## Matter / Bridge API

Base path: `/api/matter`

### GET /api/matter/bridges

List all configured bridges.

### POST /api/matter/bridges

Create a new bridge.

**Request:**
```json
{
  "name": "New Bridge",
  "port": 5541,
  "filter": {
    "include": [{ "type": "domain", "value": "light" }],
    "exclude": []
  }
}
```

### GET /api/matter/bridges/:bridgeId

Get a specific bridge. Returns `404` if not found.

### PUT /api/matter/bridges/:bridgeId

Update a bridge configuration.

### DELETE /api/matter/bridges/:bridgeId

Delete a bridge. Returns `204 No Content`.

### Bridge Actions

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/matter/bridges/:bridgeId/actions/start` | POST | Start a stopped bridge |
| `/api/matter/bridges/:bridgeId/actions/stop` | POST | Stop a running bridge |
| `/api/matter/bridges/:bridgeId/actions/restart` | POST | Restart a bridge |
| `/api/matter/bridges/:bridgeId/actions/refresh` | POST | Refresh devices without restart |
| `/api/matter/bridges/:bridgeId/actions/factory-reset` | POST | Factory reset (removes fabrics). Answers 409 when the bridge is not running. Since v2.1.0 a failed reset answers 500, keeps the device identities and leaves the bridge Failed |
| `/api/matter/bridges/:bridgeId/actions/force-sync` | POST | Push current states to controllers. Since v2.2.0-alpha.1040, this includes unchanged states even with `autoForceSync` off. |
| `/api/matter/bridges/:bridgeId/actions/open-commissioning-window` | POST | Open pairing window for multi-fabric |
| `/api/matter/bridges/actions/start-all` | POST | Start all bridges |
| `/api/matter/bridges/actions/stop-all` | POST | Stop all bridges |
| `/api/matter/bridges/actions/restart-all` | POST | Restart all bridges |

### PUT /api/matter/bridges/priorities

Update bridge startup priorities.

**Request:**
```json
{ "updates": [{ "id": "abc123", "priority": 1 }] }
```

### POST /api/matter/bridges/:bridgeId/clone

Clone a bridge configuration with a fresh ID and an available port. Since v2.2.0-alpha.1040, the copy keeps `sessionMaxAgeHours`, `serialNumberSuffix` and `uniqueIdSuffix`.

### GET /api/matter/bridges/:bridgeId/devices

Get all Matter devices exposed by a bridge.

### GET /api/matter/next-port

Get the next available port for a new bridge.

### POST /api/matter/filter-preview

Preview which entities match a filter.

### GET /api/matter/labels

Get Home Assistant labels.

### GET /api/matter/areas

Get Home Assistant areas.

### GET /api/matter/filter-values

Get available filter values (domains, labels, areas).

---

## Home Assistant API

Base path: `/api/home-assistant`

### GET /api/home-assistant/stats

Get entity/device statistics and connection status.

### GET /api/home-assistant/entities

List entities with pagination and filtering.

**Query Parameters:**
| Parameter | Type | Default | Description |
|-----------|------|---------|-------------|
| `domain` | string | - | Filter by domain (e.g. `light`) |
| `search` | string | - | Search in entity_id and friendly_name |
| `limit` | number | 100 | Max results (1-500) |
| `offset` | number | 0 | Pagination offset |

### GET /api/home-assistant/entities/:entityId

Get a specific entity. Returns `404` if not found. The `access_token` and `entity_picture` attributes of cameras read `[redacted]`, also on the entities list and the device routes.

### GET /api/home-assistant/devices

List devices with pagination and filtering.

### GET /api/home-assistant/devices/:deviceId

Get a device with all its entities.

### GET /api/home-assistant/domains

Get all domains with entity counts.

### POST /api/home-assistant/refresh

Force refresh the HA entity registry. Bridges pick up a change it finds on the next registry refresh interval (60 s by default).

### GET /api/home-assistant/related-buttons/:entityId

Get button entities belonging to the same HA device (useful for vacuum room cleaning).

---

## Entity Mapping API

Base path: `/api/entity-mappings`

### GET /api/entity-mappings/:bridgeId

Get all entity mappings for a bridge.

### PUT /api/entity-mappings/:bridgeId/:entityId

Create or update a mapping for a specific entity.

**Request:**
```json
{
  "matterDeviceType": "DimmableLight",
  "customName": "Custom Name",
  "disabled": false
}
```

### DELETE /api/entity-mappings/:bridgeId/:entityId

Delete a specific entity mapping.

### DELETE /api/entity-mappings/:bridgeId

Delete all mappings for a bridge. Since v2.2.0-alpha.1040, this refreshes the bridge and keeps its saved device identities.

---

## Bridge Export / Import API

Base path: `/api/bridges`

### GET /api/bridges/export

Export all bridge configurations as JSON download.

### GET /api/bridges/export/:bridgeId

Export a single bridge.

### POST /api/bridges/import/preview

Preview an import without applying changes. Since v2.2.0-alpha.1040, the preview assigns stable IDs to entries in legacy exports without IDs. Pass the original export as `data` and the selected preview IDs as `options.bridgeIds` when importing. Both endpoints reject duplicate bridge IDs within one file with HTTP 400.

### POST /api/bridges/import

Import bridge configurations. Imported bridges are created and started right away; with `overwriteExisting` an existing bridge with the same id is updated in place. A port that another bridge uses moves to the next free port, and a bridge that fails validation is reported in `errors`.

**Request:**
```json
{
  "data": { },
  "options": {
    "bridgeIds": ["abc123"],
    "overwriteExisting": true
  }
}
```

---

## Backup API

Base path: `/api/backup`

Since v2.1.1, restore, restart and downloads that include the Matter identity answer 403 without a login, unless the request comes through Home Assistant ingress or from a whitelisted address.

### GET /api/backup/download

Download a backup ZIP with bridge configurations and entity mappings.

| Parameter | Type | Default | Description |
|-----------|------|---------|-------------|
| `includeIdentity` | boolean | `false` | Include Matter pairing files, plugin configuration, and app-wide data. This ZIP can contain plaintext passwords and tokens. |

### POST /api/backup/restore/preview

Preview a backup restore. Upload as `multipart/form-data` with `file` field.

### POST /api/backup/restore

Restore from a backup. Upload as `multipart/form-data` with `file` and `options` fields.
Since v2.1.0-alpha.1002, set `restoreAppData: true` in the JSON options to restore the app-wide web login, settings, lock credentials, and saved device identities. Older versions restore this data with every restore that brings back Matter identities. This can restart the app and affect bridges outside the chosen selection. The option defaults to `false` for both uploads and stored backup restores.

Since v2.2.0-alpha.1040, `includeMappings` defaults to `true` and replaces the mappings of each restored bridge, including when its backup has no mappings. Set `includeMappings` to `false` to keep existing mappings. Full backups also include external plugin settings. With `restoreAppData` enabled, HAMH applies them only to packages already installed on the destination.

### POST /api/backup/restart

Restart the application after a restore.

---

## Plugin API

Base path: `/api/plugins`

### GET /api/plugins

List installed plugin packages and active plugins per bridge.

### POST /api/plugins/install

Install a plugin from npm.

**Request:**
```json
{ "packageName": "hamh-plugin-example" }
```

### POST /api/plugins/upload

Install a plugin from an uploaded `.tgz` file. Send the raw binary as the request body with `Content-Type: application/octet-stream`.

### POST /api/plugins/install-local

Link a local plugin directory.

**Request:**
```json
{ "path": "/absolute/path/to/plugin" }
```

### POST /api/plugins/uninstall

Uninstall a plugin package.

**Request:**
```json
{ "packageName": "hamh-plugin-example" }
```

### POST /api/plugins/:bridgeId/:pluginName/enable

Enable a plugin on a bridge.

### POST /api/plugins/:bridgeId/:pluginName/disable

Disable a plugin on a bridge.

### POST /api/plugins/:bridgeId/:pluginName/reset

Reset a plugin's circuit breaker (re-enable after auto-disable from failures).

### GET /api/plugins/:bridgeId/:pluginName/config-schema

Get the JSON config schema for a plugin (if the plugin provides one).

### POST /api/plugins/:bridgeId/:pluginName/config

Update a plugin's configuration.

**Request:**
```json
{ "config": { "pollingInterval": 30000 } }
```

---

## Lock Credentials API

Base path: `/api/lock-credentials`

### GET /api/lock-credentials

Get all lock credentials: every user slot of every lock. Each entry carries `slot` (`1` is the PIN set in the web UI, `2` to `10` were set by a Matter controller) and an optional `userName`. Slots above `1`, `userName` and the `slot` query parameter exist since v2.2.0-alpha.1036.

### GET /api/lock-credentials/:entityId

Get credential for a specific lock entity. Returns `404` when the slot holds no credential.

**Query Parameters:**

| Parameter | Type | Default | Description |
|-----------|------|---------|-------------|
| `slot` | number | 1 | User slot (1-10), anything else returns `400` |

### PUT /api/lock-credentials/:entityId

Create or update a lock credential (PIN code). Always sets slot 1. Returns `400` with `PIN is already used by another user of this lock` when another slot of the lock has the same PIN.

### PATCH /api/lock-credentials/:entityId/enabled

Enable or disable a lock credential.

**Query Parameters:**

| Parameter | Type | Default | Description |
|-----------|------|---------|-------------|
| `slot` | number | 1 | User slot (1-10), anything else returns `400` |

### PATCH /api/lock-credentials/:entityId/name

Set or clear the display name of a slot without its PIN. Exists since v2.2.0-alpha.1037. The body carries `name` (at most 128 characters, empty clears it) and the `updatedAt` of the credential as last read. Returns `409` when the credential changed since then and `404` when the slot holds no credential.

**Query Parameters:**

| Parameter | Type | Default | Description |
|-----------|------|---------|-------------|
| `slot` | number | - | User slot (1-10), required, anything else returns `400` |

### DELETE /api/lock-credentials/:entityId

Delete a lock credential.

**Query Parameters:**

| Parameter | Type | Default | Description |
|-----------|------|---------|-------------|
| `slot` | number | 1 | User slot (1-10), anything else returns `400` |

---

## Logs API

Base path: `/api/logs`

### GET /api/logs

Retrieve logs with optional filtering.

| Parameter | Type | Default | Description |
|-----------|------|---------|-------------|
| `level` | string | - | Comma-separated levels (e.g. `error,warn`) |
| `search` | string | - | Search in log messages |
| `limit` | number | 100 | Max entries (1-500) |

### GET /api/logs/levels

Get count of logs by level.

### DELETE /api/logs

Clear all stored logs.

### GET /api/logs/stream

Server-Sent Events (SSE) endpoint for real-time log streaming.

```javascript
const eventSource = new EventSource('api/logs/stream');
eventSource.onmessage = (event) => {
  const log = JSON.parse(event.data);
  console.log(log);
};
```

---

## Metrics API

Base path: `/api/metrics`

### GET /api/metrics

Returns system metrics in **JSON** format (memory, bridges, HA connection status).

### GET /api/metrics/prometheus

Returns metrics in **Prometheus** text format for scraping.

```
# HELP hamh_uptime_seconds Application uptime in seconds
# TYPE hamh_uptime_seconds gauge
hamh_uptime_seconds 3600

# HELP hamh_bridges_total Total number of bridges
# TYPE hamh_bridges_total gauge
hamh_bridges_total 2

# HELP hamh_bridge_status Bridge status (1=running, 0=not running)
# TYPE hamh_bridge_status gauge
hamh_bridge_status{bridge_id="abc123",bridge_name="My_Bridge"} 1
```

---

## System API

Base path: `/api/system`

### GET /api/system/info

Returns system information (hostname, platform, memory, network interfaces, storage).

---

## WebSocket API

**Endpoint:** `ws://<host>:<port>/api/ws`

Real-time updates for bridge status and diagnostics.

### Client → Server Messages

| Type | Description |
|------|-------------|
| `ping` | Client ping; server responds with `pong` |
| `subscribe_diagnostics` | Subscribe to live diagnostic events |
| `unsubscribe_diagnostics` | Unsubscribe from diagnostics |

### Server → Client Messages

| Type | Description |
|------|-------------|
| `bridges_update` | All bridges have been updated (sent on connect + on change) |
| `bridge_update` | Single bridge updated; includes `bridgeId` field |
| `diagnostic_event` | Live diagnostic event (requires subscription) |
| `diagnostic_snapshot` | Initial snapshot sent after subscribing to diagnostics |
| `ping` | Server keepalive (every 30s) |
| `pong` | Response to client ping |

### Example

```javascript
const ws = new WebSocket('ws://localhost:8482/api/ws');

ws.onmessage = (event) => {
  const message = JSON.parse(event.data);
  switch (message.type) {
    case 'bridges_update':
      console.log('All bridges:', message.data);
      break;
    case 'bridge_update':
      console.log(`Bridge ${message.bridgeId}:`, message.data);
      break;
    case 'ping':
      ws.send(JSON.stringify({ type: 'pong' }));
      break;
  }
};

// Subscribe to live diagnostics
ws.send(JSON.stringify({ type: 'subscribe_diagnostics' }));
```

---

## Error Responses

All endpoints return errors as:
```json
{ "error": "Error message description" }
```

Common status codes: `400` Bad Request, `404` Not Found, `500` Internal Server Error, `503` Service Unavailable.
