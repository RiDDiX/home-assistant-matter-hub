import fs from "node:fs";
import path from "node:path";
import {
  type BridgeData,
  BridgeStatus,
  type EntityMappingConfig,
} from "@home-assistant-matter-hub/common";
import { Logger, StorageBackendMemory, StorageContext } from "@matter/general";
import archiver from "archiver";
import type { Request } from "express";
import express from "express";
import multer from "multer";
import unzipper from "unzipper";
import {
  PLUGIN_REGISTRY_FILE,
  PluginRegistry,
} from "../plugins/plugin-registry.js";
import {
  FilePluginStorage,
  pluginStateFilePath,
} from "../plugins/plugin-storage.js";
import {
  APP_BACKUP_FILES,
  archiveSecretFiles,
  type BackupService,
  FULL_BACKUP_WARNING,
  MATTER_RUNTIME_FILES,
  PLUGIN_CONFIGS_ENTRY,
  skipMatterRuntimeFiles,
} from "../services/backup/backup-service.js";
import { checkSavedDevices } from "../services/backup/restore-check.js";
import type { Bridge } from "../services/bridges/bridge.js";
import type { BridgeService } from "../services/bridges/bridge-service.js";
import type { HomeAssistantRegistry } from "../services/home-assistant/home-assistant-registry.js";
import type {
  AppSettingsStorage,
  BackupSettings,
} from "../services/storage/app-settings-storage.js";
import {
  BRIDGE_SCHEMA_VERSION,
  type BridgeStorage,
  bridgeMigrations,
  RESERVED_BRIDGE_IDS,
  validateBridgeConfig,
} from "../services/storage/bridge-storage.js";
import type {
  EntityIdentityStorage,
  IdentityRecord,
} from "../services/storage/entity-identity-storage.js";
import type { EntityMappingStorage } from "../services/storage/entity-mapping-storage.js";

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 100 * 1024 * 1024 },
});
// Per zip entry. The upload cap only bounds the compressed size.
const MAX_ENTRY_BYTES = 50 * 1024 * 1024;
// All entries of one archive together.
const MAX_TOTAL_BYTES = 200 * 1024 * 1024;
// The preview compares the devices of each bridge, and a made-up file could list
// thousands of them.
const MAX_COMPARED_BRIDGES = 100;
// Every entry of an archive points at the same running total.
const archiveTotals = new WeakMap<unzipper.File, { bytes: number }>();
// Bridge ids become directory names below the storage location on restore.
// Imported legacy bridges keep dashed UUIDs or their old id.
const BRIDGE_ID = /^[\w-]+$/;
const log = Logger.get("BackupApi");
// mkdtemp names of withStagedFiles. Kept recovery files get another name.
const STALE_RESTORE_DIR = /^\.restore-[A-Za-z0-9]{6}$/;
// Bridge schema in use when backups were introduced, for backups that predate
// bridgeVersion.
const FIRST_BACKUP_BRIDGE_VERSION = 5;

interface MulterRequest extends Request {
  file?: Express.Multer.File;
}

interface RestoreOptions {
  bridgeIds?: string[];
  overwriteExisting?: boolean;
  includeMappings?: boolean;
  restoreIdentity?: boolean;
  restoreAppData?: boolean;
}

export interface BackupData {
  version: number;
  bridgeVersion?: number;
  createdAt: string;
  bridges: BridgeData[];
  entityMappings: Record<string, unknown[]>;
  includesIdentity?: boolean;
  includesIcons?: boolean;
}

