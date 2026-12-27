import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { BridgeData } from "@home-assistant-matter-hub/common";
import { Logger } from "@matter/general";
import archiver from "archiver";
import { PluginRegistry } from "../../plugins/plugin-registry.js";
import {
  FilePluginStorage,
  pluginStateFilePath,
} from "../../plugins/plugin-storage.js";
import type { AppSettingsStorage } from "../storage/app-settings-storage.js";
import {
  BRIDGE_SCHEMA_VERSION,
  type BridgeStorage,
} from "../storage/bridge-storage.js";
import type { EntityMappingStorage } from "../storage/entity-mapping-storage.js";

export interface BackupMetadata {
  filename: string;
  version: string;
  createdAt: string;
  sizeBytes: number;
  auto: boolean;
}

export interface BackupServiceProps {
  storageLocation: string;
  appVersion: string;
}

// The app namespace files that hold lock PINs, the login and the entity
// identities. Bridges and mappings already travel in backup.json.
export const APP_BACKUP_FILES = [
  "settings.data",
  "lock-credentials.data",
  "entity-identities.data",
];

export const PLUGIN_CONFIGS_ENTRY = "app/plugin-configs.json";

// matter.js storage lock of the running process, at the root of a bridge's
// storage. A restored copy names an old pid, and whatever runs under that pid
// on the target keeps the bridge from starting.
export const MATTER_RUNTIME_FILES = new Set(["matter.lock", "matter.pid"]);

export const skipMatterRuntimeFiles: archiver.EntryDataFunction = (entry) =>
  MATTER_RUNTIME_FILES.has(entry.name) ? false : entry;

export const FULL_BACKUP_WARNING =
  "WARNING: This backup contains sensitive Matter pairing data and may include plugin passwords and tokens, lock credentials, and web login data. Store it securely and do not share it.";

// Secrets that only go into a backup with identity data: the files above and
// every plugin-<bridgeId>-<plugin>.json config of the given bridges.
export function archiveSecretFiles(
  archive: archiver.Archiver,
  storageLocation: string,
  bridgeIds: string[],
): void {
  const plugins = new PluginRegistry(storageLocation).getAll();
  if (plugins.length > 0) {
    const configs = Object.fromEntries(
      plugins.map(({ packageName, config }) => [packageName, config]),
    );
    archive.append(JSON.stringify(configs), { name: PLUGIN_CONFIGS_ENTRY });
  }
  for (const name of APP_BACKUP_FILES) {
    const file = path.join(storageLocation, "app", name);
    if (fs.existsSync(file)) {
      archive.file(file, { name: `app/${name}` });
    }
  }
  for (const file of fs.readdirSync(storageLocation)) {
    if (
      file.endsWith(".json") &&
      bridgeIds.some((id) => file.startsWith(`plugin-${id}-`))
    ) {
      archive.file(path.join(storageLocation, file), {
        name: `plugins/${file}`,
      });
    }
  }
}

const isBackupFile = (file: string) =>
  file.startsWith("hamh-") && file.endsWith(".zip");

export class BackupService {
  private readonly log = Logger.get("BackupService");
  private readonly backupDir: string;

  constructor(
    private readonly bridgeStorage: BridgeStorage,
    private readonly mappingStorage: EntityMappingStorage,
    private readonly settingsStorage: AppSettingsStorage,
    private readonly props: BackupServiceProps,
  ) {
    this.backupDir = path.join(props.storageLocation, "backups");
    fs.mkdirSync(this.backupDir, { recursive: true });
    // A backup taken on shutdown can be killed before it prunes (#483), so
    // sweep what the last run left behind instead of waiting for the next
    // completed backup.
    for (const file of fs.readdirSync(this.backupDir)) {
      if (file.endsWith(".part")) {
        fs.unlinkSync(path.join(this.backupDir, file));
      }
    }
    this.enforceRetention();
  }

