import type {
  LockCredentialRequest,
  LockCredentialsResponse,
  SanitizedLockCredential,
} from "@home-assistant-matter-hub/common";
import { assertOk, parseJsonResponse } from "./fetch-utils.js";

export async function fetchLockCredentials(): Promise<LockCredentialsResponse> {
  const response = await fetch("api/lock-credentials");
  await assertOk(response, "Failed to fetch lock credentials");
  const { credentials, names } =
    await parseJsonResponse<LockCredentialsResponse>(response);
  // an older backend sends no slot, it only knows slot 1
  return {
    credentials: credentials.map((c) => ({ ...c, slot: c.slot ?? 1 })),
    names,
  };
}

export async function updateLockCredential(
  entityId: string,
  config: LockCredentialRequest,
): Promise<SanitizedLockCredential> {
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
  credential: SanitizedLockCredential,
  name: string,
): Promise<SanitizedLockCredential> {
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
): Promise<SanitizedLockCredential> {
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
