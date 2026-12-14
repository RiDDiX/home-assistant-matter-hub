import type { LockCredentialRequest } from "@home-assistant-matter-hub/common";
import { assertOk, parseJsonResponse } from "./fetch-utils.js";

/**
 * Sanitized credential returned from API (PIN is never exposed)
 */
export interface SanitizedCredential {
  entityId: string;
  slot: number;
  name?: string;
  userName?: string;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
  hasPinCode: boolean;
}

export async function fetchLockCredentials(): Promise<{
  credentials: SanitizedCredential[];
}> {
  const response = await fetch("api/lock-credentials");
  await assertOk(response, "Failed to fetch lock credentials");
  const { credentials } = await parseJsonResponse<{
    credentials: SanitizedCredential[];
  }>(response);
  // an older backend sends no slot, it only knows slot 1
  return {
    credentials: credentials.map((c) => ({ ...c, slot: c.slot ?? 1 })),
  };
}

export async function updateLockCredential(
  entityId: string,
  config: LockCredentialRequest,
): Promise<SanitizedCredential> {
  const response = await fetch(
    `api/lock-credentials/${encodeURIComponent(entityId)}`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(config),
    },
  );
  await assertOk(response, "Failed to update lock credential");
  return parseJsonResponse(response);
}

export async function renameLockCredential(
  credential: SanitizedCredential,
  name: string,
): Promise<SanitizedCredential> {
  const response = await fetch(
    `api/lock-credentials/${encodeURIComponent(credential.entityId)}/name?slot=${credential.slot}`,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, updatedAt: credential.updatedAt }),
    },
  );
  await assertOk(response, "Failed to rename lock credential");
  return parseJsonResponse(response);
}

export async function toggleLockCredentialEnabled(
  entityId: string,
  enabled: boolean,
  slot = 1,
): Promise<SanitizedCredential> {
  const response = await fetch(
    `api/lock-credentials/${encodeURIComponent(entityId)}/enabled${slot > 1 ? `?slot=${slot}` : ""}`,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled }),
    },
  );
  await assertOk(response, "Failed to toggle credential");
  return parseJsonResponse(response);
}

export async function deleteLockCredential(
  entityId: string,
  slot = 1,
): Promise<void> {
  const response = await fetch(
    `api/lock-credentials/${encodeURIComponent(entityId)}${slot > 1 ? `?slot=${slot}` : ""}`,
    { method: "DELETE" },
  );
  await assertOk(response, "Failed to delete lock credential");
}
