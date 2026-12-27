import type {
  EntityMappingConfig,
  EntityNames,
  LockCredential,
  LockCredentialRequest,
  LockCredentialsResponse,
  SanitizedLockCredential,
} from "@home-assistant-matter-hub/common";
import { Logger } from "@matter/general";
import { type Request, type Response, Router } from "express";
import {
  buildUsercodeClearAction,
  buildUsercodeSetAction,
  effectivePinCodeLengths,
  SUPPORTED_SLOT,
  type UsercodePassthrough,
  usercodePassthroughFrom,
} from "../matter/behaviors/lock-server.js";
import type { HomeAssistantActions } from "../services/home-assistant/home-assistant-actions.js";
import {
  type LockCredentialStorage,
  MAX_PIN_SLOTS,
  pinStartsEnabled,
} from "../services/storage/lock-credential-storage.js";

const logger = Logger.get("LockCredentialApi");

type LockMapping = Partial<EntityMappingConfig>;

const KEYPAD_TOGGLE_ERROR =
  "This lock's PIN is programmed on its keypad and cannot be switched off. Delete it instead.";
const KEYPAD_DISABLED_USER_ERROR =
  "A switched off PIN cannot be programmed on this lock's keypad. Switch the user on first, then set the PIN.";
const KEYPAD_OVERWRITTEN_ERROR =
  "Home Assistant could not program the PIN on every keypad of this lock. The keypads written before the failure no longer hold the old PIN. Set the PIN again.";

// The PIN is stored once per entity, so it has to fit the bounds every bridge
// mapping of that entity advertises (#418).
function pinLengthsOf(mappings: LockMapping[]) {
  const all = (mappings.length > 0 ? mappings : [undefined]).map(
    effectivePinCodeLengths,
  );
  return {
    min: Math.max(...all.map((l) => l.min)),
    max: Math.min(...all.map((l) => l.max)),
  };
}

// Several bridges can map one lock, each keypad slot is programmed once.
function keypadsOf(
  mappings: LockMapping[],
  entityId: string,
  actions: HomeAssistantActions,
): UsercodePassthrough[] {
  const all = mappings.flatMap(
    (mapping) => usercodePassthroughFrom(mapping, entityId, actions) ?? [],
  );
  return all.filter(
    (keypad, index) =>
      all.findIndex(
        (other) =>
          other.service === keypad.service && other.slot === keypad.slot,
      ) === index,
  );
}

// Throws after the first slot that could not be cleared.
async function clearKeypads(entityId: string, keypads: UsercodePassthrough[]) {
  for (const keypad of keypads) {
    try {
      await keypad.program(
        buildUsercodeClearAction(keypad.service, keypad.slot),
      );
    } catch (error) {
      logger.warn(
        `Clearing the PIN on ${entityId} through ${keypad.service} slot ${keypad.slot} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw error;
    }
  }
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
  actions: HomeAssistantActions,
  mappingsOf: (entityId: string) => LockMapping[] = () => [],
  namesOf: (entityId: string) => EntityNames = () => ({}),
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
      const names = Object.fromEntries(
        [...new Set(credentials.map((c) => c.entityId))].map((id) => [
          id,
          namesOf(id),
        ]),
      );
      res.json({ credentials: sanitizedCredentials, names });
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
      const { pinCode, name, enabled } = req.body ?? {};

      if (typeof pinCode !== "string" || !/^\d+$/.test(pinCode)) {
        res.status(400).json({ error: "PIN code must contain only digits" });
        return;
      }

      const mappings = mappingsOf(decodedEntityId);
      const { min, max } = pinLengthsOf(mappings);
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

      const keypads = keypadsOf(mappings, decodedEntityId, actions);
      const credential = await lockCredentialStorage.exclusive(
        decodedEntityId,
        async () => {
          const used = await lockCredentialStorage.matchingSlots(
            decodedEntityId,
            pinCode,
          );
          if (used.some((slot) => slot !== 1)) {
            return "duplicate";
          }
          if (
            keypads.length > 0 &&
            !(
              enabled ??
              pinStartsEnabled(
                lockCredentialStorage.getCredential(decodedEntityId),
              )
            )
          ) {
            return "disabled";
          }
          // Keypad first, so a code the lock refused is never stored.
          const programmed: UsercodePassthrough[] = [];
          for (const keypad of keypads) {
            try {
              await keypad.program(
                buildUsercodeSetAction(keypad.service, keypad.slot, pinCode),
              );
              programmed.push(keypad);
            } catch {
              // Home Assistant's error text may echo the service data, the PIN.
              logger.warn(
                `Programming the PIN on ${decodedEntityId} through ${keypad.service} slot ${keypad.slot} failed, credential not stored`,
              );
              // Take back only the new codes, the failed slot may hold the old one.
              for (const done of programmed) {
                await clearKeypads(decodedEntityId, [done]).catch(() => {});
              }
              return programmed.length > 0 &&
                lockCredentialStorage.getCredential(decodedEntityId)
                  ?.pinCodeHash
                ? "overwritten"
                : "failed";
            }
          }
          return lockCredentialStorage.setCredential({
            entityId: decodedEntityId,
            pinCode,
            name,
            enabled,
          });
        },
      );
      if (credential === "duplicate") {
        res
          .status(400)
          .json({ error: "PIN is already used by another user of this lock" });
        return;
      }
      if (credential === "disabled") {
        res.status(409).json({ error: KEYPAD_DISABLED_USER_ERROR });
        return;
      }
      if (credential === "overwritten") {
        res.status(502).json({ error: KEYPAD_OVERWRITTEN_ERROR });
        return;
      }
      if (credential === "failed") {
        res.status(502).json({
          error: "Home Assistant could not program the PIN on the lock",
        });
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
      // Only hashes are kept, so a disabled keypad code could not come back.
      if (
        !enabled &&
        slot <= SUPPORTED_SLOT &&
        keypadsOf(mappingsOf(decodedEntityId), decodedEntityId, actions)
          .length > 0
      ) {
        res.status(409).json({ error: KEYPAD_TOGGLE_ERROR });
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
      const keypads =
        slot <= SUPPORTED_SLOT
          ? keypadsOf(mappingsOf(decodedEntityId), decodedEntityId, actions)
          : [];
      const cleared = await lockCredentialStorage.exclusive(
        decodedEntityId,
        async () => {
          // Keypad first, a code it kept would still open the door.
          if (
            keypads.length > 0 &&
            lockCredentialStorage.getCredential(decodedEntityId, slot)
              ?.pinCodeHash
          ) {
            try {
              await clearKeypads(decodedEntityId, keypads);
            } catch {
              return false;
            }
          }
          await lockCredentialStorage.deleteCredential(decodedEntityId, slot);
          return true;
        },
      );
      if (!cleared) {
        res.status(502).json({
          error: "Home Assistant could not clear the PIN on the lock",
        });
        return;
      }
      res.json({ success: true });
    },
  );

  return router;
}
