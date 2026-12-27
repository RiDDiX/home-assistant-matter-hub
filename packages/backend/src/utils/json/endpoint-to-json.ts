import type {
  EndpointData,
  EntityNames,
} from "@home-assistant-matter-hub/common";
import type { Endpoint } from "@matter/main";
import { VacuumAreaSwitchEndpoint } from "../../matter/endpoints/legacy/vacuum/vacuum-area-switch.js";

// plugin objects land in behavior state, never echo their credentials
// entity_picture is a proxy URL with the access token in its query
const SECRET_KEY = /token|secret|password|entity_picture/i;

export function safeClone(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "bigint") return Number(value);
  if (typeof value !== "object") return value;
  // past the limit a raw object would go out unredacted
  if (depth > 20) return "[truncated]";
  if (Array.isArray(value)) {
    return value.map((item) => {
      try {
        return safeClone(item, depth + 1);
      } catch {
        return null;
      }
    });
  }
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>)) {
    if (SECRET_KEY.test(key)) {
      result[key] = "[redacted]";
      continue;
    }
    try {
      result[key] = safeClone(
        (value as Record<string, unknown>)[key],
        depth + 1,
      );
    } catch {
      // Property getter threw (e.g. disposed Matter.js container)
    }
  }
  return result;
}

// device identity the UI never reads, kept out of the devices API
const HIDDEN_DEVICE_KEYS = [
  "connections",
  "identifiers",
  "configuration_url",
  "serial_number",
];

interface ClonedEntityState {
  homeAssistantEntity?: {
    entity?: { entity_id?: string; deviceRegistry?: Record<string, unknown> };
  };
}

export function endpointToJson(
  endpoint: Endpoint,
  parentId?: string,
  namesOf?: (entityId: string) => EntityNames,
): EndpointData {
  const globalId = [parentId, endpoint.id].filter((i) => !!i).join(".");
  // the clone is ours, the live endpoint state stays untouched
  const state = safeClone(endpoint.state) as ClonedEntityState;
  const entity = state.homeAssistantEntity?.entity;
  const deviceRegistry = entity?.deviceRegistry;
  if (deviceRegistry) {
    for (const key of HIDDEN_DEVICE_KEYS) delete deviceRegistry[key];
  }
  // a room switch carries its vacuum's entity, it keeps its own label
  const names =
    entity?.entity_id && !(endpoint instanceof VacuumAreaSwitchEndpoint)
      ? namesOf?.(entity.entity_id)
      : undefined;
  return {
    id: {
      global: globalId,
      local: endpoint.id,
    },
    type: {
      name: endpoint.type.name,
      id: `0x${endpoint.type.deviceType.toString(16).padStart(4, "0")}`,
    },
    endpoint: endpoint.number,
    state,
    parts: endpoint.parts.map((p) => endpointToJson(p, globalId, namesOf)),
    ...(names?.areaName ? { areaName: names.areaName } : {}),
    ...(names?.name ? { entityName: names.name } : {}),
  };
}