export function backupApi(
  bridgeStorage: BridgeStorage,
  mappingStorage: EntityMappingStorage,
  storageLocation: string,
  backupService: BackupService,
  settingsStorage: AppSettingsStorage,
  bridgeService: BridgeService,
  identityStorage: EntityIdentityStorage,
  haRegistry: HomeAssistantRegistry,
): express.Router {
  const router = express.Router();
  // A kill in the middle of a restore leaves staged keys and passwords behind.
  try {
    for (const name of fs.readdirSync(storageLocation)) {
      if (!STALE_RESTORE_DIR.test(name)) continue;
      const work = path.join(storageLocation, name);
      const previous = path.join(work, "previous");
      // After an interrupted restore, the previous directory may hold the only copy of the pairing keys.
      if (fs.existsSync(previous) && fs.readdirSync(previous).length) {
        const kept = fs.mkdtempSync(
          path.join(storageLocation, ".restore-failed-"),
        );
        fs.renameSync(previous, path.join(kept, "previous"));
        log.warn(`Interrupted restore, previous files kept in ${kept}`);
      }
      fs.rmSync(work, { recursive: true, force: true });
    }
  } catch (e) {
    log.warn("Could not remove stale restore files:", e);
  }
  let restoring = false;
  let restartPending = false;

  // The graceful shutdown path disposes bridges, HA client and storage in
  // reverse order before the process exits.
  const scheduleRestart = () => {
    if (restartPending) return;
    restartPending = true;
    setTimeout(() => process.kill(process.pid, "SIGTERM"), 500);
  };

  async function restore(
    buffer: Buffer,
    options: RestoreOptions,
    res: express.Response,
  ) {
    if (restoring || restartPending) {
      res
        .status(409)
        .json({ error: "A restore or restart is already in progress" });
      return;
    }
    restoring = true;
    try {
      await restoreArchive(buffer, options, res);
    } finally {
      restoring = false;
    }
  }

  async function restoreArchive(
    buffer: Buffer,
    options: RestoreOptions,
    res: express.Response,
  ) {
    const { backupData, zipDirectory } = await extractBackupData(buffer);
    const existingIds = new Set(bridgeStorage.bridges.map((b) => b.id));

    const bridgeIds = options.bridgeIds;
    const bridgesToRestore = bridgeIds
      ? backupData.bridges.filter((b) => bridgeIds.includes(b?.id))
      : backupData.bridges;
    const restoreIdentity =
      options.restoreIdentity !== false && !!backupData.includesIdentity;
    // once for all bridges, every read counts against the archive cap
    const identityRecords = restoreIdentity
      ? await readIdentityRecords(zipDirectory)
      : {};
    const bridgeVersion =
      backupData.bridgeVersion ?? FIRST_BACKUP_BRIDGE_VERSION;

    let bridgesRestored = 0;
    let bridgesSkipped = 0;
    let mappingsRestored = 0;
    let identitiesRestored = 0;
    let iconsRestored = 0;
    const errors: Array<{ bridgeId: string; error: string }> = [];
    // Identity asked for and in the backup but not restored: the bridge keeps
    // or gets another identity than the backup's. Reported apart from errors.
    const identitiesSkipped: Array<{
      bridgeId: string;
      name: string;
      reason: "exists" | "missing";
    }> = [];
    const skipIdentity = (bridge: BridgeData, reason: "exists" | "missing") => {
      log.warn(
        `Matter identity of bridge ${bridge.name} (${bridge.id}) not restored: ${
          reason === "exists"
            ? "the bridge exists and overwrite is off"
            : "the backup has none"
        }`,
      );
      identitiesSkipped.push({
        bridgeId: bridge.id,
        name: bridge.name,
        reason,
      });
    };

    for (const bridge of bridgesToRestore) {
      try {
        if (
          typeof bridge?.id !== "string" ||
          !BRIDGE_ID.test(bridge.id) ||
          RESERVED_BRIDGE_IDS.has(bridge.id)
        ) {
          throw new Error(`Invalid bridge id: ${bridge?.id}`);
        }
        // boot reads basicInformation of every stored bridge
        if (
          typeof bridge.basicInformation !== "object" ||
          bridge.basicInformation === null ||
          Array.isArray(bridge.basicInformation)
        ) {
          throw new Error(`Invalid basic information for bridge ${bridge.id}`);
        }
        const exists = existingIds.has(bridge.id);
        if (exists && !options.overwriteExisting) {
          bridgesSkipped++;
          if (restoreIdentity) skipIdentity(bridge, "exists");
          continue;
        }

        // checked before anything is added
        const mappings =
          options.includeMappings !== false
            ? ownMappings(backupData, bridge.id)
            : undefined;
        if (mappings !== undefined && !Array.isArray(mappings)) {
          throw new Error(`Invalid entity mappings for bridge ${bridge.id}`);
        }

        const requests = (mappings ?? []).map(
          (mapping: EntityMappingConfig) => {
            if (
              typeof mapping?.entityId !== "string" ||
              !mapping.entityId.trim()
            ) {
              throw new Error(`Invalid entity mapping for bridge ${bridge.id}`);
            }
            return { ...mapping, bridgeId: bridge.id };
          },
        );
        const data = await migrateBridge(bridge, bridgeVersion);
        validateBridgeConfig(data);
        const live = bridgeService.get(bridge.id);
        const wasActive = live && isActive(live);
        try {
          const { identity, icon } = await withStagedFiles(
            storageLocation,
            async (dir) => {
              const identity =
                restoreIdentity &&
                (await restoreIdentityFiles(zipDirectory, bridge.id, dir));
              if (restoreIdentity) {
                await restorePluginConfigs(
                  zipDirectory,
                  bridge.id,
                  dir,
                  backupData.bridges,
                );
              }
              const icon =
                !!backupData.includesIcons &&
                (await restoreBridgeIcon(zipDirectory, bridge.id, dir));
              await restorePluginState(zipDirectory, bridge.id, dir);
              return { identity, icon };
            },
            async (install, { identity, icon }) => {
              const stopAndInstall = async () => {
                // Stop existing Matter and plugin writers before touching their files.
                if (live && live.data.status !== BridgeStatus.Stopped) {
                  await live.stop();
                  if (isActive(live))
                    throw new Error(`Bridge ${bridge.id} did not stop`);
                }
                // live keys the snapshot lacks (fabrics, sessions) must not mix in
                const replace = identity ? [bridge.id] : [];
                const icons = path.join(storageLocation, "bridge-icons");
                if (icon && fs.existsSync(icons)) {
                  for (const name of fs.readdirSync(icons)) {
                    if (path.parse(name).name === bridge.id) {
                      const relative = path.join("bridge-icons", name);
                      validateRestoreTarget(storageLocation, relative);
                      replace.push(relative);
                    }
                  }
                }
                install(replace);
              };
              const saveBridge = () => bridgeStorage.add(data);
              if (options.includeMappings !== false) {
                await mappingStorage.restoreMappings(
                  bridge.id,
                  requests,
                  saveBridge,
                  stopAndInstall,
                );
              } else {
                await stopAndInstall();
                await saveBridge();
              }
            },
          );
          existingIds.add(bridge.id);
          bridgesRestored++;
          mappingsRestored += requests.length;
          if (identity) {
            identitiesRestored++;
            if (Object.hasOwn(identityRecords, bridge.id)) {
              identityStorage.restoreBridgeIdentities(
                bridge.id,
                identityRecords[bridge.id],
              );
              // they belong to the pairing files, no wait for the exit
              await identityStorage.flush().catch((e) => {
                errors.push({
                  bridgeId: bridge.id,
                  error: `Could not store the device identities of bridge ${bridge.name}, restore this backup again: ${e instanceof Error ? e.message : e}`,
                });
              });
            }
          } else if (restoreIdentity) skipIdentity(bridge, "missing");
          if (icon) iconsRestored++;
        } catch (error) {
          if (wasActive && !(error instanceof AggregateError))
            resumeBridge(live);
          throw error;
        }
      } catch (e) {
        errors.push({
          bridgeId: bridge?.id,
          error: e instanceof Error ? e.message : "Unknown error",
        });
      }
    }

    let appRestored = false;
    const wantsAppData =
      options.restoreAppData === true && !!backupData.includesIdentity;
    if (wantsAppData && errors.length > 0) {
      if (appEntries(zipDirectory).length > 0) {
        errors.push({
          bridgeId: "app",
          error: "App-wide data was not restored because a bridge failed",
        });
      }
    } else if (wantsAppData) {
      try {
        appRestored = await restoreAppFiles(
          zipDirectory,
          storageLocation,
          bridgeService,
        );
      } catch (e) {
        errors.push({
          bridgeId: "app",
          error: e instanceof Error ? e.message : "Unknown error",
        });
      }
    }

    // The running storages would write their stale memory over the restored
    // app files, so the restart is not left to the user. A stopped node keeps
    // its fabrics in memory too, a start would run them instead of the
    // restored identity.
    const restarting = appRestored || identitiesRestored > 0;
    res.status(bridgesRestored === 0 && errors.length > 0 ? 207 : 200).json({
      bridgesRestored,
      bridgesSkipped,
      mappingsRestored,
      identitiesRestored,
      identitiesSkipped,
      iconsRestored,
      errors,
      restartRequired:
        bridgesRestored > 0 || identitiesRestored > 0 || appRestored,
      restarting,
    });
    if (restarting) scheduleRestart();
  }

  router.get("/download", async (req, res) => {
    try {
      const includeIdentity = req.query.includeIdentity === "true";
      const bridges = bridgeStorage.bridges as BridgeData[];
      if (includeIdentity)
        FilePluginStorage.flushPending(
          storageLocation,
          bridges.map((b) => b.id),
        );
      const entityMappings: Record<string, unknown[]> = Object.create(null);

      for (const bridge of bridges) {
        const mappings = mappingStorage.getMappingsForBridge(bridge.id);
        if (mappings.length > 0) {
          entityMappings[bridge.id] = mappings;
        }
      }

      // Check if bridge icons exist before creating backupData
      let includesIcons = false;
      const iconsDir = path.join(storageLocation, "bridge-icons");
      if (includeIdentity && fs.existsSync(iconsDir)) {
        const iconFiles = fs.readdirSync(iconsDir);
        includesIcons = iconFiles.some((iconFile) => {
          const bridgeId = iconFile.split(".")[0];
          return bridges.some((b) => b.id === bridgeId);
        });
      }

      const backupData: BackupData = {
        version: 2,
        bridgeVersion: BRIDGE_SCHEMA_VERSION,
        createdAt: new Date().toISOString(),
        bridges,
        entityMappings,
        includesIdentity: includeIdentity,
        includesIcons,
      };

      const archive = archiver("zip", { zlib: { level: 9 } });
      archive.on("error", () => res.destroy());
      const dateStr = new Date().toISOString().split("T")[0];
      const filename = includeIdentity
        ? `hamh-full-backup-${dateStr}.zip`
        : `hamh-backup-${dateStr}.zip`;

      res.setHeader("Content-Type", "application/zip");
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="${filename}"`,
      );

      archive.pipe(res);
      archive.append(JSON.stringify(backupData, null, 2), {
        name: "backup.json",
      });
      archive.append(
        `Home Assistant Matter Hub Backup\nCreated: ${backupData.createdAt}\nBridges: ${bridges.length}\nIncludes Identity: ${includeIdentity}\nIncludes Icons: ${includesIcons}\n\n${includeIdentity ? FULL_BACKUP_WARNING : "WARNING: This backup does NOT include Matter identity data. Bridges will need to be re-commissioned after restore."}\n`,
        { name: "README.txt" },
      );

      // The manager's per-bridge plugin state (enabled flags) lives at the
      // storage root, outside the identity directory, so it travels
      // explicitly (#439).
      for (const bridge of bridges) {
        const pluginState = pluginStateFilePath(storageLocation, bridge.id);
        if (fs.existsSync(pluginState)) {
          archive.file(pluginState, { name: `plugin-state/${bridge.id}.json` });
        }
      }

      if (includeIdentity) {
        for (const bridge of bridges) {
          const bridgeStoragePath = path.join(storageLocation, bridge.id);
          if (fs.existsSync(bridgeStoragePath)) {
            archive.directory(
              bridgeStoragePath,
              `identity/${bridge.id}`,
              skipMatterRuntimeFiles,
            );
          } else {
            log.warn(
              `Backup has no Matter identity for bridge ${bridge.name} (${bridge.id}), no storage found`,
            );
          }
        }
        archiveSecretFiles(
          archive,
          storageLocation,
          bridges.map((b) => b.id),
        );

        // Include bridge icons
        if (includesIcons) {
          const iconFiles = fs.readdirSync(iconsDir);
          for (const iconFile of iconFiles) {
            const bridgeId = iconFile.split(".")[0];
            if (bridges.some((b) => b.id === bridgeId)) {
              const iconPath = path.join(iconsDir, iconFile);
              archive.file(iconPath, { name: `bridge-icons/${iconFile}` });
            }
          }
        }
      }

      await archive.finalize();
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Failed to create backup";
      res.status(500).json({ error: message });
    }
  });

  router.post(
    "/restore/preview",
    upload.single("file"),
    async (req: MulterRequest, res) => {
      try {
        if (!req.file) {
          res.status(400).json({ error: "No file uploaded" });
          return;
        }

        const { backupData, zipDirectory } = await extractBackupData(
          req.file.buffer,
        );
        const existingIds = new Set(bridgeStorage.bridges.map((b) => b.id));
        const identityRecords =
          backupData.includesIdentity &&
          backupData.bridges.length <= MAX_COMPARED_BRIDGES
            ? await readIdentityRecords(zipDirectory)
            : {};
        const files = zipDirectory.files.map((f) => f.path);

        const preview = {
          version: backupData.version,
          createdAt: backupData.createdAt,
          includesIdentity: backupData.includesIdentity ?? false,
          includesAppData:
            !!backupData.includesIdentity &&
            appEntries(zipDirectory).length > 0,
          bridges: backupData.bridges.map((bridge: BridgeData) => {
            const own = ownMappings(backupData, bridge.id);
            const mappings = Array.isArray(own) ? own : undefined;
            return {
              id: bridge.id,
              name: bridge.name,
              port: bridge.port,
              exists: existingIds.has(bridge.id),
              hasMappings: !!mappings,
              mappingCount: mappings?.length ?? 0,
              savedDevices: Object.hasOwn(identityRecords, bridge.id)
                ? checkSavedDevices(
                    bridge,
                    identityRecords[bridge.id] as Record<
                      string,
                      IdentityRecord
                    >,
                    mappings,
                    files,
                    haRegistry.entities,
                  )
                : undefined,
            };
          }),
        };

        res.json(preview);
      } catch (error) {
        const message =
          error instanceof Error
            ? error.message
            : "Failed to parse backup file";
        res.status(400).json({ error: message });
      }
    },
  );

  router.post(
    "/restore",
    upload.single("file"),
    async (req: MulterRequest, res) => {
      try {
        if (!req.file) {
          res.status(400).json({ error: "No file uploaded" });
          return;
        }

        const options = JSON.parse(req.body.options || "{}") as RestoreOptions;
        await restore(req.file.buffer, options, res);
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "Failed to restore backup";
        res.status(400).json({ error: message });
      }
    },
  );

  router.post("/restart", async (_, res) => {
    if (restoring) {
      res.status(409).json({ error: "A restore is already in progress" });
      return;
    }
    res.json({ message: "Restarting application..." });
    scheduleRestart();
  });

  // --- Snapshot management endpoints ---

  router.get("/snapshots", async (_, res) => {
    try {
      const backups = backupService.listBackups();
      res.json(backups);
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Failed to list backups";
      res.status(500).json({ error: message });
    }
  });

  router.post("/snapshots/create", async (_, res) => {
    try {
      const metadata = await backupService.createBackup(false);
      res.json(metadata);
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Failed to create backup";
      res.status(500).json({ error: message });
    }
  });

  router.get("/snapshots/:filename/download", async (req, res) => {
    try {
      const filepath = backupService.getBackupPath(req.params.filename);
      if (!filepath) {
        res.status(404).json({ error: "Backup not found" });
        return;
      }
      res.setHeader("Content-Type", "application/zip");
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="${req.params.filename}"`,
      );
      const stream = fs.createReadStream(filepath);
      // An unhandled stream error (a file deleted meanwhile) exits the process
      stream.on("error", () => res.destroy());
      stream.pipe(res);
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Failed to download backup";
      res.status(500).json({ error: message });
    }
  });

  router.post("/snapshots/:filename/restore", async (req, res) => {
    try {
      const filepath = backupService.getBackupPath(req.params.filename);
      if (!filepath) {
        res.status(404).json({ error: "Backup not found" });
        return;
      }

      await restore(
        fs.readFileSync(filepath),
        (req.body || {}) as RestoreOptions,
        res,
      );
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : "Failed to restore from snapshot";
      res.status(400).json({ error: message });
    }
  });

  router.delete("/snapshots/:filename", async (req, res) => {
    try {
      const deleted = backupService.deleteBackup(req.params.filename);
      if (!deleted) {
        res.status(404).json({ error: "Backup not found" });
        return;
      }
      res.json({ success: true });
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Failed to delete backup";
      res.status(500).json({ error: message });
    }
  });

  // --- Backup settings endpoints ---

  router.get("/settings", async (_, res) => {
    try {
      res.json(settingsStorage.backupSettings);
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Failed to get settings";
      res.status(500).json({ error: message });
    }
  });

  router.put("/settings", async (req, res) => {
    try {
      const { autoBackup, backupRetentionCount } = (req.body ?? {}) as {
        autoBackup?: unknown;
        backupRetentionCount?: unknown;
      };
      const next: Partial<BackupSettings> = {};
      if (autoBackup !== undefined) {
        if (typeof autoBackup !== "boolean") {
          res.status(400).json({ error: "autoBackup must be a boolean" });
          return;
        }
        next.autoBackup = autoBackup;
      }
      if (backupRetentionCount !== undefined) {
        // Same bounds as the settings form; anything else used to be stored
        // as-is and could make retention delete every backup.
        if (
          typeof backupRetentionCount !== "number" ||
          !Number.isInteger(backupRetentionCount) ||
          backupRetentionCount < 1 ||
          backupRetentionCount > 100
        ) {
          res.status(400).json({
            error: "backupRetentionCount must be an integer between 1 and 100",
          });
          return;
        }
        next.backupRetentionCount = backupRetentionCount;
      }
      await settingsStorage.setBackupSettings(next);
      res.json(settingsStorage.backupSettings);
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Failed to update settings";
      res.status(500).json({ error: message });
    }
  });

  // multer reports an oversized upload through next(err)
  router.use(
    (
      err: unknown,
      _req: Request,
      res: express.Response,
      _next: express.NextFunction,
    ) => {
      res.status(err instanceof multer.MulterError ? 413 : 400).json({
        error: err instanceof Error ? err.message : "Upload failed",
      });
    },
  );

  return router;
}

