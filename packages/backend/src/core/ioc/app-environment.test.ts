import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Environment } from "@matter/general";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { HomeAssistantClient } from "../../services/home-assistant/home-assistant-client.js";
import { HomeAssistantRegistry } from "../../services/home-assistant/home-assistant-registry.js";
import { LockCredentialStorage } from "../../services/storage/lock-credential-storage.js";
import { LoggerService } from "../app/logger.js";
import type { Options } from "../app/options.js";
import { storage as setupStorage } from "../app/storage.js";
import { AppEnvironment } from "./app-environment.js";

let location: string;
let app: AppEnvironment | undefined;

beforeEach(() => {
  location = mkdtempSync(join(tmpdir(), "hamh-app-env-"));
});

afterEach(async () => {
  await app?.dispose();
  vi.restoreAllMocks();
  rmSync(location, { recursive: true, force: true });
});

// Everything but the connection to Home Assistant is real here.
async function startApp(registryEntries: () => object[]) {
  vi.spyOn(
    HomeAssistantClient.prototype as unknown as {
      initialize(): Promise<void>;
    },
    "initialize",
  ).mockImplementation(async function (this: object) {
    Object.assign(this, {
      _haRunning: true,
      _connection: {
        connected: true,
        addEventListener: () => {},
        close: () => {},
        subscribeMessage: async () => () => {},
        sendMessagePromise: async ({ type }: { type: string }) =>
          type === "config/entity_registry/list" ? registryEntries() : [],
      },
    });
  });
  const root = new Environment("root", Environment.default);
  root.set(
    LoggerService,
    new LoggerService({ level: "error", disableColors: true }),
  );
  setupStorage(root, { location });
  return AppEnvironment.create(root, {
    homeAssistant: { messageTimeoutMs: 1000 },
    bridgeService: {},
    webApi: { storageLocation: location, basePath: "/" },
  } as Options);
}

it("a lock that was renamed in Home Assistant keeps its PIN", async () => {
  const lock = { entity_id: "lock.front", platform: "zha", unique_id: "00:11" };
  app = await startApp(() => [{ ...lock }]);
  const pins = app.get(LockCredentialStorage);
  await pins.setCredential({ entityId: "lock.front", pinCode: "1234" });

  lock.entity_id = "lock.front_door";
  await app.get(HomeAssistantRegistry).reload();
  expect(pins.hasCredential("lock.front_door")).toBe(true);
  expect(await pins.verifyPin("lock.front_door", "1234")).toBe(1);
});
