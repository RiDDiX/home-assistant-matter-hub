import {
  type BridgeFeatureFlags,
  deviceDisplayName,
  type HomeAssistantDeviceRegistry,
  type HomeAssistantEntityRegistry,
} from "@home-assistant-matter-hub/common";
import { trimToLength } from "./trim-to-length.js";

// The one nodeLabel chain for bridge and server mode (#276, #555)
export function resolveNodeLabel(
  customName: string | undefined,
  registry: HomeAssistantEntityRegistry | undefined,
  friendlyName: string | undefined,
  entityId: string,
  featureFlags: BridgeFeatureFlags | undefined,
): string {
  const alias = featureFlags?.preferEntityAlias
    ? entityAlias(registry)
    : undefined;
  const registryNames = featureFlags?.preferEntityRegistryName
    ? [registry?.name, registry?.original_name]
    : [];
  // HA plans to drop friendly_name, registry names then beat the entity id
  for (const name of [
    customName,
    alias,
    ...registryNames,
    friendlyName,
    registry?.name,
    registry?.original_name,
  ]) {
    const label = trimToLength(name, 32, "...");
    if (label) return label;
  }
  return trimToLength(entityId, 32, "...") ?? entityId;
}

function entityAlias(registry: HomeAssistantEntityRegistry | undefined) {
  return registry?.aliases?.find(
    (a) => typeof a === "string" && a.trim() !== "",
  );
}

// The name the web UI shows (#580), never sent over Matter: nodeLabel keeps
// its chain above, a different label would rename paired devices. HA sends
// a missing entity name as null, with has_entity_name that entity is its
// device's main feature and HA names it after the device.
export function resolveDisplayName(
  customName: string | undefined,
  registry: HomeAssistantEntityRegistry | undefined,
  device: HomeAssistantDeviceRegistry | undefined,
  friendlyName: string | undefined,
  featureFlags: BridgeFeatureFlags | undefined,
): string | undefined {
  const ownName = [registry?.name, registry?.original_name];
  const mainFeature =
    registry?.has_entity_name === true && !ownName.some((n) => n?.trim());
  for (const name of [
    customName,
    featureFlags?.preferEntityAlias ? entityAlias(registry) : undefined,
    ...ownName,
    mainFeature ? deviceDisplayName(device) : undefined,
    friendlyName,
  ]) {
    if (name?.trim()) return name;
  }
  return undefined;
}