interface ExtractedBackup {
  backupData: BackupData;
  zipDirectory: unzipper.CentralDirectory;
}

// Own keys only: "__proto__" or "constructor" would hand back an
// Object.prototype member.
function ownMappings(data: BackupData, bridgeId: string): unknown {
  return Object.hasOwn(data.entityMappings ?? {}, bridgeId)
    ? data.entityMappings[bridgeId]
    : undefined;
}

const totalTooLarge = () =>
  new Error(
    `Invalid backup: the archive contents are larger than ${MAX_TOTAL_BYTES / 1024 / 1024} MB`,
  );

async function extractBackupData(buffer: Buffer): Promise<ExtractedBackup> {
  const directory = await unzipper.Open.buffer(buffer);
  // An honest oversized archive is refused before anything is written. A size
  // of 0xffffffff without zip64 data comes back undefined and would turn every
  // total check below into a NaN compare.
  let declared = 0;
  for (const file of directory.files) {
    const size: unknown = file.uncompressedSize;
    if (typeof size !== "number" || !Number.isFinite(size) || size < 0) {
      throw new Error(`Invalid backup: ${file.path} has no valid size`);
    }
    declared += size;
  }
  if (declared > MAX_TOTAL_BYTES) throw totalTooLarge();
  const total = { bytes: 0 };
  for (const file of directory.files) archiveTotals.set(file, total);
  const backupFile = directory.files.find(
    (f: { path: string }) => f.path === "backup.json",
  );
  if (!backupFile) {
    throw new Error("Invalid backup: backup.json not found");
  }
  const content = await readEntry(backupFile);
  const data = JSON.parse(content.toString()) as BackupData;
  if (!Array.isArray(data?.bridges))
    throw new Error("Invalid backup: expected a bridges array");
  if (
    data.entityMappings !== undefined &&
    (!data.entityMappings ||
      typeof data.entityMappings !== "object" ||
      Array.isArray(data.entityMappings))
  )
    throw new Error("Invalid backup: expected entity mappings by bridge");
  return { backupData: data, zipDirectory: directory };
}