  async createBackup(auto: boolean): Promise<BackupMetadata> {
    const now = new Date();
    const version = this.props.appVersion;
    const dateStr = now
      .toISOString()
      .replace(/T/, "_")
      .replace(/:/g, "-")
      .replace(/\.\d+Z$/, "");
    const prefix = auto ? "auto" : "manual";
    const filename = `hamh-${prefix}-${version}-${dateStr}_${randomUUID()}.zip`;
    const filepath = path.join(this.backupDir, filename);
    // Write under a temporary name so a killed shutdown leaves no half-written
    // archive behind that the backup list would treat as restorable (#483).
    const tmpPath = `${filepath}.part`;

    const bridges = this.bridgeStorage.bridges as BridgeData[];
    FilePluginStorage.flushPending(
      this.props.storageLocation,
      bridges.map((b) => b.id),
    );
    const entityMappings: Record<string, unknown[]> = Object.create(null);
    for (const bridge of bridges) {
      const mappings = this.mappingStorage.getMappingsForBridge(bridge.id);
      if (mappings.length > 0) {
        entityMappings[bridge.id] = mappings;
      }
    }

    let includesIcons = false;
    const iconsDir = path.join(this.props.storageLocation, "bridge-icons");
    if (fs.existsSync(iconsDir)) {
      const iconFiles = fs.readdirSync(iconsDir);
      includesIcons = iconFiles.some((f) => {
        const bridgeId = f.split(".")[0];
        return bridges.some((b) => b.id === bridgeId);
      });
    }

    const backupData = {
      version: 2,
      bridgeVersion: BRIDGE_SCHEMA_VERSION,
      createdAt: now.toISOString(),
      bridges,
      entityMappings,
      includesIdentity: true,
      includesIcons,
      appVersion: version,
      auto,
    };

    await new Promise<void>((resolve, reject) => {
      const output = fs.createWriteStream(tmpPath, {
        flags: "wx",
        mode: 0o600,
      });
      const archive = archiver("zip", { zlib: { level: 9 } });

      output.on("close", () => resolve());
      output.on("error", (err) => reject(err));
      archive.on("error", (err) => reject(err));
      archive.pipe(output);

      archive.append(JSON.stringify(backupData, null, 2), {
        name: "backup.json",
      });
      archive.append(
        [
          "Home Assistant Matter Hub Backup",
          `Created: ${backupData.createdAt}`,
          `Version: ${version}`,
          `Type: ${auto ? "Automatic" : "Manual"}`,
          `Bridges: ${bridges.length}`,
          `Includes Identity: true`,
          `Includes Icons: ${includesIcons}`,
          "",
          FULL_BACKUP_WARNING,
          "",
        ].join("\n"),
        { name: "README.txt" },
      );

      for (const bridge of bridges) {
        const bridgeStoragePath = path.join(
          this.props.storageLocation,
          bridge.id,
        );
        if (fs.existsSync(bridgeStoragePath)) {
          archive.directory(
            bridgeStoragePath,
            `identity/${bridge.id}`,
            skipMatterRuntimeFiles,
          );
        } else {
          this.log.warn(
            `Backup has no Matter identity for bridge ${bridge.name} (${bridge.id}), no storage found`,
          );
        }
        // The manager's plugin state sits at the storage root, outside the
        // identity directory (#439).
        const pluginState = pluginStateFilePath(
          this.props.storageLocation,
          bridge.id,
        );
        if (fs.existsSync(pluginState)) {
          archive.file(pluginState, { name: `plugin-state/${bridge.id}.json` });
        }
      }

      archiveSecretFiles(
        archive,
        this.props.storageLocation,
        bridges.map((b) => b.id),
      );

      if (includesIcons) {
        const iconFiles = fs.readdirSync(iconsDir);
        for (const iconFile of iconFiles) {
          const bridgeId = iconFile.split(".")[0];
          if (bridges.some((b) => b.id === bridgeId)) {
            archive.file(path.join(iconsDir, iconFile), {
              name: `bridge-icons/${iconFile}`,
            });
          }
        }
      }

      archive.finalize();
    }).catch((e) => {
      fs.rmSync(tmpPath, { force: true });
      throw e;
    });

    fs.renameSync(tmpPath, filepath);

    const stat = fs.statSync(filepath);
    const metadata: BackupMetadata = {
      filename,
      version,
      createdAt: now.toISOString(),
      sizeBytes: stat.size,
      auto,
    };

    this.log.info(
      `Backup created: ${filename} (${Math.round(stat.size / 1024)} KB)`,
    );

    this.enforceRetention();
    return metadata;
  }

