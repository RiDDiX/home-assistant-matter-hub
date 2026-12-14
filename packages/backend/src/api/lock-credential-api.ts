import type {
  LockCredential,
  LockCredentialRequest,
  LockCredentialsResponse,
  SanitizedLockCredential,
} from "@home-assistant-matter-hub/common";
import { type Request, type Response, Router } from "express";
import { effectivePinCodeLengths } from "../matter/behaviors/lock-server.js";
import {
  type LockCredentialStorage,
  MAX_PIN_SLOTS,
} from "../services/storage/lock-credential-storage.js";

type PinLengthMapping = Parameters<typeof effectivePinCodeLengths>[0];

// The PIN is stored once per entity, so it has to fit the bounds every bridge
// mapping of that entity advertises (#418).
function pinLengthsOf(mappings: PinLengthMapping[]) {
  const all = (mappings.length > 0 ? mappings : [undefined]).map(
    effectivePinCodeLengths,
  );
  return {
    min: Math.max(...all.map((l) => l.min)),
    max: Math.min(...all.map((l) => l.max)),
  };
}

// Optional ?slot=, slot 1 when left out, undefined when it is not 1..10.
function slotOf(query: Request["query"]): number | undefined {
  if (query.slot === undefined) return 1;
  const slot = Number(query.slot);
  return typeof query.slot === "string" &&
    /^\d+$/.test(query.slot) &&
    slot >= 1 &&
    slot <= MAX_PIN_SLOTS
    ? slot
    : undefined;
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: names must not carry control chars
const CONTROL_CHARS = /[\x00-\x1f\x7f]/;

function isValidName(name: unknown): name is string {
  return (
    typeof name === "string" &&
    name.trim().length <= 128 &&
    !CONTROL_CHARS.test(name)
  );
}

/**
 * Sanitize credential for API response - never expose PIN hash/salt
 */
function sanitizeCredential(
  credential: LockCredential,
): SanitizedLockCredential {
  return {
    entityId: credential.entityId,
    slot: credential.slot ?? 1,
    name: credential.name,
    userName: credential.userName,
    enabled: credential.enabled,
    createdAt: credential.createdAt,
    updatedAt: credential.updatedAt,
    // Indicate PIN is set without exposing hash
    hasPinCode: !!credential.pinCodeHash,
  };
}

export function lockCredentialApi(
  lockCredentialStorage: LockCredentialStorage,
  mappingsOf: (entityId: string) => PinLengthMapping[] = () => [],
): Router {
  const router = Router();

  // Get all lock credentials
  router.get(
    "/",
    async (_req: Request, res: Response<LockCredentialsResponse>) => {
      const credentials = lockCredentialStorage
        .getAllCredentials()
        .sort(
          (left, right) =>
            left.entityId.localeCompare(right.entityId) ||
            (left.slot ?? 1) - (right.slot ?? 1),
        );
      // Sanitize credentials - never expose PIN hash/salt
      const sanitizedCredentials = credentials.map(sanitizeCredential);
      res.json({ credentials: sanitizedCredentials });
    },
  );

  // Get a specific lock credential
  router.get(
    "/:entityId",
    async (
      req: Request<{ entityId: string }>,
      res: Response<ReturnType<typeof sanitizeCredential> | { error: string }>,
    ) => {
      const { entityId } = req.params;
      const decodedEntityId = decodeURIComponent(entityId);
      const slot = slotOf(req.query);
      if (slot === undefined) {
        res.status(400).json({ error: "slot must be 1 to 10" });
        return;
      }
      const credential = lockCredentialStorage.getCredential(
        decodedEntityId,
        slot,
      );

      if (!credential) {
        res.status(404).json({ error: "Credential not found" });
        return;
      }

      res.json(sanitizeCredential(credential));
    },
  );

  // Create or update a lock credential
  router.put(
    "/:entityId",
    async (
      req: Request<{ entityId: string }, unknown, LockCredentialRequest>,
      res: Response<ReturnType<typeof sanitizeCredential> | { error: string }>,
    ) => {
      const { entityId } = req.params;
      const decodedEntityId = decodeURIComponent(entityId);
      const { pinCode, name, enabled } = req.body;

      if (typeof pinCode !== "string" || !/^\d+$/.test(pinCode)) {
        res.status(400).json({ error: "PIN code must contain only digits" });
        return;
      }

      const { min, max } = pinLengthsOf(mappingsOf(decodedEntityId));
      if (min > max) {
        res.status(400).json({
          error:
            "The PIN length settings of this lock's bridges do not overlap",
        });
        return;
      }
      if (pinCode.length < min || pinCode.length > max) {
        res
          .status(400)
          .json({ error: `PIN code must be between ${min} and ${max} digits` });
        return;
      }

      if (enabled !== undefined && typeof enabled !== "boolean") {
        res.status(400).json({ error: "enabled must be a boolean" });
        return;
      }

      if (name !== undefined && !isValidName(name)) {
        res.status(400).json({
          error: "name must be text of at most 128 characters",
        });
        return;
      }

      const credential = await lockCredentialStorage.exclusive(
        decodedEntityId,
        async () => {
          const used = await lockCredentialStorage.matchingSlots(
            decodedEntityId,
            pinCode,
          );
          if (used.some((slot) => slot !== 1)) {
            return undefined;
          }
          return lockCredentialStorage.setCredential({
            entityId: decodedEntityId,
            pinCode,
            name,
            enabled,
          });
        },
      );
      if (!credential) {
        res
          .status(400)
          .json({ error: "PIN is already used by another user of this lock" });
        return;
      }

      res.json(sanitizeCredential(credential));
    },
  );

  // Toggle enabled status without changing PIN
  router.patch(
    "/:entityId/enabled",
    async (
      req: Request<{ entityId: string }, unknown, { enabled: boolean }>,
      res: Response<ReturnType<typeof sanitizeCredential> | { error: string }>,
    ) => {
      const { entityId } = req.params;
      const decodedEntityId = decodeURIComponent(entityId);
      const enabled = req.body?.enabled;
      if (typeof enabled !== "boolean") {
        res.status(400).json({ error: "enabled must be a boolean" });
        return;
      }
      const slot = slotOf(req.query);
      if (slot === undefined) {
        res.status(400).json({ error: "slot must be 1 to 10" });
        return;
      }

      const credential = await lockCredentialStorage.exclusive(
        decodedEntityId,
        () =>
          lockCredentialStorage.toggleEnabled(decodedEntityId, enabled, slot),
      );

      if (!credential) {
        res.status(404).json({ error: "Credential not found" });
        return;
      }

      res.json(sanitizeCredential(credential));
    },
  );

  // Rename any slot without requiring or reprogramming its PIN.
  router.patch(
    "/:entityId/name",
    async (
      req: Request<
        { entityId: string },
        unknown,
        { name: string; updatedAt: number }
      >,
      res: Response<ReturnType<typeof sanitizeCredential> | { error: string }>,
    ) => {
      const slot = slotOf(req.query);
      const { name, updatedAt } = req.body ?? {};
      if (
        req.query.slot === undefined ||
        slot === undefined ||
        !isValidName(name) ||
        !Number.isSafeInteger(updatedAt) ||
        updatedAt < 0
      ) {
        res.status(400).json({ error: "Invalid slot, name, or revision" });
        return;
      }
      const credential = await lockCredentialStorage.renameCredential(
        req.params.entityId,
        slot,
        name,
        updatedAt,
      );
      if (credential === "stale") {
        res.status(409).json({
          error: "The credential changed. Refresh before renaming it.",
        });
        return;
      }
      if (!credential) {
        res.status(404).json({ error: "Credential not found" });
        return;
      }
      res.json(sanitizeCredential(credential));
    },
  );

  // Delete a lock credential
  router.delete(
    "/:entityId",
    async (
      req: Request<{ entityId: string }>,
      res: Response<{ success: boolean } | { error: string }>,
    ) => {
      const { entityId } = req.params;
      const decodedEntityId = decodeURIComponent(entityId);
      const slot = slotOf(req.query);
      if (slot === undefined) {
        res.status(400).json({ error: "slot must be 1 to 10" });
        return;
      }
      await lockCredentialStorage.exclusive(decodedEntityId, () =>
        lockCredentialStorage.deleteCredential(decodedEntityId, slot),
      );
      res.json({ success: true });
    },
  );

  return router;
}