// The declared size comes from the archive, so the inflated bytes are counted
// too. The archive total takes the larger of both.
async function readEntry(file: unzipper.File): Promise<Buffer> {
  const total = archiveTotals.get(file) ?? { bytes: 0 };
  const tooLarge = () =>
    new Error(
      `Invalid backup: ${file.path} is larger than ${MAX_ENTRY_BYTES / 1024 / 1024} MB`,
    );
  if (file.uncompressedSize > MAX_ENTRY_BYTES) throw tooLarge();
  if (total.bytes + file.uncompressedSize > MAX_TOTAL_BYTES) {
    throw totalTooLarge();
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of file.stream()) {
    size += chunk.length;
    if (size > MAX_ENTRY_BYTES) throw tooLarge();
    if (total.bytes + size > MAX_TOTAL_BYTES) throw totalTooLarge();
    chunks.push(chunk);
  }
  total.bytes += Math.max(size, file.uncompressedSize);
  return Buffer.concat(chunks);
}

// The store migrations run on a whole store, so the record goes through a
// throwaway one.
async function migrateBridge(
  bridge: BridgeData,
  version: number,
): Promise<BridgeData> {
  const backend = new StorageBackendMemory();
  backend.initialize();
  const storage = new StorageContext(backend, ["bridges"]);
  await storage.set("ids", [bridge.id]);
  await storage.set(bridge.id, bridge as unknown as Record<string, string>);
  while (bridgeMigrations[version]) {
    version = await bridgeMigrations[version](storage);
  }
  return (await storage.get(bridge.id)) as unknown as BridgeData;
}

