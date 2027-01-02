import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { BridgeData } from "@home-assistant-matter-hub/common";
import { Environment, Logger, VariableService } from "@matter/general";
import { StorageService } from "@matter/main";
import archiver from "archiver";
import express from "express";
import unzipper from "unzipper";
import { afterAll, describe, expect, it, vi } from "vitest";
import { FilePluginStorage } from "../plugins/plugin-storage.js";
import type { BackupService } from "../services/backup/backup-service.js";
import type { BridgeService } from "../services/bridges/bridge-service.js";
import type { HomeAssistantRegistry } from "../services/home-assistant/home-assistant-registry.js";
import type { AppSettingsStorage } from "../services/storage/app-settings-storage.js";
import { AppStorage } from "../services/storage/app-storage.js";
import type { BridgeStorage } from "../services/storage/bridge-storage.js";
import { EntityIdentityStorage } from "../services/storage/entity-identity-storage.js";
import type { EntityMappingStorage } from "../services/storage/entity-mapping-storage.js";
import { backupApi } from "./backup-api.js";

// #439 review: the manager's per-bridge plugin-state file lives at the storage
// root, outside the identity directory the backup archives, so it has to be
// carried explicitly or a clean restore forgets which plugins were disabled.

const dir = mkdtempSync(join(tmpdir(), "hamh-backup-api-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// A restore that brings back app files sends a real SIGTERM 500 ms later,
// which kills the test worker when the file runs slow. Not restored at the end,
// a timer from the last tests can still be pending then.
const kill = vi.spyOn(process, "kill").mockImplementation(() => true);

const ID = "0123456789abcdef0123456789abcdef";
const testBridge = {
  id: ID,
  name: "Bridge One",
  port: 5540,
  filter: { include: [], exclude: [] },
  basicInformation: {},
};
const bridgeStorage = {
  bridges: [testBridge],
  add: async () => {},
} as unknown as BridgeStorage;
const noBridges = {
  bridges: [],
  get: () => undefined,
} as unknown as BridgeService;
const mappingStorage = {
  getMappingsForBridge: () => [],
  restoreMappings: async (
    _id: string,
    _requests: unknown[],
    save: () => Promise<void>,
    beforeWrite: () => Promise<void>,
  ) => beforeWrite().then(save),
} as unknown as EntityMappingStorage;

const noIdentities = {
  flush: async () => {},
} as unknown as EntityIdentityStorage;
const noEntities = { entities: {} } as unknown as HomeAssistantRegistry;

async function withRouter(
  fn: (base: string) => Promise<void>,
  settingsStorage = {} as unknown as AppSettingsStorage,
  bridgeService = noBridges,
  storage = bridgeStorage,
  storageLocation = dir,
  identityStorage = noIdentities,
  haRegistry = noEntities,
): Promise<void> {
  const app = express();
  app.use(express.json());
  app.use(
    "/backup",
    backupApi(
      storage,
      mappingStorage,
      storageLocation,
      {} as unknown as BackupService,
      settingsStorage,
      bridgeService,
      identityStorage,
      haRegistry,
    ),
  );
  const server = app.listen(0);
  try {
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const { port } = server.address() as AddressInfo;
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe("plugin state in backup and restore (#439 review)", () => {
  it("round-trips the plugin-state file through download and restore", async () => {
    const stateFile = join(dir, `plugin-state-${ID}.json`);
    writeFileSync(stateFile, JSON.stringify({ camera: false }));
    const configFile = join(dir, `plugin-${ID}-vesync.json`);
    const plugin = new FilePluginStorage(dir, ID, "vesync");
    await plugin.set("password", "p");
    const registry = join(dir, "installed-plugins.json");
    const installed = {
      packageName: "external",
      autoLoad: true,
      installedAt: 1,
      config: { token: "saved" },
    };
    writeFileSync(
      registry,
      JSON.stringify([installed, { ...installed, packageName: "removed" }]),
    );
    const icons = join(dir, "bridge-icons");
    mkdirSync(icons, { recursive: true });
    writeFileSync(join(icons, `${ID}.png`), "new");
    const lockFile = join(dir, "app", "lock-credentials.data");
    mkdirSync(join(dir, "app"), { recursive: true });
    writeFileSync(lockFile, "pins");
    await withRouter(async (base) => {
      const res = await fetch(`${base}/backup/download?includeIdentity=true`);
      expect(res.status).toBe(200);
      const zip = Buffer.from(await res.arrayBuffer());

      // The clean restore: the disabled state is gone from disk.
      unlinkSync(stateFile);
      unlinkSync(configFile);
      unlinkSync(join(icons, `${ID}.png`));
      writeFileSync(join(icons, `${ID}.jpg`), "stale");
      writeFileSync(
        registry,
        JSON.stringify([{ ...installed, autoLoad: false, config: {} }]),
      );
      unlinkSync(lockFile);

      const form = new FormData();
      form.append("file", new Blob([zip]), "backup.zip");
      form.append(
        "options",
        JSON.stringify({ overwriteExisting: true, restoreAppData: true }),
      );
      const restore = await fetch(`${base}/backup/restore`, {
        method: "POST",
        body: form,
      });
      expect(restore.status).toBe(200);

      expect(existsSync(stateFile)).toBe(true);
      expect(JSON.parse(readFileSync(stateFile, "utf-8"))).toEqual({
        camera: false,
      });
      expect(readFileSync(configFile, "utf-8")).toContain("password");
      expect(readFileSync(lockFile, "utf-8")).toBe("pins");
      expect(readdirSync(icons)).toEqual([`${ID}.png`]);
      expect(JSON.parse(readFileSync(registry, "utf8"))).toEqual([
        { ...installed, autoLoad: false },
      ]);
    });
  });
});

describe("backup settings validation", () => {
  it("rejects values the settings form cannot send and stores valid ones", async () => {
    const stored: unknown[] = [];
    const settingsStorage = {
      backupSettings: { autoBackup: true, backupRetentionCount: 5 },
      setBackupSettings: async (next: unknown) => {
        stored.push(next);
      },
    } as unknown as AppSettingsStorage;
    await withRouter(async (base) => {
      const put = (body: unknown) =>
        fetch(`${base}/backup/settings`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
      for (const body of [
        { backupRetentionCount: "abc" },
        { backupRetentionCount: 0 },
        { backupRetentionCount: 2.5 },
        { backupRetentionCount: 101 },
        { backupRetentionCount: null },
        { autoBackup: "yes" },
      ]) {
        expect((await put(body)).status).toBe(400);
      }
      expect(stored).toHaveLength(0);

      expect((await put({ backupRetentionCount: 3, extra: 1 })).status).toBe(
        200,
      );
      expect(stored).toEqual([{ backupRetentionCount: 3 }]);
    }, settingsStorage);
  });
});

describe("mapping restore keeps every field", () => {
  // These were missing from the hand-written restore lists before.
  const mapping = {
    entityId: "vacuum.robo",
    customName: "Robo",
    customProductName: "S8",
    customVendorName: "Roborock",
    customSerialNumber: "SN1",
    customVendorId: 4660,
    chargingStateEntity: "binary_sensor.robo_charging",
    currentRoomEntity: "sensor.robo_room",
    cleanedAreaEntity: "sensor.robo_area",
    disableCustomAreaRoomModes: true,
    coverExposeAsDimmableLight: true,
    selectExposeAsSwitch: true,
    selectSwitchOnOption: "on",
    selectSwitchOffOption: "off",
    updateThrottleMs: 500,
    climateKeepModeOnIdle: true,
    climateForceTurnOn: true,
    climateExposeFan: true,
    fanRestoreSpeedOnPowerOn: true,
  };

  it.each(["upload", "snapshot"])("via %s restore", async (path) => {
    const restored: unknown[] = [];
    const storage = {
      getMappingsForBridge: () => [mapping],
      restoreMappings: async (
        _id: string,
        requests: unknown[],
        save: () => Promise<void>,
        beforeWrite: () => Promise<void>,
      ) => {
        await beforeWrite();
        await save();
        restored.push(...requests);
      },
    } as unknown as EntityMappingStorage;
    const zipPath = join(dir, `mappings-${path}.zip`);
    const app = express();
    app.use(express.json());
    app.use(
      "/backup",
      backupApi(
        bridgeStorage,
        storage,
        dir,
        { getBackupPath: () => zipPath } as unknown as BackupService,
        {} as unknown as AppSettingsStorage,
        noBridges,
        noIdentities,
        noEntities,
      ),
    );
    const server = app.listen(0);
    try {
      await new Promise<void>((resolve) => server.once("listening", resolve));
      const { port } = server.address() as AddressInfo;
      const base = `http://127.0.0.1:${port}`;
      const zip = Buffer.from(
        await (await fetch(`${base}/backup/download`)).arrayBuffer(),
      );
      let res: Response;
      if (path === "upload") {
        const form = new FormData();
        form.append("file", new Blob([zip]), "backup.zip");
        form.append("options", JSON.stringify({ overwriteExisting: true }));
        res = await fetch(`${base}/backup/restore`, {
          method: "POST",
          body: form,
        });
      } else {
        writeFileSync(zipPath, zip);
        res = await fetch(`${base}/backup/snapshots/x.zip/restore`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ overwriteExisting: true }),
        });
      }
      expect(res.status).toBe(200);
      expect(restored).toEqual([{ ...mapping, bridgeId: ID }]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

async function zipOf(entries: Record<string, string>): Promise<Blob> {
  const archive = archiver("zip");
  const chunks: Buffer[] = [];
  archive.on("data", (c: Buffer) => chunks.push(c));
  for (const [name, content] of Object.entries(entries)) {
    archive.append(content, { name });
  }
  await archive.finalize();
  return new Blob([Buffer.concat(chunks)]);
}

function restoreForm(zip: Blob, options: object = {}) {
  const form = new FormData();
  form.append("file", zip, "backup.zip");
  form.append(
    "options",
    JSON.stringify({ overwriteExisting: true, ...options }),
  );
  return { method: "POST", body: form };
}

describe("restore input checks", () => {
  it("refuses a bridge id that leaves the storage directory", async () => {
    const legacyId = "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0";
    const storageLocation = join(dir, "a", "b");
    mkdirSync(storageLocation, { recursive: true });
    const zip = await zipOf({
      "backup.json": JSON.stringify({
        version: 2,
        bridges: [
          { id: "../../x", name: "Evil", port: 5540 },
          {
            id: legacyId,
            name: "Legacy",
            port: 5541,
            filter: { include: [], exclude: [] },
            basicInformation: {},
          },
        ],
        entityMappings: {},
        includesIdentity: true,
      }),
      "identity/../../x/keys": "k",
      [`identity/${legacyId}/keys`]: "k",
    });
    await withRouter(
      async (base) => {
        const res = await fetch(`${base}/backup/restore`, restoreForm(zip));
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.bridgesRestored).toBe(1);
        expect(
          body.errors.map((e: { bridgeId: string }) => e.bridgeId),
        ).toEqual(["../../x"]);
        expect(existsSync(join(dir, "x"))).toBe(false);
        expect(existsSync(join(storageLocation, legacyId, "keys"))).toBe(true);
      },
      undefined,
      undefined,
      undefined,
      storageLocation,
    );
  });

  it("migrates bridges from an older bridge schema", async () => {
    const added: BridgeData[] = [];
    const storage = {
      bridges: [],
      add: async (bridge: BridgeData) => {
        added.push(bridge);
      },
    } as unknown as BridgeStorage;
    const zip = await zipOf({
      "backup.json": JSON.stringify({
        version: 2,
        bridgeVersion: 5,
        bridges: [
          {
            id: ID,
            name: "Old",
            port: 5540,
            filter: { include: [], exclude: [] },
            basicInformation: {},
            featureFlags: {
              omitEventsInPriming: true,
              autoBatteryMapping: true,
            },
          },
        ],
        entityMappings: {},
      }),
    });
    await withRouter(
      async (base) => {
        const res = await fetch(`${base}/backup/restore`, restoreForm(zip));
        expect(res.status).toBe(200);
      },
      undefined,
      undefined,
      storage,
    );
    expect(added.map((b) => b.featureFlags)).toEqual([
      { autoBatteryMapping: true },
    ]);
  });

  it("refuses a bridge without basic information and a null entry", async () => {
    const added: BridgeData[] = [];
    const storage = {
      bridges: [],
      add: async (bridge: BridgeData) => {
        added.push(bridge);
      },
    } as unknown as BridgeStorage;
    const zip = await zipOf({
      "backup.json": JSON.stringify({
        version: 2,
        bridges: [
          { id: "handmade", name: "Hand", port: 5540 },
          { id: "nulled", name: "N", port: 5541, basicInformation: null },
          null,
          { ...testBridge, id: "badport", port: 65536 },
          { ...testBridge, id: "badmapping" },
          {
            id: ID,
            name: "Bridge One",
            port: 5542,
            filter: { include: [], exclude: [] },
            basicInformation: {},
          },
        ],
        entityMappings: { badmapping: [null] },
      }),
    });
    await withRouter(
      async (base) => {
        const res = await fetch(`${base}/backup/restore`, restoreForm(zip));
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.bridgesRestored).toBe(1);
        expect(
          body.errors.map((e: { bridgeId?: string }) => e.bridgeId),
        ).toEqual(["handmade", "nulled", undefined, "badport", "badmapping"]);
      },
      undefined,
      undefined,
      storage,
    );
    expect(added.map((b) => b.id)).toEqual([ID]);
  });

  it("rejects a backup.json larger than 50 MB", async () => {
    vi.spyOn(unzipper.Open, "buffer").mockResolvedValueOnce({
      files: [
        {
          path: "backup.json",
          type: "File",
          uncompressedSize: 60 * 1024 * 1024,
          buffer: async () => Buffer.from("{}"),
        },
      ],
    } as unknown as unzipper.CentralDirectory);
    await withRouter(async (base) => {
      const res = await fetch(
        `${base}/backup/restore/preview`,
        restoreForm(new Blob(["zip"])),
      );
      expect(res.status).toBe(400);
      expect((await res.json()).error).toMatch(/50 MB/);
    });
  });

  it("rejects an entry that inflates past its declared size", async () => {
    const stream = vi.fn(() =>
      Readable.from([
        Buffer.alloc(30 * 1024 * 1024),
        Buffer.alloc(30 * 1024 * 1024),
      ]),
    );
    vi.spyOn(unzipper.Open, "buffer").mockResolvedValueOnce({
      files: [
        { path: "backup.json", type: "File", uncompressedSize: 2, stream },
      ],
    } as unknown as unzipper.CentralDirectory);
    await withRouter(async (base) => {
      const res = await fetch(
        `${base}/backup/restore/preview`,
        restoreForm(new Blob(["zip"])),
      );
      expect(res.status).toBe(400);
      expect((await res.json()).error).toMatch(/50 MB/);
    });
    expect(stream).toHaveBeenCalledOnce();
  });

  it("rejects entries that inflate together past the archive cap", async () => {
    const backupJson = JSON.stringify({
      version: 2,
      bridges: [testBridge],
      entityMappings: {},
      includesIdentity: true,
    });
    const entry = (path: string, content: Buffer, declared: number) => ({
      path,
      type: "File",
      uncompressedSize: declared,
      stream: () => Readable.from([content]),
    });
    // the declared sizes stay under the cap, the last entry lies
    vi.spyOn(unzipper.Open, "buffer").mockResolvedValueOnce({
      files: [
        entry("backup.json", Buffer.from(backupJson), 2),
        ...["a", "b", "c", "d"].map((n) =>
          entry(`identity/${ID}/${n}`, Buffer.from("k"), 45 * 1024 * 1024),
        ),
        entry(`identity/${ID}/e`, Buffer.alloc(25 * 1024 * 1024), 1),
      ],
    } as unknown as unzipper.CentralDirectory);
    const storageLocation = join(dir, "total-cap");
    mkdirSync(storageLocation, { recursive: true });
    await withRouter(
      async (base) => {
        const res = await fetch(
          `${base}/backup/restore`,
          restoreForm(new Blob(["zip"])),
        );
        const body = await res.json();
        expect(body.errors[0].error).toMatch(/200 MB/);
      },
      undefined,
      undefined,
      undefined,
      storageLocation,
    );
  });

  it("rejects declared sizes over the archive cap before writing anything", async () => {
    const added: BridgeData[] = [];
    const storage = {
      bridges: [],
      add: async (bridge: BridgeData) => {
        added.push(bridge);
      },
    } as unknown as BridgeStorage;
    const backupJson = JSON.stringify({
      version: 2,
      bridges: [testBridge],
      entityMappings: {},
      includesIdentity: true,
    });
    const entry = (path: string, content: string) => ({
      path,
      type: "File",
      uncompressedSize: 45 * 1024 * 1024,
      stream: () => Readable.from([Buffer.from(content)]),
    });
    vi.spyOn(unzipper.Open, "buffer").mockResolvedValueOnce({
      files: [
        entry("backup.json", backupJson),
        ...["a", "b", "c", "d"].map((n) => entry(`identity/${ID}/${n}`, "k")),
      ],
    } as unknown as unzipper.CentralDirectory);
    const storageLocation = join(dir, "declared-cap");
    mkdirSync(storageLocation, { recursive: true });
    await withRouter(
      async (base) => {
        const res = await fetch(
          `${base}/backup/restore`,
          restoreForm(new Blob(["zip"])),
        );
        expect(res.status).toBe(400);
        expect((await res.json()).error).toMatch(/200 MB/);
      },
      undefined,
      undefined,
      storage,
      storageLocation,
    );
    expect(added).toEqual([]);
    expect(readdirSync(storageLocation)).toEqual([]);
  });

  it("ignores Object.prototype members for a bridge id like __proto__", async () => {
    const added: BridgeData[] = [];
    const storage = {
      bridges: [],
      add: async (bridge: BridgeData) => {
        added.push(bridge);
      },
    } as unknown as BridgeStorage;
    // raw JSON, an object literal would set the prototype instead of a key
    const zip = await zipOf({
      "backup.json": `{"version":2,"bridges":[{"id":"__proto__","name":"P","port":5540},{"id":"constructor","name":"C","port":5541,"filter":{"include":[],"exclude":[]},"basicInformation":{}}],"entityMappings":{"__proto__":{"entityId":"light.x"}}}`,
    });
    await withRouter(
      async (base) => {
        const res = await fetch(`${base}/backup/restore`, restoreForm(zip));
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.bridgesRestored).toBe(1);
        expect(
          body.errors.map((e: { bridgeId: string }) => e.bridgeId),
        ).toEqual(["__proto__"]);
      },
      undefined,
      undefined,
      storage,
    );
    expect(added.map((b) => b.id)).toEqual(["constructor"]);
  });

  it("refuses an entry whose size field reads 0xffffffff without zip64 data", async () => {
    const added: BridgeData[] = [];
    const storage = {
      bridges: [],
      add: async (bridge: BridgeData) => {
        added.push(bridge);
      },
    } as unknown as BridgeStorage;
    const zip = Buffer.from(
      await (
        await zipOf({
          "backup.json": JSON.stringify({
            version: 2,
            bridges: [testBridge],
            entityMappings: {},
            includesIdentity: true,
          }),
          [`identity/${ID}/keys`]: "k",
        })
      ).arrayBuffer(),
    );
    // uncompressed size of the last central directory header
    const header = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    zip.writeUInt32LE(0xffffffff, header + 24);
    const storageLocation = join(dir, "size-ffffffff");
    mkdirSync(storageLocation, { recursive: true });
    await withRouter(
      async (base) => {
        for (const route of ["restore", "restore/preview"]) {
          const res = await fetch(
            `${base}/backup/${route}`,
            restoreForm(new Blob([zip])),
          );
          expect(res.status).toBe(400);
          expect((await res.json()).error).toMatch(/Invalid backup/);
        }
      },
      undefined,
      undefined,
      storage,
      storageLocation,
    );
    expect(added).toEqual([]);
    expect(readdirSync(storageLocation)).toEqual([]);
  });

  it.each([
    undefined,
    Number.NaN,
    -5,
    "300000000",
  ])("refuses a declared size of %s", async (size) => {
    const added: BridgeData[] = [];
    const storage = {
      bridges: [],
      add: async (bridge: BridgeData) => {
        added.push(bridge);
      },
    } as unknown as BridgeStorage;
    const backupJson = JSON.stringify({
      version: 2,
      bridges: [testBridge],
      entityMappings: {},
      includesIdentity: true,
    });
    vi.spyOn(unzipper.Open, "buffer").mockResolvedValueOnce({
      files: [
        {
          path: "backup.json",
          type: "File",
          uncompressedSize: backupJson.length,
          stream: () => Readable.from([Buffer.from(backupJson)]),
        },
        {
          path: `identity/${ID}/keys`,
          type: "File",
          uncompressedSize: size,
          stream: () => Readable.from([Buffer.from("k")]),
        },
      ],
    } as unknown as unzipper.CentralDirectory);
    const storageLocation = join(dir, `bad-size-${String(size)}`);
    mkdirSync(storageLocation, { recursive: true });
    await withRouter(
      async (base) => {
        const res = await fetch(
          `${base}/backup/restore`,
          restoreForm(new Blob(["zip"])),
        );
        expect(res.status).toBe(400);
        expect((await res.json()).error).toMatch(/Invalid backup/);
      },
      undefined,
      undefined,
      storage,
      storageLocation,
    );
    expect(added).toEqual([]);
    expect(readdirSync(storageLocation)).toEqual([]);
  });

  it("previews a bridge id like constructor with no mappings", async () => {
    const zip = await zipOf({
      "backup.json": JSON.stringify({
        version: 2,
        bridges: [{ id: "constructor", name: "C", port: 5540 }],
        entityMappings: {},
      }),
    });
    await withRouter(async (base) => {
      const res = await fetch(
        `${base}/backup/restore/preview`,
        restoreForm(zip),
      );
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.bridges[0]).toMatchObject({
        hasMappings: false,
        mappingCount: 0,
      });
    });
  });
});

describe("restore staging", () => {
  const backupJson = JSON.stringify({
    version: 2,
    bridges: bridgeStorage.bridges,
    entityMappings: {},
    includesIdentity: true,
  });

  it("removes stale staging folders at start and keeps recovery files", async () => {
    const storageLocation = join(dir, "sweep");
    const stale = join(storageLocation, ".restore-Ab12Cd");
    const kept = join(storageLocation, ".restore-failed-Ab12Cd");
    mkdirSync(join(stale, "previous"), { recursive: true });
    writeFileSync(join(stale, "previous", "keys"), "secret");
    mkdirSync(kept, { recursive: true });
    await withRouter(
      async () => {},
      undefined,
      undefined,
      undefined,
      storageLocation,
    );
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(kept)).toBe(true);
    const recovery = readdirSync(storageLocation).find(
      (name) =>
        name.startsWith(".restore-failed-") &&
        join(storageLocation, name) !== kept,
    );
    expect(
      readFileSync(
        join(storageLocation, recovery!, "previous", "keys"),
        "utf8",
      ),
    ).toBe("secret");
  });

  it("replaces a file where hard links are not supported", async () => {
    const storageLocation = join(dir, "no-links");
    // identity directories move whole, a root file still goes file by file
    const state = join(storageLocation, `plugin-state-${ID}.json`);
    mkdirSync(storageLocation, { recursive: true });
    writeFileSync(state, "original");
    const link = vi.spyOn(fs, "linkSync").mockImplementation(() => {
      throw new Error("EPERM: operation not permitted, link");
    });
    const zip = await zipOf({
      "backup.json": backupJson,
      [`plugin-state/${ID}.json`]: "replacement",
    });
    try {
      await withRouter(
        async (base) => {
          const res = await fetch(`${base}/backup/restore`, restoreForm(zip));
          expect(await res.json()).toMatchObject({
            bridgesRestored: 1,
            errors: [],
          });
        },
        undefined,
        undefined,
        undefined,
        storageLocation,
      );
      expect(link).toHaveBeenCalled();
    } finally {
      link.mockRestore();
    }
    expect(readFileSync(state, "utf-8")).toBe("replacement");
  });

  it("reports app-wide data as not restored when a bridge fails", async () => {
    const storageLocation = join(dir, "app-skipped");
    mkdirSync(join(storageLocation, "app"), { recursive: true });
    const settingsFile = join(storageLocation, "app", "settings.data");
    writeFileSync(settingsFile, '{"current":true}');
    const storage = {
      ...bridgeStorage,
      add: vi.fn().mockRejectedValue(new Error("cannot save bridge")),
    } as unknown as BridgeStorage;
    const zip = await zipOf({
      "backup.json": backupJson,
      "app/settings.data": "{}",
    });
    await withRouter(
      async (base) => {
        const res = await fetch(
          `${base}/backup/restore`,
          restoreForm(zip, { restoreAppData: true }),
        );
        expect(await res.json()).toMatchObject({
          restarting: false,
          errors: [
            { bridgeId: ID, error: "cannot save bridge" },
            {
              bridgeId: "app",
              error: "App-wide data was not restored because a bridge failed",
            },
          ],
        });
      },
      undefined,
      undefined,
      storage,
      storageLocation,
    );
    expect(readFileSync(settingsFile, "utf-8")).toBe('{"current":true}');
  });
});

describe("matter.js storage lock", () => {
  const bridgeFiles = (files: { path: string; type: string }[]) =>
    files
      .filter((f) => f.type === "File" && f.path.startsWith("identity/"))
      .map((f) => f.path)
      .sort();

  it("leaves matter.lock and matter.pid out of a backup", async () => {
    const storageLocation = join(dir, "runtime-export");
    const identityDir = join(storageLocation, ID);
    mkdirSync(join(identityDir, "sub"), { recursive: true });
    for (const name of [
      "keys",
      "matter.lock",
      "matter.pid",
      "sub/matter.pid",
    ]) {
      writeFileSync(join(identityDir, name), "x");
    }
    await withRouter(
      async (base) => {
        const res = await fetch(`${base}/backup/download?includeIdentity=true`);
        expect(res.status).toBe(200);
        const zip = await unzipper.Open.buffer(
          Buffer.from(await res.arrayBuffer()),
        );
        expect(bridgeFiles(zip.files)).toEqual([
          `identity/${ID}/keys`,
          `identity/${ID}/sub/matter.pid`,
        ]);
      },
      undefined,
      undefined,
      undefined,
      storageLocation,
    );
  });

  it("does not restore them from an older backup", async () => {
    const storageLocation = join(dir, "runtime-restore");
    mkdirSync(storageLocation, { recursive: true });
    const zip = await zipOf({
      "backup.json": JSON.stringify({
        version: 2,
        bridges: bridgeStorage.bridges,
        entityMappings: {},
        includesIdentity: true,
      }),
      [`identity/${ID}/keys`]: "k",
      [`identity/${ID}/matter.lock`]: "",
      [`identity/${ID}/matter.pid`]: "1 token",
      [`identity/${ID}/sub/matter.pid`]: "k",
    });
    await withRouter(
      async (base) => {
        const res = await fetch(`${base}/backup/restore`, restoreForm(zip));
        expect(await res.json()).toMatchObject({
          identitiesRestored: 1,
          errors: [],
        });
      },
      undefined,
      undefined,
      undefined,
      storageLocation,
    );
    const identityDir = join(storageLocation, ID);
    expect(readdirSync(identityDir).sort()).toEqual(["keys", "sub"]);
    expect(readFileSync(join(identityDir, "sub", "matter.pid"), "utf-8")).toBe(
      "k",
    );
  });
});

describe("identity that is not restored", () => {
  const emptyStorage = {
    bridges: [],
    add: async () => {},
  } as unknown as BridgeStorage;
  const keys = { [`identity/${ID}/keys`]: "k" };

  async function restoreWith(
    entries: Record<string, string>,
    options: object,
    storage: BridgeStorage,
    includesIdentity = true,
  ) {
    const zip = await zipOf({
      "backup.json": JSON.stringify({
        version: 2,
        bridges: bridgeStorage.bridges,
        entityMappings: {},
        includesIdentity,
      }),
      ...entries,
    });
    let body: unknown;
    await withRouter(
      async (base) => {
        const res = await fetch(
          `${base}/backup/restore`,
          restoreForm(zip, options),
        );
        expect(res.status).toBe(200);
        body = await res.json();
      },
      undefined,
      undefined,
      storage,
      mkdtempSync(join(dir, "skipped-")),
    );
    return body;
  }

  it("reports a bridge that exists while overwrite is off", async () => {
    expect(
      await restoreWith(keys, { overwriteExisting: false }, bridgeStorage),
    ).toMatchObject({
      bridgesSkipped: 1,
      identitiesRestored: 0,
      identitiesSkipped: [
        { bridgeId: ID, name: "Bridge One", reason: "exists" },
      ],
      errors: [],
    });
  });

  it("reports a bridge the backup has no identity for", async () => {
    expect(await restoreWith({}, {}, emptyStorage)).toMatchObject({
      bridgesRestored: 1,
      identitiesRestored: 0,
      identitiesSkipped: [
        { bridgeId: ID, name: "Bridge One", reason: "missing" },
      ],
      errors: [],
    });
  });

  it("reports nothing when the identity is restored", async () => {
    expect(await restoreWith(keys, {}, emptyStorage)).toMatchObject({
      identitiesRestored: 1,
      identitiesSkipped: [],
    });
    expect(
      await restoreWith(keys, { overwriteExisting: true }, bridgeStorage),
    ).toMatchObject({ identitiesRestored: 1, identitiesSkipped: [] });
  });

  it("reports nothing when no identity was asked for or included", async () => {
    expect(
      await restoreWith(
        keys,
        { overwriteExisting: false, restoreIdentity: false },
        bridgeStorage,
      ),
    ).toMatchObject({ bridgesSkipped: 1, identitiesSkipped: [] });
    expect(await restoreWith({}, {}, emptyStorage, false)).toMatchObject({
      bridgesRestored: 1,
      identitiesSkipped: [],
    });
  });
});

describe("identity records in a restore", () => {
  const OTHER = "fedcba9876543210fedcba9876543210";
  const RECORDS = "app/entity-identities.data";
  const key = "hue\u0000light\u0000uid-1";
  const record = (name: string) => ({
    [key]: {
      endpointId: `light_${name}`,
      anchorEntityId: `light.${name}`,
      lastEntityId: `light.${name}`,
    },
  });
  const live = { [ID]: record("live"), [OTHER]: record("live") };
  const saved = { [ID]: record("saved"), [OTHER]: record("saved") };
  const file = (identities: unknown) =>
    JSON.stringify({ version: 1, identities });
  const newInstance = {
    bridges: [],
    add: async () => {},
  } as unknown as BridgeStorage;

  // The backup holds the pairing of one bridge, the other only has records.
  async function restoreWith(
    entries: Record<string, string>,
    options: object = {},
    bridges = bridgeStorage,
  ) {
    const storageLocation = mkdtempSync(join(dir, "records-"));
    const env = new Environment("test", Environment.default);
    env.get(VariableService).set("storage.path", storageLocation);
    const appStorage = new AppStorage(env.get(StorageService));
    await appStorage.construction;
    const identities = new EntityIdentityStorage(appStorage);
    await identities.construction;
    for (const id of [OTHER, ...bridges.bridges.map((b) => b.id)]) {
      identities.setIdentity(id, key, record("live")[key]);
    }
    const zip = await zipOf({
      "backup.json": JSON.stringify({
        version: 2,
        bridges: [testBridge],
        entityMappings: {},
        includesIdentity: true,
      }),
      [`identity/${ID}/keys`]: "k",
      ...entries,
    });
    let body: unknown;
    await withRouter(
      async (base) => {
        const res = await fetch(
          `${base}/backup/restore`,
          restoreForm(zip, options),
        );
        body = await res.json();
      },
      undefined,
      undefined,
      bridges,
      storageLocation,
      identities,
    );
    const read = () =>
      existsSync(join(storageLocation, RECORDS))
        ? JSON.parse(readFileSync(join(storageLocation, RECORDS), "utf-8"))
            .identities
        : undefined;
    const written = read();
    // the shutdown after the restore, then what the next start reads
    await identities.dispose();
    await appStorage.dispose();
    return {
      body,
      pairing: existsSync(join(storageLocation, ID, "keys")),
      written,
      stored: read(),
    };
  }

  it.each([
    ["a new bridge", { overwriteExisting: false }, newInstance],
    ["an overwritten bridge", { overwriteExisting: true }, bridgeStorage],
  ])("brings the records of %s, other bridges keep theirs", async (_, options, bridges) => {
    const result = await restoreWith(
      { [RECORDS]: file(saved) },
      options,
      bridges,
    );
    expect(result.body).toMatchObject({ identitiesRestored: 1, errors: [] });
    expect(result.stored).toEqual({ [ID]: saved[ID], [OTHER]: live[OTHER] });
    // on disk with the answer, the exit may be a hard one
    expect(result.written).toEqual(result.stored);
  });

  it("names the bridge whose records could not be written, the exit tries again", async () => {
    const flush = vi
      .spyOn(EntityIdentityStorage.prototype, "flush")
      .mockRejectedValueOnce(new Error("disk full"));
    try {
      const result = await restoreWith({ [RECORDS]: file(saved) });
      expect(result.body).toMatchObject({
        identitiesRestored: 1,
        errors: [
          {
            bridgeId: ID,
            error: expect.stringMatching(/bridge .+, restore .+ disk full$/),
          },
        ],
        restarting: true,
      });
      expect(result.stored).toEqual({ [ID]: saved[ID], [OTHER]: live[OTHER] });
    } finally {
      flush.mockRestore();
    }
  });

  it.each([
    ["restoreIdentity is off", { restoreIdentity: false }],
    ["the bridge is skipped", { overwriteExisting: false }],
  ])("leaves the records alone when %s", async (_, options) => {
    const result = await restoreWith({ [RECORDS]: file(saved) }, options);
    expect(result.pairing).toBe(false);
    expect(result.stored).toEqual(live);
  });

  it.each([
    ["has no record file", {}, 0],
    ["does not know the bridge", { [RECORDS]: file({}) }, 0],
    ["has a broken record file", { [RECORDS]: '{"version":1,' }, 1],
    ["has an empty record file", { [RECORDS]: "null" }, 1],
    ["has broken records", { [RECORDS]: file({ [ID]: [] }) }, 1],
  ])("restores the pairing and keeps the records when the backup %s", async (_, entries, warnings) => {
    const warn = vi
      .spyOn(Logger.prototype, "warn")
      .mockImplementation(() => {});
    try {
      const result = await restoreWith(entries);
      expect(result.body).toMatchObject({ identitiesRestored: 1, errors: [] });
      expect(result.pairing).toBe(true);
      expect(result.stored).toEqual(live);
      expect(warn).toHaveBeenCalledTimes(warnings);
    } finally {
      warn.mockRestore();
    }
  });

  it("keeps the records of other bridges with the app-wide data too", async () => {
    const result = await restoreWith(
      { [RECORDS]: file(saved), "app/settings.data": "{}" },
      { restoreAppData: true },
    );
    expect(result.body).toMatchObject({ identitiesRestored: 1, errors: [] });
    expect(result.stored).toEqual({ [ID]: saved[ID], [OTHER]: live[OTHER] });
  });

  it("previews which saved devices have no match here", async () => {
    const haRegistry = {
      entities: {
        "light.saved": {
          entity_id: "light.saved",
          device_id: "d",
          platform: "hue",
          unique_id: "replacement",
        },
      },
    } as unknown as HomeAssistantRegistry;
    const records = Object.fromEntries(
      ["saved", "gone", "off", "sensor"].map((name) => [
        `hue\u0000light\u0000${name}`,
        record(name)[key],
      ]),
    );
    const preview = async (includesIdentity: boolean, more = 0) => {
      const zip = await zipOf({
        "backup.json": JSON.stringify({
          version: 2,
          bridges: [
            testBridge,
            { ...testBridge, id: "constructor" },
            ...Array(more).fill({ id: "other" }),
          ],
          entityMappings: {
            [ID]: [{ bridgeId: ID, entityId: "light.off", disabled: true }],
          },
          includesIdentity,
        }),
        [RECORDS]: file({ [ID]: records }),
        // the sensor never had a device of its own
        ...Object.fromEntries(
          ["saved", "gone", "off"].map((name) => [
            `identity/${ID}/root.parts.aggregator.parts.light_${name}.__number__`,
            "2",
          ]),
        ),
      });
      let result: unknown[] = [];
      await withRouter(
        async (base) => {
          const res = await fetch(
            `${base}/backup/restore/preview`,
            restoreForm(zip),
          );
          const { bridges } = await res.json();
          result = bridges.map((b: Record<string, unknown>) => [
            b.mappingCount,
            b.savedDevices,
          ]);
        },
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        haRegistry,
      );
      return result;
    };

    expect(await preview(true)).toEqual([
      [1, { total: 2, missing: ["light.gone"] }],
      [0, undefined],
    ]);
    expect(await preview(false)).toEqual([
      [1, undefined],
      [0, undefined],
    ]);
    // a made-up file with thousands of bridges would block for long
    expect((await preview(true, 98))[0]).not.toEqual([1, undefined]);
    expect((await preview(true, 99))[0]).toEqual([1, undefined]);
  });
});

describe("restore while the bridge runs", () => {
  it("leaves app-wide data alone when the selected bridge is skipped", async () => {
    const storageLocation = join(dir, "selective");
    mkdirSync(join(storageLocation, "app"), { recursive: true });
    const settingsFile = join(storageLocation, "app", "settings.data");
    writeFileSync(settingsFile, '{"current":true}');
    const live = { data: { status: "running" }, stop: vi.fn() };
    const bridgeService = {
      bridges: [live],
      get: () => live,
    } as unknown as BridgeService;
    const zip = await zipOf({
      "backup.json": JSON.stringify({
        version: 2,
        bridges: bridgeStorage.bridges,
        entityMappings: {},
        includesIdentity: true,
      }),
      "app/settings.data": "{}",
    });
    await withRouter(
      async (base) => {
        const res = await fetch(
          `${base}/backup/restore`,
          restoreForm(zip, { bridgeIds: [ID], overwriteExisting: false }),
        );
        expect(await res.json()).toMatchObject({
          bridgesRestored: 0,
          bridgesSkipped: 1,
          restarting: false,
        });
      },
      undefined,
      bridgeService,
      undefined,
      storageLocation,
    );
    expect(live.stop).not.toHaveBeenCalled();
    expect(readFileSync(settingsFile, "utf-8")).toBe('{"current":true}');
  });

  it("stages files before stopping a bridge and rolls them back if storage fails", async () => {
    const storageLocation = join(dir, "rollback");
    const identityDir = join(storageLocation, ID);
    const original = join(identityDir, "keys");
    const added = join(identityDir, "new-keys");
    const liveOnly = join(identityDir, "live-only");
    mkdirSync(added, { recursive: true });
    writeFileSync(original, "original");
    writeFileSync(liveOnly, "live");
    const data = { status: "running" };
    const live = {
      data,
      stop: vi.fn(async () => {
        data.status = "stopped";
      }),
      start: vi.fn(async () => {
        data.status = "running";
      }),
    };
    const bridgeService = {
      bridges: [live],
      get: () => live,
    } as unknown as BridgeService;
    const add = vi.fn().mockRejectedValue(new Error("cannot save bridge"));
    const storage = { ...bridgeStorage, add } as unknown as BridgeStorage;
    const zip = await zipOf({
      "backup.json": JSON.stringify({
        version: 2,
        bridges: storage.bridges,
        entityMappings: {},
        includesIdentity: true,
      }),
      [`identity/${ID}/keys`]: "replacement",
      [`identity/${ID}/new-keys`]: "new",
    });
    await withRouter(
      async (base) => {
        const restore = () => fetch(`${base}/backup/restore`, restoreForm(zip));
        expect(await (await restore()).json()).toMatchObject({
          bridgesRestored: 0,
          restartRequired: false,
        });
        expect(live.stop).not.toHaveBeenCalled();
        expect(add).not.toHaveBeenCalled();

        rmSync(added, { recursive: true });
        expect(await (await restore()).json()).toMatchObject({
          bridgesRestored: 0,
          restartRequired: false,
          errors: [{ bridgeId: ID, error: "cannot save bridge" }],
        });
        expect(live.stop).toHaveBeenCalledOnce();
        expect(live.start).toHaveBeenCalledOnce();
        expect(readFileSync(original, "utf-8")).toBe("original");
        expect(readFileSync(liveOnly, "utf-8")).toBe("live");
        expect(existsSync(added)).toBe(false);
      },
      undefined,
      bridgeService,
      storage,
      storageLocation,
    );
  });

  it("replaces the Matter storage with the snapshot and restarts", async () => {
    kill.mockClear();
    const storageLocation = join(dir, "replace-identity");
    const identityDir = join(storageLocation, ID);
    mkdirSync(join(identityDir, "sessions"), { recursive: true });
    writeFileSync(join(identityDir, "keys"), "live");
    writeFileSync(join(identityDir, "sessions", "peer"), "live");
    const data = { status: "running" };
    const live = {
      data,
      stop: vi.fn(async () => {
        data.status = "stopped";
      }),
      start: vi.fn(),
    };
    const bridgeService = {
      bridges: [live],
      get: () => live,
    } as unknown as BridgeService;
    const zip = await zipOf({
      "backup.json": JSON.stringify({
        version: 2,
        bridges: bridgeStorage.bridges,
        entityMappings: {},
        includesIdentity: true,
      }),
      [`identity/${ID}/keys`]: "backup",
      [`identity/${ID}/fabrics`]: "backup",
    });
    await withRouter(
      async (base) => {
        const res = await fetch(`${base}/backup/restore`, restoreForm(zip));
        expect(await res.json()).toMatchObject({
          identitiesRestored: 1,
          errors: [],
          restarting: true,
        });
      },
      undefined,
      bridgeService,
      undefined,
      storageLocation,
    );
    expect(readdirSync(identityDir).sort()).toEqual(["fabrics", "keys"]);
    expect(readFileSync(join(identityDir, "keys"), "utf-8")).toBe("backup");
    // a start would run the stale in-memory node, the restart loads the files
    expect(live.start).not.toHaveBeenCalled();
    await vi.waitFor(() =>
      expect(kill).toHaveBeenCalledWith(process.pid, "SIGTERM"),
    );
  });

  it("stops every running bridge, restores the app files and restarts", async () => {
    kill.mockClear();
    const storageLocation = join(dir, "running-all");
    mkdirSync(storageLocation, { recursive: true });
    const data = { status: "running" };
    const other = {
      data,
      stop: vi.fn(async () => {
        data.status = "stopped";
      }),
    };
    const bridgeService = {
      bridges: [other],
      get: () => undefined,
    } as unknown as BridgeService;
    const zip = await zipOf({
      "backup.json": JSON.stringify({
        version: 2,
        bridges: [],
        entityMappings: {},
        includesIdentity: true,
      }),
      "app/settings.data": "{}",
    });
    await withRouter(
      async (base) => {
        const res = await fetch(
          `${base}/backup/restore`,
          restoreForm(zip, { restoreAppData: true }),
        );
        const body = await res.json();
        expect(body.errors).toEqual([]);
        expect(body.restartRequired).toBe(true);
        expect(body.restarting).toBe(true);
      },
      undefined,
      bridgeService,
      undefined,
      storageLocation,
    );
    expect(other.stop).toHaveBeenCalledOnce();
    expect(
      readFileSync(join(storageLocation, "app", "settings.data"), "utf-8"),
    ).toBe("{}");
    await vi.waitFor(() =>
      expect(kill).toHaveBeenCalledWith(process.pid, "SIGTERM"),
    );
  });

  it("keeps the app files when a bridge does not stop", async () => {
    const storageLocation = join(dir, "running");
    mkdirSync(storageLocation, { recursive: true });
    const order: string[] = [];
    const live = {
      data: { status: "running" },
      stop: vi.fn(async () => {
        order.push("stop");
      }),
    };
    const bridgeService = {
      bridges: [live],
      get: () => undefined,
    } as unknown as BridgeService;
    const storage = {
      bridges: [testBridge],
      add: async () => {
        order.push("add");
      },
    } as unknown as BridgeStorage;
    const zip = await zipOf({
      "backup.json": JSON.stringify({
        version: 2,
        bridges: [testBridge],
        entityMappings: {},
        includesIdentity: true,
      }),
      "app/settings.data": "{}",
    });
    await withRouter(
      async (base) => {
        const res = await fetch(
          `${base}/backup/restore`,
          restoreForm(zip, { restoreAppData: true }),
        );
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.bridgesRestored).toBe(1);
        expect(
          body.errors.map((e: { bridgeId: string }) => e.bridgeId),
        ).toEqual(["app"]);
      },
      undefined,
      bridgeService,
      storage,
      storageLocation,
    );
    expect(order).toEqual(["add", "stop"]);
    expect(existsSync(join(storageLocation, "app", "settings.data"))).toBe(
      false,
    );
  });
});
