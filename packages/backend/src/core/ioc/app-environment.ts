import { type Environment, StorageService } from "@matter/main";
import { WebApi } from "../../api/web-api.js";
import { BackupService } from "../../services/backup/backup-service.js";
import { BridgeFactory } from "../../services/bridges/bridge-factory.js";
import { BridgeService } from "../../services/bridges/bridge-service.js";
import { identityKey } from "../../services/bridges/identity-resolver.js";
import { HomeAssistantActions } from "../../services/home-assistant/home-assistant-actions.js";
import { HomeAssistantClient } from "../../services/home-assistant/home-assistant-client.js";
import { HomeAssistantConfig } from "../../services/home-assistant/home-assistant-config.js";
import {
  type HomeAssistantEntities,
  HomeAssistantRegistry,
} from "../../services/home-assistant/home-assistant-registry.js";
import { AppSettingsStorage } from "../../services/storage/app-settings-storage.js";
import { AppStorage } from "../../services/storage/app-storage.js";
import { BridgeStorage } from "../../services/storage/bridge-storage.js";
import { EntityIdentityStorage } from "../../services/storage/entity-identity-storage.js";
import { EntityMappingStorage } from "../../services/storage/entity-mapping-storage.js";
import { LockCredentialStorage } from "../../services/storage/lock-credential-storage.js";
import { LoggerService } from "../app/logger.js";
import type { Options } from "../app/options.js";
import { BridgeEnvironmentFactory } from "./bridge-environment.js";
import { EnvironmentBase } from "./environment-base.js";

export class AppEnvironment extends EnvironmentBase {
  static async create(rootEnv: Environment, options: Options) {
    const app = new AppEnvironment(rootEnv, options);
    await app.construction;
    return app;
  }

  private readonly construction: Promise<void>;

  private constructor(
    rootEnv: Environment,
    private readonly options: Options,
  ) {
    const logger = rootEnv.get(LoggerService);

    super({
      id: "App",
      log: logger.get("AppContainer"),
      parent: rootEnv,
    });
    this.construction = this.init();
  }

  private async init() {
    const logger = this.get(LoggerService);

    this.set(LoggerService, logger);
    this.set(AppStorage, new AppStorage(await this.load(StorageService)));
    this.set(BridgeStorage, new BridgeStorage(await this.load(AppStorage)));
    this.set(
      EntityMappingStorage,
      new EntityMappingStorage(await this.load(AppStorage)),
    );
    this.set(
      EntityIdentityStorage,
      new EntityIdentityStorage(await this.load(AppStorage)),
    );
    this.set(
      LockCredentialStorage,
      new LockCredentialStorage(await this.load(AppStorage)),
    );
    this.set(
      AppSettingsStorage,
      new AppSettingsStorage(await this.load(AppStorage)),
    );

    this.set(
      HomeAssistantClient,
      new HomeAssistantClient(logger, this.options.homeAssistant),
    );
    this.set(
      HomeAssistantConfig,
      new HomeAssistantConfig(await this.load(HomeAssistantClient)),
    );
    this.set(
      HomeAssistantActions,
      new HomeAssistantActions(logger, await this.load(HomeAssistantClient)),
    );
    this.set(
      HomeAssistantRegistry,
      new HomeAssistantRegistry(
        await this.load(HomeAssistantClient),
        this.options.homeAssistant,
        aliasesWanted(await this.load(BridgeStorage)),
        followLockRenames(await this.load(LockCredentialStorage)),
      ),
    );

    this.set(
      BridgeFactory,
      new BridgeEnvironmentFactory(this, this.options.webApi.storageLocation),
    );
    this.set(
      BridgeService,
      new BridgeService(
        await this.load(BridgeStorage),
        await this.load(BridgeFactory),
        this.options.bridgeService,
      ),
    );

    this.set(
      BackupService,
      new BackupService(
        await this.load(BridgeStorage),
        await this.load(EntityMappingStorage),
        await this.load(AppSettingsStorage),
        {
          storageLocation: this.options.webApi.storageLocation,
          appVersion: this.options.webApi.version,
        },
      ),
    );

    this.set(
      WebApi,
      new WebApi(
        logger,
        await this.load(BridgeService),
        await this.load(HomeAssistantClient),
        await this.load(HomeAssistantRegistry),
        await this.load(BridgeStorage),
        await this.load(EntityMappingStorage),
        await this.load(EntityIdentityStorage),
        await this.load(LockCredentialStorage),
        await this.load(HomeAssistantActions),
        await this.load(AppSettingsStorage),
        await this.load(BackupService),
        this.options.webApi,
      ),
    );
  }
}

// stored bridges are loaded before the registry, so the first load knows it
function aliasesWanted(bridgeStorage: BridgeStorage): () => boolean {
  return () =>
    bridgeStorage.bridges.some(
      (b) => b.featureFlags?.preferEntityAlias === true,
    );
}

// Here and not in the storage, identity-resolver imports the endpoint code.
function followLockRenames(
  lockCredentials: LockCredentialStorage,
): (entities: HomeAssistantEntities) => Promise<void> {
  return (entities) => {
    const keys = new Map<string, string>();
    for (const registry of Object.values(entities)) {
      const { entity_id } = registry;
      const key = identityKey({ entity_id, registry });
      if (key && entity_id.startsWith("lock.")) keys.set(entity_id, key);
    }
    return lockCredentials.followRenames(keys);
  };
}
