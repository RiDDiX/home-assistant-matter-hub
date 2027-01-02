import { pbkdf2, randomBytes, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type {
  LockCredential,
  LockCredentialLegacy,
  LockCredentialRequest,
} from "@home-assistant-matter-hub/common";
import { Logger, Observable } from "@matter/general";
import type { StorageContext, SupportedStorageTypes } from "@matter/main";
import { groupBy, orderBy, uniqBy } from "lodash-es";
import { Service } from "../../core/ioc/service.js";
import type { AppStorage } from "./app-storage.js";

type StorageObjectType = { [key: string]: SupportedStorageTypes };

interface StoredCredentials {
  version: number;
  credentials: LockCredential[];
}

// Version 1: Plain text PIN (legacy)
// Version 2: Hashed PIN with PBKDF2
// Version 3: Multiple slots per lock; an omitted slot means slot 1
const CURRENT_VERSION = 3;

export const MAX_PIN_SLOTS = 10;

// registryKey of PINs that belong to no known lock: the copy that a rename leaves
// behind, or an entity_id that was never in the registry. A PIN without any was
// stored since the last registry load.
const LEFTOVER = "";

// PBKDF2 configuration for PIN hashing
const HASH_ITERATIONS = 100000;
const HASH_KEY_LENGTH = 64;
const HASH_ALGORITHM = "sha512";
const SALT_LENGTH = 32;

// pbkdf2Sync blocks the event loop for the whole derivation, and 100k sha512
// rounds are tens of milliseconds on a server and hundreds on a Pi. Every
// bridge, all Matter traffic, mDNS and the Home Assistant websocket sit in that
// stall, so the hashing runs on the thread pool instead.
const pbkdf2Async = promisify(pbkdf2);

const logger = Logger.get("LockCredentialStorage");

function isHashedCredential(value: unknown): value is LockCredential {
  const c = value as LockCredential | undefined;
  return (
    typeof c?.entityId === "string" &&
    typeof c.pinCodeHash === "string" &&
    typeof c.pinCodeSalt === "string"
  );
}

// A new PIN keeps the switch of the PIN it replaces, else only a disable stops it.
export function pinStartsEnabled(
  existing: LockCredential | undefined,
): boolean {
  return existing?.pinCodeHash ? existing.enabled : !existing?.disabled;
}

function isBadIndex(value: unknown): boolean {
  return (
    value !== undefined &&
    !(
      Number.isInteger(value) &&
      Number(value) >= 1 &&
      Number(value) <= MAX_PIN_SLOTS
    )
  );
}

export class LockCredentialStorage extends Service {
  private storage!: StorageContext;
  private credentials = new Map<string, LockCredential>();
  private tails = new Map<string, Promise<unknown>>();
  private writes: Promise<unknown> = Promise.resolve();
  private registryKeys: ReadonlyMap<string, string> = new Map();

  private key(entityId: string, slot = 1): string {
    return slot === 1 ? entityId : `${entityId}:${slot}`;
  }

  getSlots(entityId: string): number[] {
    return this.getAllCredentials()
      .filter((credential) => credential.entityId === entityId)
      .map((credential) => credential.slot ?? 1)
      .sort((left, right) => left - right);
  }

  /**
   * Runs fn after every earlier fn of the same entity settled, so a read,
   * hash and write sequence cannot interleave with another one.
   */
  exclusive<T>(entityId: string, fn: () => Promise<T>): Promise<T> {
    const run = (this.tails.get(entityId) ?? Promise.resolve()).then(fn);
    this.tails.set(
      entityId,
      run.catch(() => {}),
    );
    return run;
  }

  /**
   * Emits the entity whose credential changed. The DoorLock behaviors advertise
   * requirePinForRemoteOperation from this storage, and without a signal that
   * attribute only refreshed on the next Home Assistant state change.
   */
  readonly changed = Observable<[entityId: string]>();

  constructor(private readonly appStorage: AppStorage) {
    super("LockCredentialStorage");
  }

  protected override async initialize() {
    this.storage = this.appStorage.createContext("lock-credentials");
    await this.load();
  }

  private async load(): Promise<void> {
    const stored = await this.storage.get<StorageObjectType>("data", {
      version: CURRENT_VERSION,
      credentials: [],
    } as unknown as StorageObjectType);

    if (!stored || Object.keys(stored).length === 0) {
      return;
    }

    const data = stored as unknown as StoredCredentials;
    if (!Array.isArray(data.credentials)) {
      logger.warn("Credential file carries no credential list, ignoring it");
      return;
    }

    if (data.version === 1) {
      await this.migrate(data);
      return;
    }

    if (data.version !== 2 && data.version !== CURRENT_VERSION) {
      // A file written by a newer build. Taking the records we do understand
      // keeps the PINs alive, starting empty would let the next write persist
      // an empty set over them.
      logger.warn(
        `Credential file has unsupported version ${data.version}, reading the records that look readable`,
      );
    }

    for (const credential of data.credentials) {
      if (!isHashedCredential(credential)) {
        logger.warn("Skipping a credential record that is not readable");
        continue;
      }
      if (
        isBadIndex(credential.slot) ||
        isBadIndex(credential.credentialIndex)
      ) {
        logger.warn("Skipping a credential record with an invalid slot");
        continue;
      }
      this.credentials.set(
        this.key(credential.entityId, credential.slot),
        credential,
      );
    }
  }

  private async migrate(data: StoredCredentials): Promise<void> {
    // Migrate from v1 (plain text PIN) to v2 (hashed PIN)
    for (const record of data.credentials as unknown as LockCredentialLegacy[]) {
      // A half migrated file carries both shapes. Keep what is already hashed,
      // hashing an absent pinCode used to abort startup.
      if (isHashedCredential(record)) {
        this.credentials.set(record.entityId, record);
        continue;
      }
      if (typeof record?.entityId !== "string" || !record.pinCode) {
        logger.warn("Skipping a legacy credential record without a PIN");
        continue;
      }
      const salt = randomBytes(SALT_LENGTH).toString("hex");
      const hash = await this.hashPin(record.pinCode, salt);

      const credential: LockCredential = {
        entityId: record.entityId,
        pinCodeHash: hash,
        pinCodeSalt: salt,
        name: record.name,
        enabled: record.enabled,
        createdAt: record.createdAt,
        updatedAt: Date.now(),
      };
      this.credentials.set(
        this.key(credential.entityId, credential.slot),
        credential,
      );
    }
    await this.write(this.credentials);
  }

  // Locks save in parallel, so writes queue and snapshot when they run.
  private async save(
    entityId: string,
    slot: number,
    credential?: LockCredential,
  ): Promise<void> {
    const run = this.writes.then(async () => {
      const next = new Map(this.credentials);
      const key = this.key(entityId, slot);
      if (credential) {
        // Not the one in credential, the lock may have moved since it was read.
        // A leftover stays one when it is edited, only a new PIN has no key.
        const registryKey =
          this.registryKeys.get(entityId) ??
          this.storedRegistryKey(entityId) ??
          (credential.registryKey === undefined ? undefined : LEFTOVER);
        next.set(key, { ...credential, registryKey });
      } else if (!next.delete(key)) return;
      await this.write(next);
      this.credentials = next;
      this.changed.emit(entityId);
    });
    this.writes = run.catch(() => {});
    return run;
  }

  // A slot an older version wrote has no key, another slot of the lock may.
  private storedRegistryKey(entityId: string): string | undefined {
    return this.getAllCredentials().find(
      (credential) =>
        credential.entityId === entityId && credential.registryKey,
    )?.registryKey;
  }

  /**
   * Gives renamed locks their PINs, they would unlock without one otherwise.
   * keys maps the entity_id of every lock in the Home Assistant registry to its
   * stable key.
   */
  followRenames(keys: ReadonlyMap<string, string>): Promise<void> {
    const run = this.writes.then(async () => {
      // Not earlier, a save queued before this still means the old entity_ids.
      this.registryKeys = keys;
      const entityIds = new Map(
        Array.from(keys, ([entityId, key]) => [key, entityId]),
      );
      const locks = new Map(
        Object.entries(groupBy(this.getAllCredentials(), "entityId")),
      );
      const moves = [...locks].flatMap(([from, slots]) => {
        const key = slots.find((slot) => slot.registryKey)?.registryKey;
        const to =
          key && key !== keys.get(from) ? entityIds.get(key) : undefined;
        return to ? [{ from, to, key, slots }] : [];
      });
      // The old entity_id keeps a copy, a new lock that takes it must not open
      // without a PIN. All copies first, locks may have swapped.
      for (const { from, slots } of moves) {
        locks.set(
          from,
          slots.map((slot) => ({ ...slot, registryKey: LEFTOVER })),
        );
      }
      for (const { from, to, key, slots } of moves) {
        const there = locks.get(to) ?? [];
        if (there.some((slot) => slot.registryKey === key)) continue;
        // What was stored since the last load is meant for this lock. A user
        // without a PIN must not take a PIN away, neither its own nor a leftover.
        const own = there.filter((slot) => slot.registryKey === undefined);
        const hasPin = (slot: LockCredential) => !!slot.pinCodeHash;
        const moved = uniqBy(
          orderBy([...own, ...slots], hasPin, "desc"),
          (slot) => slot.slot ?? 1,
        );
        if (!moved.some(hasPin) && there.some(hasPin)) continue;
        locks.set(to, moved);
        logger.info(
          `PINs of ${from} now count for ${to}, the lock was renamed in Home Assistant`,
        );
      }

      let changed = moves.length > 0;
      const next = new Map<string, LockCredential>();
      for (const [entityId, slots] of locks) {
        for (const slot of slots) {
          const registryKey =
            keys.get(entityId) ?? slot.registryKey ?? LEFTOVER;
          changed ||= registryKey !== slot.registryKey;
          next.set(this.key(entityId, slot.slot), {
            ...slot,
            entityId,
            registryKey,
          });
        }
      }
      if (!changed) return;
      // The PIN check reads memory, a failed write must not open the lock.
      this.credentials = next;
      await this.write(next).catch((e) =>
        logger.error("Failed to store the lock PINs:", e),
      );
      for (const entityId of new Set(moves.flatMap((m) => [m.from, m.to]))) {
        this.changed.emit(entityId);
      }
    });
    this.writes = run.catch(() => {});
    return run;
  }

  private async write(credentials: Map<string, LockCredential>): Promise<void> {
    const all = Array.from(credentials.values());
    const isFirst = (credential: LockCredential) =>
      (credential.slot ?? 1) === 1;
    const data: StoredCredentials = {
      version: CURRENT_VERSION,
      // Older builds keep the last record per entity id, so slot 1 goes last.
      credentials: [
        ...all.filter((credential) => !isFirst(credential)),
        ...all.filter(isFirst),
      ],
    };

    await this.storage.set("data", data as unknown as StorageObjectType);
  }

  /**
   * Hash a PIN using PBKDF2 with the given salt
   */
  private async hashPin(pin: string, salt: string): Promise<string> {
    const derived = await pbkdf2Async(
      pin,
      salt,
      HASH_ITERATIONS,
      HASH_KEY_LENGTH,
      HASH_ALGORITHM,
    );
    return derived.toString("hex");
  }

  /**
   * Verify a PIN against a stored credential
   * @returns the slot of the enabled PIN it matches, undefined without one
   */
  async verifyPin(entityId: string, pin: string): Promise<number | undefined> {
    const slots = await this.matchingSlots(entityId, pin);
    return slots.find((slot) => this.getCredential(entityId, slot)?.enabled);
  }

  /** Slots whose PIN is this one, enabled or not. */
  async matchingSlots(entityId: string, pin: string): Promise<number[]> {
    const slots = this.getSlots(entityId);
    const matches = await Promise.all(
      slots.map((slot) => this.verifySlotPin(entityId, slot, pin)),
    );
    return slots.filter((_, index) => matches[index]);
  }

  private async verifySlotPin(
    entityId: string,
    slot: number,
    pin: string,
  ): Promise<boolean> {
    const credential = this.getCredential(entityId, slot);
    if (!credential?.pinCodeHash) {
      return false;
    }
    const computed = Buffer.from(
      await this.hashPin(pin, credential.pinCodeSalt),
      "hex",
    );
    const expected = Buffer.from(credential.pinCodeHash, "hex");
    if (computed.length !== expected.length) {
      return false;
    }
    return timingSafeEqual(computed, expected);
  }

  /**
   * Check if a credential exists and is enabled for an entity
   */
  hasCredential(entityId: string): boolean {
    return this.getSlots(entityId).some((slot) => {
      const credential = this.getCredential(entityId, slot);
      return !!credential?.enabled && !!credential.pinCodeHash;
    });
  }

  /**
   * True if a user slot exists, even when no PIN was set yet
   * (Apple Home does SetUser before SetCredential)
   */
  hasUser(entityId: string): boolean {
    return this.getSlots(entityId).length > 0;
  }

  getAllCredentials(): LockCredential[] {
    return Array.from(this.credentials.values());
  }

  getCredential(entityId: string, slot = 1): LockCredential | undefined {
    return this.credentials.get(this.key(entityId, slot));
  }

  async setCredential(
    request: LockCredentialRequest,
    slot = 1,
  ): Promise<LockCredential> {
    const now = Date.now();
    const existing = this.getCredential(request.entityId, slot);

    // Generate new salt and hash the PIN
    const salt = randomBytes(SALT_LENGTH).toString("hex");
    const hash = await this.hashPin(request.pinCode, salt);
    let credentialIndex = request.credentialIndex ?? existing?.credentialIndex;
    if (request.credentialIndex === undefined && !existing?.pinCodeHash) {
      // A controller may already hold the implied index for another user.
      const taken = this.getAllCredentials()
        .filter(
          (other) =>
            other.entityId === request.entityId &&
            (other.slot ?? 1) !== slot &&
            !!other.pinCodeHash,
        )
        .map((other) => other.credentialIndex ?? other.slot ?? 1);
      if (taken.includes(credentialIndex ?? slot)) {
        credentialIndex = 1;
        while (taken.includes(credentialIndex)) credentialIndex++;
      }
    }

    const credential: LockCredential = {
      entityId: request.entityId,
      ...(slot === 1 ? {} : { slot }),
      ...(credentialIndex === undefined || credentialIndex === slot
        ? {}
        : { credentialIndex }),
      pinCodeHash: hash,
      pinCodeSalt: salt,
      // An empty name clears it, a missing one keeps the stored name.
      name:
        typeof request.name === "string"
          ? request.name.trim() || undefined
          : existing?.name,
      enabled: request.enabled ?? pinStartsEnabled(existing),
      ...((request.enabled ?? !existing?.disabled) ? {} : { disabled: true }),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      userName: request.userName ?? existing?.userName,
      userUniqueId: request.userUniqueId ?? existing?.userUniqueId,
      creatorFabricIndex:
        existing?.creatorFabricIndex ?? request.creatorFabricIndex,
      creatorFabricId: existing?.creatorFabricId ?? request.creatorFabricId,
      lastModifiedFabricIndex:
        request.lastModifiedFabricIndex ??
        request.creatorFabricIndex ??
        existing?.lastModifiedFabricIndex,
    };

    await this.save(request.entityId, slot, credential);
    return credential;
  }

  /**
   * Upsert user metadata for an entity without changing the PIN. Used by the
   * Matter SetUser flow (Apple Home calls SetUser before SetCredential).
   */
  async setUser(
    params: {
      entityId: string;
      userName?: string;
      userUniqueId?: number;
      fabricIndex?: number;
      fabricId?: string;
      enabled?: boolean;
    },
    slot = 1,
  ): Promise<LockCredential> {
    const now = Date.now();
    const existing = this.getCredential(params.entityId, slot);
    const credential: LockCredential = {
      entityId: params.entityId,
      registryKey: existing?.registryKey,
      ...(slot === 1 ? {} : { slot }),
      ...(existing?.credentialIndex === undefined
        ? {}
        : { credentialIndex: existing.credentialIndex }),
      pinCodeHash: existing?.pinCodeHash ?? "",
      pinCodeSalt: existing?.pinCodeSalt ?? "",
      name: existing?.name,
      // A user slot without a PIN should not unlock anything, but it has to
      // exist so subsequent GetUser calls report Occupied.
      enabled: params.enabled ?? existing?.enabled ?? false,
      ...((params.enabled ?? !existing?.disabled) ? {} : { disabled: true }),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      userName: params.userName ?? existing?.userName,
      userUniqueId: params.userUniqueId ?? existing?.userUniqueId,
      creatorFabricIndex: existing?.creatorFabricIndex ?? params.fabricIndex,
      creatorFabricId: existing?.creatorFabricId ?? params.fabricId,
      lastModifiedFabricIndex:
        params.fabricIndex ?? existing?.lastModifiedFabricIndex,
    };
    await this.save(params.entityId, slot, credential);
    return credential;
  }

  async deleteCredential(entityId: string, slot = 1): Promise<void> {
    await this.save(entityId, slot);
  }

  /** Change the local display name without touching the Matter user or PIN. */
  async renameCredential(
    entityId: string,
    slot: number,
    name: string,
    expectedUpdatedAt: number,
  ): Promise<LockCredential | "stale" | undefined> {
    return this.exclusive(entityId, async () => {
      const credential = this.getCredential(entityId, slot);
      if (!credential) return undefined;
      if (credential.updatedAt !== expectedUpdatedAt) return "stale";

      const updated: LockCredential = {
        ...credential,
        name: name.trim() || undefined,
        updatedAt: Math.max(Date.now(), credential.updatedAt + 1),
      };
      await this.save(entityId, slot, updated);
      return updated;
    });
  }

  /**
   * Toggle the enabled status of a credential without changing the PIN
   */
  async toggleEnabled(
    entityId: string,
    enabled: boolean,
    slot = 1,
  ): Promise<LockCredential | undefined> {
    const existing = this.getCredential(entityId, slot);
    if (!existing) {
      return undefined;
    }

    const { disabled: _, ...rest } = existing;
    const updated: LockCredential = {
      ...rest,
      enabled,
      ...(enabled ? {} : { disabled: true }),
      updatedAt: Date.now(),
    };

    await this.save(entityId, slot, updated);
    return updated;
  }
}
