import {
  deviceDisplayName,
  type EndpointData,
  type HomeAssistantDeviceRegistry,
} from "@home-assistant-matter-hub/common";
import type { SxProps, Theme } from "@mui/material/styles";
import Typography from "@mui/material/Typography";

export interface EndpointNameProps {
  endpoint: EndpointData;
}

export const EndpointName = ({ endpoint }: EndpointNameProps) => {
  return getEndpointDisplayName(endpoint);
};

export function getEndpointName(state: object): string | undefined {
  if ("basicInformation" in state) {
    const basicInformation = state.basicInformation as { nodeLabel: string };
    return basicInformation.nodeLabel;
  }
  if ("bridgedDeviceBasicInformation" in state) {
    const basicInformation = state.bridgedDeviceBasicInformation as {
      nodeLabel: string;
    };
    return basicInformation.nodeLabel;
  }
  return undefined;
}

interface EntityState {
  homeAssistantEntity?: {
    entity?: {
      entity_id?: string;
      deviceRegistry?: HomeAssistantDeviceRegistry;
      state?: { attributes?: { friendly_name?: string } };
    };
  };
}

const haEntityOf = (endpoint: EndpointData) =>
  (endpoint.state as EntityState).homeAssistantEntity;

export function getEndpointEntityId(
  endpoint: EndpointData,
): string | undefined {
  return haEntityOf(endpoint)?.entity?.entity_id;
}

export function getEndpointDeviceName(
  endpoint: EndpointData,
): string | undefined {
  return deviceDisplayName(haEntityOf(endpoint)?.entity?.deviceRegistry);
}

// The backend names an entity for the UI (#580), endpoints without an entity
// of their own keep their Matter label
export function getEndpointDisplayName(endpoint: EndpointData): string {
  return (
    endpoint.entityName || getEndpointName(endpoint.state) || endpoint.id.local
  );
}

export function endpointMatchesSearch(
  endpoint: EndpointData,
  search: string,
  ...extra: string[]
): boolean {
  const term = search.toLowerCase();
  const entity = haEntityOf(endpoint)?.entity;
  return [
    getEndpointDisplayName(endpoint),
    // the name the controller shows
    getEndpointName(endpoint.state),
    entity?.entity_id,
    entity?.state?.attributes?.friendly_name,
    getEndpointDeviceName(endpoint),
    endpoint.areaName,
    endpoint.type.name,
    ...extra,
  ].some((value) => value?.toLowerCase().includes(term));
}

/** "Name (entity_id)", or the bare entity_id when HA has no name. */
export function entityLabel(entityId: string, name?: string): string {
  return name && name !== entityId ? `${name} (${entityId})` : entityId;
}

// "Device · Area", the device left out when it repeats the title
export function entityContext(
  title: string | undefined,
  deviceName?: string,
  areaName?: string,
): string | undefined {
  const parts = [deviceName !== title ? deviceName : undefined, areaName];
  const text = parts.filter(Boolean).join(" · ");
  return text || undefined;
}

export interface EntityContextProps {
  name?: string;
  deviceName?: string;
  areaName?: string;
  sx?: SxProps<Theme>;
}

export const EntityContext = ({
  name,
  deviceName,
  areaName,
  sx,
}: EntityContextProps) => {
  const text = entityContext(name, deviceName, areaName);
  if (!text) return null;
  return (
    <Typography
      variant="caption"
      color="text.secondary"
      display="block"
      noWrap
      title={text}
      sx={sx}
    >
      {text}
    </Typography>
  );
};
