import type { EntityCheckResponse } from "@home-assistant-matter-hub/common";
import { assertOk, parseJsonResponse } from "./fetch-utils.js";

/** Undefined when Home Assistant does not know the entity. */
export async function fetchEntityCheck(
  entityId: string,
): Promise<EntityCheckResponse | undefined> {
  const res = await fetch(
    `api/matter/entity-check/${encodeURIComponent(entityId)}`,
  );
  if (res.status === 404) return undefined;
  await assertOk(res, "Failed to check the entity");
  return parseJsonResponse(res);
}
