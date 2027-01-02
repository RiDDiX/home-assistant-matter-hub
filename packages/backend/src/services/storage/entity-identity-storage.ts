import { Logger } from "@matter/general";
import type { StorageContext, SupportedStorageTypes } from "@matter/main";
import { Service } from "../../core/ioc/service.js";
import type { AppStorage } from "./app-storage.js";

type StorageObjectType = { [key: string]: SupportedStorageTypes };

// One record per stable identity key (see identity-resolver). endpointId is the
// frozen matter.js endpoint id that preserves the persisted number, anchorEntityId
// is the entity_id the uniqueId/serialNumber hash to, lastEntityId is the entity_id
// last seen so a rename can be detected. missingSince is the ISO time the keyed
// entity first went absent from the FULL HA registry; it is the tombstone the
// manual orphan cleanup ages out (see orphan-cleanup.ts), cleared when the entity
// returns.
export interface IdentityRecord {
  endpointId: string;
  anchorEntityId: string;
  lastEntityId?: string;
  createdAt?: string;
  missingSince?: string;
}

interface StoredIdentities {
  version: number;
  identities: Record<string, Record<string, IdentityRecord>>;
}

// missingSince is an additive optional field: records are stored as opaque
// objects, so an old record without it loads with it undefined and a new record
// serialises it inline. That round-trips both ways, so no version bump / migrate
// is required and CURRENT_VERSION stays 1.
const CURRENT_VERSION = 1;

// Records are written on every seeding pass, so persist is debounced to coalesce
// the initial burst into a single write. dispose flushes any pending write.
const PERSIST_DEBOUNCE_MS = 500;
const PERSIST_RETRY_MS = 30_000;