function resolveWithin(baseDir: string, relative: string): string | null {
  if (relative.length === 0 || path.isAbsolute(relative)) {
    return null;
  }
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, relative);
  if (!resolvedTarget.startsWith(resolvedBase + path.sep)) {
    return null;
  }
  return resolvedTarget;
}

function validateRestoreTarget(base: string, relative: string): void {
  const parts = relative.split(path.sep);
  let target = base;
  for (const [index, name] of parts.entries()) {
    target = path.join(target, name);
    const stat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (
      stat &&
      !(index === parts.length - 1 ? stat.isFile() : stat.isDirectory())
    ) {
      throw new Error(
        `Cannot restore over non-file or unsafe path: ${relative}`,
      );
    }
  }
}

// install(replace) moves each replaced directory aside whole first, so files
// the archive lacks do not survive. Rollback brings the directory back.
async function withStagedFiles<T>(
  storageLocation: string,
  stage: (dir: string) => Promise<T>,
  apply: (
    install: (replace?: readonly string[]) => void,
    staged: T,
  ) => Promise<void>,
): Promise<T> {
  const work = fs.mkdtempSync(path.join(storageLocation, ".restore-"));
  const incoming = path.join(work, "incoming");
  const previous = path.join(work, "previous");
  const undo: Array<() => void> = [];
  let keepWork = false;
  try {
    fs.mkdirSync(incoming, { mode: 0o700 });
    fs.mkdirSync(previous, { mode: 0o700 });
    const staged = await stage(incoming);
    const files = fs
      .readdirSync(incoming, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) =>
        path.relative(incoming, path.join(entry.parentPath, entry.name)),
      );
    for (const file of files) validateRestoreTarget(storageLocation, file);
    await apply((replace = []) => {
      for (const dir of replace) {
        const target = path.join(storageLocation, dir);
        if (!fs.existsSync(target)) continue;
        const saved = path.join(previous, dir);
        fs.mkdirSync(path.dirname(saved), { recursive: true });
        fs.renameSync(target, saved);
        undo.push(() => {
          fs.rmSync(target, { recursive: true, force: true });
          fs.renameSync(saved, target);
        });
      }
      for (const file of files) {
        validateRestoreTarget(storageLocation, file);
        const target = path.join(storageLocation, file);
        const saved = path.join(previous, file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        const exists = fs.existsSync(target);
        // Keep the old inode so rollback needs no additional disk space for its contents.
        if (exists) {
          fs.mkdirSync(path.dirname(saved), { recursive: true });
          try {
            fs.linkSync(target, saved);
          } catch {
            // exFAT and some network shares have no hard links
            fs.copyFileSync(target, saved);
          }
        }
        fs.renameSync(path.join(incoming, file), target);
        undo.push(() => {
          if (exists) fs.renameSync(saved, target);
          else fs.unlinkSync(target);
        });
      }
    }, staged);
    return staged;
  } catch (error) {
    const rollbackErrors: unknown[] = [];
    for (const revert of undo.reverse()) {
      try {
        revert();
      } catch (e) {
        rollbackErrors.push(e);
      }
    }
    if (rollbackErrors.length > 0) {
      keepWork = true;
      // out of reach of the stale sweep at the next start
      let kept = path.join(
        storageLocation,
        path.basename(work).replace(".restore-", ".restore-failed-"),
      );
      try {
        fs.renameSync(work, kept);
      } catch {
        kept = work;
      }
      throw new AggregateError(
        [error, ...rollbackErrors],
        `Restore rollback failed. Recovery files remain in ${kept}`,
      );
    }
    throw error;
  } finally {
    if (!keepWork) {
      try {
        fs.rmSync(work, { recursive: true, force: true });
      } catch (e) {
        log.warn("Could not remove staged restore files:", e);
      }
    }
  }
}

