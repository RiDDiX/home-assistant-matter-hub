import { randomBytes, scrypt, scryptSync, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import {
  IGNORED_CONTROLLERS_MAX,
  type IgnoredController,
  ignoredControllerKey,
  parseIgnoredController,
} from "@home-assistant-matter-hub/common";
import { Logger } from "@matter/general";
import type { StorageContext, SupportedStorageTypes } from "@matter/main";
import { Service } from "../../core/ioc/service.js";
import type { AppStorage } from "./app-storage.js";

type StorageObjectType = { [key: string]: SupportedStorageTypes };

const logger = Logger.get("AppSettingsStorage");

// Scrypt parameters. N=16384 gives ~30-80 ms per verification on typical
// server hardware, which is acceptable for an admin basic-auth endpoint
// while still being expensive enough to slow brute-force attempts.
const SCRYPT_KEYLEN = 64;
const SCRYPT_COST_N = 16384;
const SCRYPT_BLOCK_R = 8;
const SCRYPT_PARALLEL_P = 1;
const SALT_BYTES = 16;

const scryptAsync = promisify(scrypt) as (
  password: string,
  salt: Buffer,
  keylen: number,
  options: { N: number; r: number; p: number },
) => Promise<Buffer>;

export interface AuthInfo {
  username: string;
}

export interface AuthCredentials {
  username: string;
  password: string;
}

interface StoredAuth {
  username: string;
  // Legacy format: plaintext password stored directly. Migrated to hashed
  // form on first successful verification.
  password?: string;
  // Current format: scrypt hash + random salt, both hex-encoded.
  passwordHash?: string;
  passwordSalt?: string;
}

export interface BackupSettings {
  autoBackup: boolean;
  backupRetentionCount: number;
}

const DEFAULT_BACKUP_SETTINGS: BackupSettings = {
  autoBackup: true,
  backupRetentionCount: 5,
};

export interface RecoverySettings {
  autoRecoveryEnabled: boolean;
  recoveryIntervalMs: number;
}

export const MIN_RECOVERY_INTERVAL_MS = 10_000;
export const MAX_RECOVERY_INTERVAL_MS = 3_600_000;

const DEFAULT_RECOVERY_SETTINGS: RecoverySettings = {
  autoRecoveryEnabled: true,
  recoveryIntervalMs: 60000,
};

interface StoredSettings {
  auth?: StoredAuth;
  backup?: Partial<BackupSettings>;
  recovery?: Partial<RecoverySettings>;
  ignoredControllers?: IgnoredController[];
}

function hashPassword(plain: string): {
  passwordHash: string;
  passwordSalt: string;
} {
  const salt = randomBytes(SALT_BYTES);
  const derived = scryptSync(plain, salt, SCRYPT_KEYLEN, {
    N: SCRYPT_COST_N,
    r: SCRYPT_BLOCK_R,
    p: SCRYPT_PARALLEL_P,
  });
  return {
    passwordHash: derived.toString("hex"),
    passwordSalt: salt.toString("hex"),
  };
}

// Async so a wrong password does not block the event loop for every bridge.
async function verifyPasswordHash(
  plain: string,
  passwordHash: string,
  passwordSalt: string,
): Promise<boolean> {
  let expected: Buffer;
  let salt: Buffer;
  try {
    expected = Buffer.from(passwordHash, "hex");
    salt = Buffer.from(passwordSalt, "hex");
  } catch {
    return false;
  }
  if (expected.length !== SCRYPT_KEYLEN || salt.length === 0) {
    return false;
  }
  const derived = await scryptAsync(plain, salt, SCRYPT_KEYLEN, {
    N: SCRYPT_COST_N,
    r: SCRYPT_BLOCK_R,
    p: SCRYPT_PARALLEL_P,
  });
  return timingSafeEqual(derived, expected);
}

function constantTimeStringEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) {
    // Still run a comparison against bufA to mask timing differences.
    timingSafeEqual(bufA, bufA);
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

// A stored entry that no longer parses is dropped with a warning, the valid
// ones still load (#565).
function loadIgnoredControllers(stored: unknown): IgnoredController[] {
  const value: IgnoredController[] = [];
  const seen = new Set<string>();
  let overLimit = 0;
  for (const entry of Array.isArray(stored) ? stored : [stored]) {
    const parsed = parseIgnoredController(entry);
    if ("error" in parsed) {
      logger.warn(`Dropped a stored ignored controller: ${parsed.error}`);
      continue;
    }
    const key = ignoredControllerKey(
      parsed.value.compressedFabricId,
      parsed.value.nodeId,
    );
    if (seen.has(key)) continue;
    seen.add(key);
    if (value.length >= IGNORED_CONTROLLERS_MAX) {
      overLimit++;
      continue;
    }
    value.push(parsed.value);
  }
  if (overLimit > 0) {
    logger.warn(
      `Dropped ${overLimit} stored ignored controllers over the limit of ${IGNORED_CONTROLLERS_MAX}`,
    );
  }
  return value;
}

export class AppSettingsStorage extends Service {
  private storage!: StorageContext;
  private settings: StoredSettings = {};
  // Caches the last plaintext password that was successfully verified
  // against the stored hash, keyed by username. This lets repeated basic-auth
  // calls avoid re-running scrypt on every HTTP request without persisting
  // the plaintext to disk.
  private verifiedPassword: { username: string; password: string } | null =
    null;

  constructor(private readonly appStorage: AppStorage) {
    super("AppSettingsStorage");
  }

  protected override async initialize() {
    this.storage = this.appStorage.createContext("settings");
    const stored = await this.storage.get<StorageObjectType>(
      "data",
      {} as StorageObjectType,
    );
    this.settings = (stored as unknown as StoredSettings) ?? {};
    if (this.settings.ignoredControllers !== undefined) {
      this.settings.ignoredControllers = loadIgnoredControllers(
        this.settings.ignoredControllers,
      );
    }
  }

  get auth(): AuthInfo | undefined {
    if (!this.settings.auth) {
      return undefined;
    }
    return { username: this.settings.auth.username };
  }

  async setAuth(credentials: AuthCredentials | undefined): Promise<void> {
    if (!credentials) {
      this.settings.auth = undefined;
      this.verifiedPassword = null;
    } else {
      const { passwordHash, passwordSalt } = hashPassword(credentials.password);
      this.settings.auth = {
        username: credentials.username,
        passwordHash,
        passwordSalt,
      };
      this.verifiedPassword = {
        username: credentials.username,
        password: credentials.password,
      };
    }
    await this.persist();
  }

  async verifyAuth(username: string, password: string): Promise<boolean> {
    const stored = this.settings.auth;
    if (!stored) {
      return false;
    }
    if (!constantTimeStringEquals(username, stored.username)) {
      return false;
    }

    // Fast path: avoid re-running scrypt for a plaintext we already verified.
    if (
      this.verifiedPassword &&
      this.verifiedPassword.username === stored.username &&
      constantTimeStringEquals(password, this.verifiedPassword.password)
    ) {
      return true;
    }

    // Legacy plaintext entry written by an older version. Verify against it
    // and opportunistically migrate to the hashed form on success.
    if (stored.password !== undefined) {
      const matches = constantTimeStringEquals(password, stored.password);
      if (matches) {
        this.verifiedPassword = { username: stored.username, password };
        void this.migrateLegacyPlaintext(password);
      }
      return matches;
    }

    if (stored.passwordHash && stored.passwordSalt) {
      if (
        (await verifyPasswordHash(
          password,
          stored.passwordHash,
          stored.passwordSalt,
        )) &&
        // The credentials may have been replaced while scrypt ran.
        this.settings.auth === stored
      ) {
        this.verifiedPassword = { username: stored.username, password };
        return true;
      }
    }

    return false;
  }

  private async migrateLegacyPlaintext(plain: string): Promise<void> {
    const current = this.settings.auth;
    if (!current || current.password === undefined) {
      return;
    }
    const { passwordHash, passwordSalt } = hashPassword(plain);
    this.settings.auth = {
      username: current.username,
      passwordHash,
      passwordSalt,
    };
    try {
      await this.persist();
    } catch {
      // Best-effort migration; keep the cached plaintext so subsequent
      // verifications still succeed even if the write failed.
    }
  }

  get backupSettings(): BackupSettings {
    return { ...DEFAULT_BACKUP_SETTINGS, ...this.settings.backup };
  }

  async setBackupSettings(settings: Partial<BackupSettings>): Promise<void> {
    this.settings.backup = { ...this.settings.backup, ...settings };
    await this.persist();
  }

  get recoverySettings(): RecoverySettings {
    return { ...DEFAULT_RECOVERY_SETTINGS, ...this.settings.recovery };
  }

  async setRecoverySettings(
    settings: Partial<RecoverySettings>,
  ): Promise<void> {
    this.settings.recovery = { ...this.settings.recovery, ...settings };
    await this.persist();
  }

  // Controllers the bridges turn away (#565), checked once on load.
  get ignoredControllers(): IgnoredController[] {
    return [...(this.settings.ignoredControllers ?? [])];
  }

  // On a failed write the old list stays, unless a newer write replaced it.
  async setIgnoredControllers(list: IgnoredController[]): Promise<void> {
    const previous = this.settings.ignoredControllers;
    const next = list.map((c) => ({ ...c }));
    this.settings.ignoredControllers = next;
    try {
      await this.persist();
    } catch (e) {
      if (this.settings.ignoredControllers === next) {
        this.settings.ignoredControllers = previous;
      }
      throw e;
    }
  }

  private async persist(): Promise<void> {
    await this.storage.set(
      "data",
      this.settings as unknown as StorageObjectType,
    );
  }
}
