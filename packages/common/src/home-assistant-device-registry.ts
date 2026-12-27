export interface HomeAssistantDeviceRegistry {
  area_id?: unknown;
  config_entries?: unknown;
  configuration_url?: unknown;
  connections?: unknown;
  default_manufacturer?: string;
  default_model?: string;
  default_name?: string;
  entry_type?: unknown;
  hw_version?: string;
  id: string;
  identifiers?: unknown;
  name?: string;
  name_by_user?: string;
  manufacturer?: string;
  model?: string;
  model_id?: string;
  serial_number?: string;
  suggested_area?: unknown;
  sw_version?: string;
  via_device?: unknown;
  labels?: string[];
}

// The name HA shows for a device, a user rename first
export function deviceDisplayName(
  device: HomeAssistantDeviceRegistry | undefined,
): string | undefined {
  return device?.name_by_user || device?.name || undefined;
}