function isActive(bridge: Bridge): boolean {
  return (
    bridge.data.status === BridgeStatus.Running ||
    bridge.data.status === BridgeStatus.Starting
  );
}

function resumeBridge(bridge: Bridge): void {
  if (isActive(bridge)) return;
  void bridge
    .start()
    .catch((error) =>
      log.error(
        `Could not resume bridge ${bridge.id} after restore failed:`,
        error,
      ),
    );
}

async function restoreIdentityFiles(
  zipDirectory: unzipper.CentralDirectory,
  bridgeId: string,
  storageLocation: string,
): Promise<boolean> {
  const identityPrefix = `identity/${bridgeId}/`;
  // Older backups still carry the lock of the process that made them.
  const identityFiles = zipDirectory.files.filter(
    (f: { path: string; type: string }) =>
      f.path.startsWith(identityPrefix) &&
      f.type === "File" &&
      !MATTER_RUNTIME_FILES.has(f.path.substring(identityPrefix.length)),
  );

  if (identityFiles.length === 0) {
    return false;
  }

  const targetDir = path.join(storageLocation, bridgeId);
  fs.mkdirSync(targetDir, { recursive: true });

  for (const file of identityFiles) {
    const relativePath = file.path.substring(identityPrefix.length);
    const targetPath = resolveWithin(targetDir, relativePath);
    if (!targetPath) {
      throw new Error(
        `Refusing to restore identity file with unsafe path: ${file.path}`,
      );
    }
    const targetDirPath = path.dirname(targetPath);

    fs.mkdirSync(targetDirPath, { recursive: true });

    fs.writeFileSync(targetPath, await readEntry(file), { mode: 0o600 });
  }

  return true;
}

