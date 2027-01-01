import type { EntityNames } from "./bridge-data.js";
import type { HomeAssistantMatcher } from "./home-assistant-filter.js";

/** Whether a bridge exposes an entity, or what keeps it out. */
export type EntityCheckReason =
  | "exposed"
  | "bridge_not_running"
  | "disabled_in_ha"
  | "hidden_in_ha"
  | "not_included"
  | "excluded"
  | "mapping_disabled"
  | "grouped"
  | "failed"
  | "unsupported"
  | "server_mode_occupied"
  | "unknown";

export interface EntityCheckVerdict {
  reason: EntityCheckReason;
  /** The exclude rule that removed it (excluded). */
  rule?: HomeAssistantMatcher;
  /** The failure text (failed). */
  detail?: string;
  /** The device it is part of (grouped, missing when none shows it) or the one the node serves (server_mode_occupied). */
  device?: EntityNames & { entityId: string };
}

export interface EntityCheckRow extends EntityCheckVerdict {
  bridgeId: string;
  bridgeName: string;
}

/** Response of GET /api/matter/entity-check/:entityId */
export interface EntityCheckResponse extends EntityNames {
  entityId: string;
  bridges: EntityCheckRow[];
}