  async createAutoBackup(): Promise<BackupMetadata | null> {
    const settings = this.settingsStorage.backupSettings;
    if (!settings.autoBackup) {
      this.log.debug("Auto-backup disabled, skipping");
      return null;
    }

    try {
      return await this.createBackup(true);
    } catch (e) {
      this.log.error("Auto-backup failed:", e);
      return null;
    }
  }

  listBackups(): BackupMetadata[] {
    if (!fs.existsSync(this.backupDir)) {
      return [];
    }

    const files = fs.readdirSync(this.backupDir).filter(isBackupFile);

    return files
      .map((filename) => {
        try {
          const stat = fs.statSync(path.join(this.backupDir, filename));
          const parsed = this.parseFilename(filename);
          return {
            filename,
            version: parsed.version,
            createdAt: stat.mtime.toISOString(),
            sizeBytes: stat.size,
            auto: parsed.auto,
          };
        } catch {
          return null;
        }
      })
      .filter((m): m is BackupMetadata => m !== null)
      .sort(
        (a, b) =>
          new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
      );
  }

  getBackupPath(filename: string): string | null {
    if (
      filename.includes("..") ||
      filename.includes("/") ||
      !isBackupFile(filename)
    ) {
      return null;
    }
    const filepath = path.join(this.backupDir, filename);
    if (!fs.existsSync(filepath)) {
      return null;
    }
    return filepath;
  }

  deleteBackup(filename: string): boolean {
    const filepath = this.getBackupPath(filename);
    if (!filepath) return false;
    try {
      fs.unlinkSync(filepath);
      this.log.info(`Backup deleted: ${filename}`);
      return true;
    } catch (e) {
      this.log.error(`Failed to delete backup ${filename}:`, e);
      return false;
    }
  }

  private enforceRetention(): void {
    const settings = this.settingsStorage.backupSettings;
    const maxCount = settings.backupRetentionCount;
    // A non-numeric stored value would make slice() below return every
    // backup, so anything but a positive integer means "keep all".
    if (!Number.isInteger(maxCount) || maxCount <= 0) return;

    // manual backups are deliberate recovery points, only the user deletes them
    const backups = this.listBackups().filter((b) => b.auto);
    if (backups.length <= maxCount) return;

    const toDelete = backups.slice(maxCount);
    for (const backup of toDelete) {
      this.deleteBackup(backup.filename);
    }

    if (toDelete.length > 0) {
      this.log.info(
        `Retention: deleted ${toDelete.length} old automatic backup(s), keeping ${maxCount}`,
      );
    }
  }

  private parseFilename(filename: string): { version: string; auto: boolean } {
    // hamh-auto-2.0.33-2026-03-11_08-34-12.zip
    // hamh-manual-2.0.33-2026-03-11_08-34-12.zip
    const auto = filename.startsWith("hamh-auto-");
    const withoutPrefix = filename
      .replace(/^hamh-(auto|manual)-/, "")
      .replace(/\.zip$/, "");
    // version is everything before the date pattern (YYYY-MM-DD_HH-mm-ss)
    const dateMatch = withoutPrefix.match(
      /^(.+)-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}(?:_[\da-f-]{36})?$/,
    );
    const version = dateMatch ? dateMatch[1] : withoutPrefix;
    return { version, auto };
  }
}