const IDENTITY_RECORDS_ENTRY = "app/entity-identities.data";

// The entity identity records by bridge id. Without them the pairing files
// still work, so a broken file only costs a warning.
async function readIdentityRecords(
  zipDirectory: unzipper.CentralDirectory,
): Promise<Record<string, unknown>> {
  const entry = zipDirectory.files.find(
    (f: { path: string; type: string }) =>
      f.path === IDENTITY_RECORDS_ENTRY && f.type === "File",
  );
  if (!entry) {
    return {};
  }
  try {
    const { identities } = JSON.parse((await readEntry(entry)).toString());
    if (!identities) throw new Error("No identities in the file");
    return identities;
  } catch (e) {
    log.warn("Could not read the entity identities of the backup:", e);
    return {};
  }
}

// Plugin configs of a bridge, plugin-<bridgeId>-<plugin>.json at the storage
// root. They hold credentials, so only full backups carry them.
async function restorePluginConfigs(
  zipDirectory: unzipper.CentralDirectory,
  bridgeId: string,
  storageLocation: string,
  bridges: BridgeData[],
): Promise<void> {
  const prefix = `plugins/plugin-${bridgeId}-`;
  const otherPrefixes = bridges.flatMap((bridge) =>
    typeof bridge?.id === "string" && bridge.id.startsWith(`${bridgeId}-`)
      ? [`plugins/plugin-${bridge.id}-`]
      : [],
  );
  for (const file of zipDirectory.files) {
    const name = file.path.slice("plugins/".length);
    if (
      file.type !== "File" ||
      !file.path.startsWith(prefix) ||
      otherPrefixes.some((otherPrefix) => file.path.startsWith(otherPrefix)) ||
      !name.endsWith(".json")
    ) {
      continue;
    }
    const targetPath = name.includes("/")
      ? null
      : resolveWithin(storageLocation, name);
    if (!targetPath) {
      throw new Error(
        `Refusing to restore plugin file with unsafe path: ${file.path}`,
      );
    }
    fs.writeFileSync(targetPath, await readEntry(file), { mode: 0o600 });
  }
}