const logger = Logger.get("EntityIdentityStorage");

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export class EntityIdentityStorage extends Service {
  private storage!: StorageContext;
  private identities: Map<string, Map<string, IdentityRecord>> = new Map();
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  // The write in flight already cleared dirty, so a flush waits for it.
  private writing?: Promise<void>;
  // Only a change writes. A newer build's file is never written, and entries
  // this build could not read are written back as they were.
  private dirty = false;
  private newerFile = false;
  private persistFailing = false;
  private disposed = false;
  // Raw entries load skipped, written back as they were.
  private unreadableBridges = new Map<string, unknown>();
  private unreadableRecords = new Map<string, Map<string, unknown>>();
  // Records of a restored backup, for the file only. Until the restart the
  // node in memory keeps the live ones, with these a refresh would write its
  // own endpoint numbers into the restored Matter storage.
  private restoredBridges = new Map<string, Record<string, unknown>>();

  constructor(private readonly appStorage: AppStorage) {
    super("EntityIdentityStorage");
  }

  protected override async initialize() {
    this.storage = this.appStorage.createContext("entity-identities");
    await this.load();
  }

  override async dispose(): Promise<void> {
    this.disposed = true;
    await this.flush();
  }

  private async load(): Promise<void> {
    const stored = await this.storage.get<StorageObjectType>("data", {
      version: CURRENT_VERSION,
      identities: {},
    } as unknown as StorageObjectType);

    if (!stored || Object.keys(stored).length === 0) {
      return;
    }

    const data = stored as unknown as StoredIdentities;
    if (data.version > CURRENT_VERSION) {
      // A file written by a newer build. Starting empty would let the next
      // write persist an empty set over it.
      this.newerFile = true;
      logger.warn(
        `Identity file has unsupported version ${data.version}, reading the records that look readable and not saving changes until the newer build runs again`,
      );
    }

    // Valid JSON of the wrong shape must not stop every bridge from starting.
    let skipped = 0;
    for (const [bridgeId, records] of Object.entries(data.identities ?? {})) {
      if (!isPlainObject(records)) {
        this.unreadableBridges.set(bridgeId, records);
        skipped++;
        continue;
      }
      const bridgeMap = new Map<string, IdentityRecord>();
      const raw = new Map<string, unknown>();
      for (const [key, record] of Object.entries(records)) {
        if (!isPlainObject(record) || typeof record.endpointId !== "string") {
          raw.set(key, record);
          skipped++;
          continue;
        }
        bridgeMap.set(key, record as unknown as IdentityRecord);
      }
      this.identities.set(bridgeId, bridgeMap);
      if (raw.size > 0) this.unreadableRecords.set(bridgeId, raw);
    }
    if (skipped > 0) {
      logger.warn(`Skipped ${skipped} unreadable identity entries`);
    }
  }

  private persist(): Promise<void> {
    const write = this.write().finally(() => {
      if (this.writing === write) this.writing = undefined;
    });
    this.writing = write;
    return write;
  }

  private async write(): Promise<void> {
    if (this.newerFile) return;
    const data: StoredIdentities = {
      version: CURRENT_VERSION,
      identities: {},
    };

    for (const [bridgeId, raw] of this.unreadableBridges) {
      data.identities[bridgeId] = raw as Record<string, IdentityRecord>;
    }
    for (const [bridgeId, bridgeMap] of this.identities) {
      const records = Object.fromEntries(
        this.unreadableRecords.get(bridgeId) ?? [],
      ) as Record<string, IdentityRecord>;
      for (const [key, record] of bridgeMap) {
        records[key] = record;
      }
      data.identities[bridgeId] = records;
    }
    for (const [bridgeId, records] of this.restoredBridges) {
      data.identities[bridgeId] = records as Record<string, IdentityRecord>;
    }

    this.dirty = false;
    try {
      await this.storage.set("data", data as unknown as StorageObjectType);
      // any write that lands ends the run, a flush too
      this.persistFailing = false;
    } catch (e) {
      // Still dirty, retry until a write lands, a failed flush too. A write
      // in flight at dispose must not re-arm on a torn down storage.
      this.dirty = true;
      if (!this.disposed) this.armPersist(PERSIST_RETRY_MS);
      throw e;
    }
  }

  private schedulePersist(): void {
    this.dirty = true;
    this.armPersist(PERSIST_DEBOUNCE_MS);
  }

  private armPersist(delay: number): void {
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      this.persist().catch((e) => {
        // persist() armed the retry. Warn once per run of failures, not
        // every retry.
        if (!this.persistFailing) {
          logger.warn("Failed to persist entity identities:", e);
        }
        this.persistFailing = true;
      });
    }, delay);
  }

  // Flush any pending debounced write, used on dispose and by tests.
  async flush(): Promise<void> {
    // a failed write left dirty set, the persist below retries it
    while (this.writing) await this.writing.catch(() => {});
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    if (this.dirty) await this.persist();
  }

  getIdentity(bridgeId: string, key: string): IdentityRecord | undefined {
    return this.identities.get(bridgeId)?.get(key);
  }

  getBridgeIdentities(bridgeId: string): Map<string, IdentityRecord> {
    return this.identities.get(bridgeId) ?? new Map();
  }

  // Asked for an entity without a record. Tombstones do not hold an id, the
  // resolver reserves only live records.
  heldByOtherIdentity(bridgeId: string, endpointId: string): boolean {
    for (const r of this.getBridgeIdentities(bridgeId).values()) {
      if (r.endpointId === endpointId && r.missingSince == null) return true;
    }
    return false;
  }

  setIdentity(bridgeId: string, key: string, record: IdentityRecord): void {
    let bridgeMap = this.identities.get(bridgeId);
    if (!bridgeMap) {
      bridgeMap = new Map();
      this.identities.set(bridgeId, bridgeMap);
      this.unreadableBridges.delete(bridgeId);
    }
    bridgeMap.set(key, record);
    this.unreadableRecords.get(bridgeId)?.delete(key);
    this.schedulePersist();
  }

  // Takes effect with the restart after the restore, load() checks the records.
  restoreBridgeIdentities(bridgeId: string, records: unknown): void {
    if (!isPlainObject(records)) {
      logger.warn(
        `Identity records of bridge ${bridgeId} in the backup are unreadable, keeping the current ones`,
      );
      return;
    }
    this.restoredBridges.set(bridgeId, records);
    // the pairing files are replaced already, a newer build's file follows
    this.newerFile = false;
    this.schedulePersist();
  }

  async deleteBridgeIdentities(bridgeId: string): Promise<void> {
    this.unreadableRecords.delete(bridgeId);
    const hadRaw = this.unreadableBridges.delete(bridgeId);
    const restored = this.restoredBridges.delete(bridgeId);
    if (this.identities.delete(bridgeId) || hadRaw || restored) {
      this.dirty = true;
      await this.flush();
    }
  }

  // Drop a single identity record. Used by the manual orphan cleanup after the
  // 7-day tombstone; flush immediately since it is a user-initiated deletion.
  async deleteIdentity(bridgeId: string, key: string): Promise<void> {
    const bridgeMap = this.identities.get(bridgeId);
    if (bridgeMap?.delete(key)) {
      this.dirty = true;
      await this.flush();
    }
  }

  // Stamp the tombstone the first time a record's entity is absent from HA. Keeps
  // the first-seen time on later passes and no-ops once stamped, so a steady
  // absence does not churn the debounced persist.
  markIdentityMissing(bridgeId: string, key: string, nowIso: string): void {
    const record = this.identities.get(bridgeId)?.get(key);
    if (!record || record.missingSince != null) return;
    record.missingSince = nowIso;
    this.schedulePersist();
  }

  // Clear the tombstone when the entity is present again. No-ops when there is
  // nothing to clear, so an all-present bridge writes nothing on refresh.
  clearIdentityMissing(bridgeId: string, key: string): void {
    const record = this.identities.get(bridgeId)?.get(key);
    if (!record || record.missingSince == null) return;
    delete record.missingSince;
    this.schedulePersist();
  }
}