// Without the identity records, they come back with the pairing of their bridge.
// The whole file would take the ones of every other bridge away.
function appEntries(zipDirectory: unzipper.CentralDirectory): unzipper.File[] {
  return zipDirectory.files.filter(
    (file) =>
      file.type === "File" &&
      file.path !== IDENTITY_RECORDS_ENTRY &&
      (file.path === PLUGIN_CONFIGS_ENTRY ||
        APP_BACKUP_FILES.some((name) => file.path === `app/${name}`)),
  );
}

// Lock PINs and login live in the app namespace that the running storages
// rewrite from memory, so every bridge stops first and the restart follows.
async function restoreAppFiles(
  zipDirectory: unzipper.CentralDirectory,
  storageLocation: string,
  bridgeService: BridgeService,
): Promise<boolean> {
  const entries = appEntries(zipDirectory);
  if (entries.length === 0) {
    return false;
  }
  const stopped: Bridge[] = [];
  try {
    await withStagedFiles(
      storageLocation,
      async (dir) => {
        fs.mkdirSync(path.join(dir, "app"));
        for (const entry of entries) {
          if (entry.path === PLUGIN_CONFIGS_ENTRY) {
            // When restoring app data from a backup, copy settings only for installed plugins. Never add packages or change autoLoad.
            const configs = JSON.parse((await readEntry(entry)).toString());
            if (
              !configs ||
              typeof configs !== "object" ||
              Array.isArray(configs)
            )
              throw new Error("Invalid plugin configs");
            const plugins = new PluginRegistry(storageLocation).getAll();
            let changed = false;
            for (const plugin of plugins) {
              if (!Object.hasOwn(configs, plugin.packageName)) continue;
              const config = configs[plugin.packageName];
              if (
                !config ||
                typeof config !== "object" ||
                Array.isArray(config)
              )
                throw new Error(`Invalid config for ${plugin.packageName}`);
              plugin.config = config;
              changed = true;
            }
            if (changed)
              fs.writeFileSync(
                path.join(dir, PLUGIN_REGISTRY_FILE),
                JSON.stringify(plugins, null, 2),
                { mode: 0o600 },
              );
            continue;
          }
          fs.writeFileSync(path.join(dir, entry.path), await readEntry(entry), {
            mode: 0o600,
          });
        }
      },
      async (install) => {
        const active = bridgeService.bridges.filter(isActive);
        stopped.push(...active);
        const results = await Promise.allSettled(
          active.map((bridge) => bridge.stop()),
        );
        if (
          bridgeService.bridges.some(isActive) ||
          results.some((result) => result.status === "rejected")
        ) {
          throw new Error(
            "Lock PINs and login were not restored because a bridge did not stop. Stop all bridges and restore again.",
          );
        }
        install();
      },
    );
  } catch (error) {
    if (!(error instanceof AggregateError)) {
      for (const bridge of stopped) resumeBridge(bridge);
    }
    throw error;
  }
  return true;
}

// The disabled-plugins choice of a bridge, written back to the manager's
// per-bridge state file (#439). The target path is sanitized by
// pluginStateFilePath, the zip entry is matched exactly.
async function restorePluginState(
  zipDirectory: unzipper.CentralDirectory,
  bridgeId: string,
  storageLocation: string,
): Promise<boolean> {
  const entry = zipDirectory.files.find(
    (f: { path: string; type: string }) =>
      f.path === `plugin-state/${bridgeId}.json` && f.type === "File",
  );
  if (!entry) {
    return false;
  }
  fs.writeFileSync(
    pluginStateFilePath(storageLocation, bridgeId),
    await readEntry(entry),
    { mode: 0o600 },
  );
  return true;
}

async function restoreBridgeIcon(
  zipDirectory: unzipper.CentralDirectory,
  bridgeId: string,
  storageLocation: string,
): Promise<boolean> {
  const iconPrefix = "bridge-icons/";
  const iconFiles = zipDirectory.files.filter(
    (f: { path: string; type: string }) =>
      f.path.startsWith(iconPrefix) &&
      f.path.split("/")[1]?.startsWith(`${bridgeId}.`) &&
      f.type === "File",
  );

  if (iconFiles.length === 0) {
    return false;
  }

  const iconsDir = path.join(storageLocation, "bridge-icons");
  fs.mkdirSync(iconsDir, { recursive: true });

  for (const file of iconFiles) {
    const fileName = file.path.substring(iconPrefix.length);
    const targetPath = fileName.includes("/")
      ? null
      : resolveWithin(iconsDir, fileName);
    if (!targetPath) {
      throw new Error(
        `Refusing to restore bridge icon with unsafe path: ${file.path}`,
      );
    }

    fs.writeFileSync(targetPath, await readEntry(file), { mode: 0o600 });
  }

  return true;
}
