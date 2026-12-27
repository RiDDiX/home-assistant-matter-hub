import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { fitsDeviceType } from "@home-assistant-matter-hub/common";
import { Logger } from "@matter/general";
import { getSupportedPluginDeviceTypes } from "./plugin-device-factory.js";
import type { PluginRegistry } from "./plugin-registry.js";
import { FilePluginStorage, pluginStateFilePath } from "./plugin-storage.js";
import {
  type CircuitBreakerState,
  SafePluginRunner,
} from "./safe-plugin-runner.js";
import {
  type MatterHubPlugin,
  type MatterHubPluginConstructor,
  type PluginConfigSchema,
  type PluginContext,
  type PluginDevice,
  type PluginDomainMapping,
  type PluginMetadata,
  SECRET_UNCHANGED,
} from "./types.js";

const logger = Logger.get("PluginManager");

export const PLUGIN_API_VERSION = 1;

const MAX_PLUGIN_DEVICE_ID_LENGTH = 100;

// Node caches a package's ES modules for the life of the process, so a newer
// copy of one imported here only runs after a full restart of the app.
const importedPackages = new Set<string>();
export function isPluginImported(packageName: string): boolean {
  return importedPackages.has(packageName);
}

// Older builds kept the enable choice inside the plugin's own storage file,
// where a plugin-owned key of the same name collides. Migrated on first read.
const LEGACY_ENABLED_KEY = "__enabled";

// The storage key plugins read their persisted config from in onStart. A
// parked save has to land there before the enable start runs (#439).
const PLUGIN_CONFIG_KEY = "config";

function validatePluginDevice(device: unknown): string | undefined {
  if (!device || typeof device !== "object") return "device must be an object";
  const d = device as Record<string, unknown>;
  if (!d.id || typeof d.id !== "string")
    return "device.id must be a non-empty string";
  if ((d.id as string).length > MAX_PLUGIN_DEVICE_ID_LENGTH)
    return `device.id too long (${(d.id as string).length} chars, max ${MAX_PLUGIN_DEVICE_ID_LENGTH})`;
  if (!d.name || typeof d.name !== "string")
    return "device.name must be a non-empty string";
  // A device is built either from a built-in deviceType string or from a
  // plugin-supplied matter.js endpointType (custom clusters/commands).
  const hasEndpointType =
    d.endpointType != null && typeof d.endpointType === "object";
  if (!hasEndpointType) {
    if (!d.deviceType || typeof d.deviceType !== "string")
      return "device.deviceType must be a non-empty string (or provide endpointType)";
    const supported = getSupportedPluginDeviceTypes();
    if (!supported.includes(d.deviceType as string))
      return `unsupported deviceType "${d.deviceType}". Supported: ${supported.join(", ")}`;
  }
  if (!Array.isArray(d.clusters)) return "device.clusters must be an array";
  for (let i = 0; i < (d.clusters as unknown[]).length; i++) {
    const c = (d.clusters as unknown[])[i];
    if (!c || typeof c !== "object") return `clusters[${i}] must be an object`;
    const cc = c as Record<string, unknown>;
    if (!cc.clusterId || typeof cc.clusterId !== "string")
      return `clusters[${i}].clusterId must be a non-empty string`;
  }
  return undefined;
}

interface PluginInstance {
  packageName: string;
  plugin: MatterHubPlugin;
  context: PluginContext & { storage: FilePluginStorage };
  metadata: PluginMetadata;
  devices: Map<string, PluginDevice>;
  started: boolean;
  // onStart cannot be cancelled: one that outlived its timeout still runs and
  // still needs its onShutdown, so the stop paths key on this, not started.
  startCalled: boolean;
  // Config saved while the plugin was disabled, applied on enable so the
  // save cannot remount devices behind the disable.
  pendingConfig?: Record<string, unknown>;
  // Transitions chain here so they run one at a time per plugin: a disable
  // arriving during a slow start waits for the start to settle.
  queue: Promise<unknown>;
  // Bumped on disable and on every start. A registration carrying an older
  // epoch comes from a superseded start and is dropped.
  epoch: number;
  // Fresh context per start so late registrations carry their start's epoch.
  contextAt: (epoch: number) => PluginContext;
  // True while a reversible stop (disable, bridge shutdown) unmounts the
  // devices, so the endpoints keep their persisted numbers.
  suspending: boolean;
}

/**
 * Manages plugin lifecycle, device registration, and state updates.
 *
 * Each bridge gets its own PluginManager instance. Plugins register devices
 * which are then exposed as Matter endpoints on the bridge.
 */
// The entry the manifest points at, as a real file path. Node ESM cannot
// import a directory, so the package "main" has to be resolved by hand. Both
// sides are canonicalized before the containment check: path.resolve does not
// follow symlinks, so a lexical check alone would let a symlinked main load
// code from outside the package.
export function resolvePluginEntry(
  packagePath: string,
  manifest: { name?: string; main?: string },
): string {
  const containmentError = () =>
    new Error(
      `Plugin "${manifest.name}" main entry must stay inside the package directory`,
    );
  const packageRoot = fs.realpathSync(path.resolve(packagePath));
  const entryPath = path.resolve(packageRoot, manifest.main ?? "");
  const contains = (candidate: string) =>
    candidate === packageRoot ||
    candidate.startsWith(`${packageRoot}${path.sep}`);
  if (!contains(entryPath)) {
    throw containmentError();
  }
  if (!fs.existsSync(entryPath) || !fs.statSync(entryPath).isFile()) {
    throw new Error(
      `Plugin "${manifest.name}" main entry does not exist: ${manifest.main}`,
    );
  }
  const realEntry = fs.realpathSync(entryPath);
  if (!contains(realEntry)) {
    throw containmentError();
  }
  return realEntry;
}

export class PluginManager {
  private readonly instances = new Map<string, PluginInstance>();
  private readonly domainMappings = new Map<string, PluginDomainMapping>();
  private readonly domainMappingOwners = new Map<string, string>();
  private readonly storageDir: string;
  private readonly bridgeId: string;
  private readonly stateFile: string;
  private readonly homeAssistant?: { url: string; accessToken: string };
  private readonly runner = new SafePluginRunner();
  private registry?: PluginRegistry;

  /** Callback invoked when a plugin registers a new device, false when it did not mount */
  onDeviceRegistered?: (
    pluginName: string,
    device: PluginDevice,
  ) => Promise<boolean | undefined>;

  /**
   * Callback invoked when a plugin removes a device. keepIdentity marks a
   * reversible stop: the endpoint closes but keeps its persisted number.
   */
  onDeviceUnregistered?: (
    pluginName: string,
    deviceId: string,
    options?: { keepIdentity?: boolean },
  ) => Promise<void>;

  /** Callback invoked when a plugin updates device state */
  onDeviceStateUpdated?: (
    pluginName: string,
    deviceId: string,
    clusterId: string,
    attributes: Record<string, unknown>,
  ) => void;

  constructor(
    bridgeId: string,
    storageDir: string,
    homeAssistant?: { url: string; accessToken: string },
  ) {
    this.bridgeId = bridgeId;
    this.storageDir = storageDir;
    this.stateFile = pluginStateFilePath(storageDir, bridgeId);
    this.homeAssistant = homeAssistant;
  }

  setRegistry(registry: PluginRegistry) {
    this.registry = registry;
  }

  /**
   * Load and register a built-in plugin instance.
   */
  async registerBuiltIn(plugin: MatterHubPlugin): Promise<void> {
    const metadata: PluginMetadata = {
      name: plugin.name,
      version: plugin.version,
      source: "builtin",
      enabled: true,
      config: {},
    };
    await this.register(plugin, metadata);
  }

  /**
   * Load an external plugin from an npm package path.
   */
  async loadExternal(
    packagePath: string,
    config: Record<string, unknown>,
  ): Promise<void> {
    try {
      // Validate manifest before executing any plugin code
      const pkgJsonPath = path.join(packagePath, "package.json");
      if (!fs.existsSync(pkgJsonPath)) {
        throw new Error(`Plugin at ${packagePath} has no package.json`);
      }
      let manifest: {
        name?: string;
        version?: string;
        main?: string;
        hamhPluginApiVersion?: number;
      };
      try {
        manifest = JSON.parse(fs.readFileSync(pkgJsonPath, "utf-8"));
      } catch {
        throw new Error(`Plugin at ${packagePath} has invalid package.json`);
      }
      if (!manifest.name || typeof manifest.name !== "string") {
        throw new Error(`Plugin at ${packagePath} package.json missing "name"`);
      }
      if (!manifest.main || typeof manifest.main !== "string") {
        throw new Error(`Plugin at ${packagePath} package.json missing "main"`);
      }
      if (
        manifest.hamhPluginApiVersion != null &&
        manifest.hamhPluginApiVersion !== PLUGIN_API_VERSION
      ) {
        logger.warn(
          `Plugin "${manifest.name}" declares API version ${manifest.hamhPluginApiVersion}, current is ${PLUGIN_API_VERSION}. It may not work correctly.`,
        );
      }

      const entryPath = resolvePluginEntry(packagePath, manifest);

      const module = await this.runner.run(
        manifest.name,
        "import",
        () => import(pathToFileURL(entryPath).href),
        15_000,
      );
      if (!module) {
        throw new Error(
          `Plugin at ${packagePath} failed to load (timeout or error)`,
        );
      }
      importedPackages.add(manifest.name);
      const PluginClass: MatterHubPluginConstructor =
        module.default ?? module.MatterHubPlugin;

      if (!PluginClass || typeof PluginClass !== "function") {
        throw new Error(
          `Plugin at ${packagePath} does not export a valid MatterHubPlugin class`,
        );
      }

      const plugin = new PluginClass(config);
      const metadata: PluginMetadata = {
        name: plugin.name,
        version: plugin.version,
        source: packagePath,
        enabled: true,
        config,
      };

      await this.register(plugin, metadata, manifest.name);
    } catch (e) {
      logger.error(`Failed to load external plugin from ${packagePath}:`, e);
      throw e;
    }
  }

  private async register(
    plugin: MatterHubPlugin,
    metadata: PluginMetadata,
    packageName = plugin.name,
  ): Promise<void> {
    if (this.instances.has(plugin.name)) {
      throw new Error(`Plugin "${plugin.name}" is already registered`);
    }

    const storage = new FilePluginStorage(
      this.storageDir,
      this.bridgeId,
      plugin.name,
    );
    // A disable from a previous run survives the restart (#439). The choice
    // lives in the manager's own state file; a boolean under the legacy key
    // in the plugin's storage is honored once and handed back to the plugin.
    let enabled = this.readEnabledState()[plugin.name];
    const legacy = await storage.get<unknown>(LEGACY_ENABLED_KEY);
    if (typeof legacy === "boolean") {
      if (enabled === undefined) {
        enabled = legacy;
        this.persistEnabled(plugin.name, legacy);
      }
      await storage.delete(LEGACY_ENABLED_KEY);
      storage.flush();
    }
    if (enabled === false) {
      metadata.enabled = false;
      logger.info(`Plugin "${plugin.name}" stays disabled (persisted)`);
      // onStart never runs, so the listing would be empty and a save would
      // wipe storage
      if (metadata.source === "builtin") {
        metadata.config =
          (await storage.get<Record<string, unknown>>(PLUGIN_CONFIG_KEY)) ??
          metadata.config;
      }
    }
    const devices = new Map<string, PluginDevice>();
    const pluginLogger = Logger.get(`Plugin:${plugin.name}`);

    const registerDeviceAt =
      (epoch: number) => async (device: PluginDevice) => {
        const live = this.instances.get(plugin.name);
        if (
          live?.plugin !== plugin ||
          !live.metadata.enabled ||
          live.epoch !== epoch
        ) {
          pluginLogger.warn(
            `Dropped a device registration from a disabled or superseded start of "${plugin.name}"`,
          );
          return;
        }
        const validationError = validatePluginDevice(device);
        if (validationError) {
          pluginLogger.warn(`Rejected device registration: ${validationError}`);
          return;
        }
        const known = devices.has(device.id);
        if (known) {
          pluginLogger.warn(
            `Device "${device.id}" already registered, updating`,
          );
        }
        devices.set(device.id, device);
        const mounted = await this.onDeviceRegistered?.(plugin.name, device);
        // A failed first mount must not list a device without an endpoint. A
        // failed update keeps the entry, its old endpoint is still mounted.
        if (mounted === false) {
          if (!known) devices.delete(device.id);
          return;
        }
        pluginLogger.debug(`Registered device: ${device.name} (${device.id})`);
      };

    const context: PluginInstance["context"] = {
      bridgeId: this.bridgeId,
      storage,
      log: pluginLogger,
      homeAssistant: this.homeAssistant,

      registerDevice: registerDeviceAt(0),

      unregisterDevice: async (deviceId: string) => {
        if (!devices.has(deviceId)) {
          pluginLogger.warn(`Device "${deviceId}" not found`);
          return;
        }
        devices.delete(deviceId);
        // Always keep the number. Plugins unregister to rebuild after a
        // config edit too, and deleting there re-mints every device, so
        // controllers drop them from groups (#438). Cost of keeping it: one
        // parked number per device that never comes back.
        await this.onDeviceUnregistered?.(plugin.name, deviceId, {
          keepIdentity: true,
        });
        pluginLogger.debug(`Unregistered device: ${deviceId}`);
      },

      updateDeviceState: (
        deviceId: string,
        clusterId: string,
        attributes: Record<string, unknown>,
      ) => {
        if (!devices.has(deviceId)) {
          pluginLogger.warn(
            `Cannot update state: device "${deviceId}" not found`,
          );
          return;
        }
        this.onDeviceStateUpdated?.(
          plugin.name,
          deviceId,
          clusterId,
          attributes,
        );
      },

      registerDomainMapping: (mapping: PluginDomainMapping) => {
        if (
          !mapping.domain ||
          typeof mapping.domain !== "string" ||
          !mapping.matterDeviceType ||
          typeof mapping.matterDeviceType !== "string"
        ) {
          pluginLogger.warn("Invalid domain mapping, skipping");
          return;
        }
        if (!fitsDeviceType(`${mapping.domain}.`, mapping.matterDeviceType)) {
          pluginLogger.warn(
            `Skipping domain mapping ${mapping.domain} → ${mapping.matterDeviceType}, only lock entities support it`,
          );
          return;
        }
        if (this.domainMappings.has(mapping.domain)) {
          pluginLogger.warn(
            `Domain "${mapping.domain}" already mapped by another plugin, overwriting`,
          );
        }
        this.domainMappings.set(mapping.domain, {
          ...mapping,
          // registerDevice spells this one differently from entity mappings
          matterDeviceType:
            mapping.matterDeviceType === "dimmable_plug_in_unit"
              ? "dimmable_plugin_unit"
              : mapping.matterDeviceType,
        });
        this.domainMappingOwners.set(mapping.domain, plugin.name);
        pluginLogger.info(
          `Registered domain mapping: ${mapping.domain} → ${mapping.matterDeviceType}`,
        );
      },
    };

    this.instances.set(plugin.name, {
      packageName,
      plugin,
      context,
      metadata,
      devices,
      started: false,
      startCalled: false,
      queue: Promise.resolve(),
      epoch: 0,
      contextAt: (epoch) => ({
        ...context,
        registerDevice: registerDeviceAt(epoch),
        registerDomainMapping: (mapping) => {
          const live = this.instances.get(plugin.name);
          if (
            live?.context === context &&
            live.metadata.enabled &&
            live.epoch === epoch
          )
            context.registerDomainMapping(mapping);
        },
      }),
      suspending: false,
    });
    logger.info(
      `Registered plugin: ${plugin.name} v${plugin.version} (${metadata.source})`,
    );
  }

  /**
   * Start all registered plugins via SafePluginRunner.
   */
  async startAll(): Promise<void> {
    for (const [name, instance] of this.instances) {
      await this.inTransition(instance, () => this.startPlugin(name, instance));
    }
  }

  // One transition at a time per plugin: a disable during a slow start waits
  // for the start to settle instead of interleaving with it.
  private inTransition<T>(
    instance: PluginInstance,
    fn: () => Promise<T>,
  ): Promise<T> {
    const run = instance.queue.then(fn, fn);
    instance.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async startPlugin(
    name: string,
    instance: PluginInstance,
  ): Promise<void> {
    if (!instance.metadata.enabled) return;
    if (this.runner.isDisabled(name)) {
      logger.warn(
        `Plugin "${name}" is disabled (circuit breaker), skipping start`,
      );
      instance.metadata.enabled = false;
      return;
    }
    logger.info(`Starting plugin: ${name}`);
    const epoch = ++instance.epoch;
    instance.startCalled = true;
    await this.runner.run(name, "onStart", () =>
      instance.plugin.onStart(instance.contextAt(epoch)),
    );
    if (this.runner.isDisabled(name)) {
      instance.metadata.enabled = false;
    } else if (this.runner.getState(name).failures === 0) {
      instance.started = true;
    }
    this.syncCurrentConfig(name, instance);
  }

  // onStart may merge persisted config, keep the listing in sync. Runs outside
  // the runner, so a throw must not fail the bridge start or the enable.
  private syncCurrentConfig(name: string, instance: PluginInstance): void {
    if (!instance.plugin.getCurrentConfig) return;
    try {
      instance.metadata.config = instance.plugin.getCurrentConfig();
    } catch (e) {
      logger.warn(`Plugin "${name}" getCurrentConfig failed:`, e);
    }
  }

  /**
   * Configure all started plugins via SafePluginRunner.
   */
  async configureAll(): Promise<void> {
    for (const [name, instance] of this.instances) {
      if (!instance.metadata.enabled) continue;
      if (instance.plugin.onConfigure) {
        await this.runner.run(name, "onConfigure", () =>
          instance.plugin.onConfigure!(),
        );
        if (this.runner.isDisabled(name)) {
          instance.metadata.enabled = false;
        }
      }
    }
  }

  /**
   * Shut down all plugins. Runs outside the circuit breaker: cleanup must
   * happen even for a plugin the breaker took down.
   */
  async shutdownAll(reason?: string): Promise<void> {
    for (const [name, instance] of this.instances) {
      await this.inTransition(instance, async () => {
        instance.epoch++;
        instance.suspending = true;
        try {
          if (instance.startCalled && instance.plugin.onShutdown) {
            await this.runner.runCleanup(name, "onShutdown", () =>
              instance.plugin.onShutdown!(reason),
            );
          }
        } finally {
          instance.suspending = false;
        }
        const storage = instance.context.storage;
        try {
          storage.flush();
        } catch (e) {
          logger.warn(`Failed to flush storage for "${name}":`, e);
        }
        instance.started = false;
        instance.startCalled = false;
        logger.info(`Plugin "${name}" shut down`);
      });
    }
    this.instances.clear();
    this.domainMappings.clear();
    this.domainMappingOwners.clear();
  }

  getPlugin(name: string): MatterHubPlugin | undefined {
    return this.instances.get(name)?.plugin;
  }

  getMetadata(): PluginMetadata[] {
    return Array.from(this.instances.values()).map((i) => i.metadata);
  }

  getDevices(pluginName: string): PluginDevice[] {
    const instance = this.instances.get(pluginName);
    return instance ? Array.from(instance.devices.values()) : [];
  }

  getAllDevices(): Array<{ pluginName: string; device: PluginDevice }> {
    const result: Array<{ pluginName: string; device: PluginDevice }> = [];
    for (const [pluginName, instance] of this.instances) {
      for (const device of instance.devices.values()) {
        result.push({ pluginName, device });
      }
    }
    return result;
  }

  getCircuitBreakerStates(): Map<string, CircuitBreakerState> {
    return this.runner.getAllStates();
  }

  // Only enablePlugin starts a plugin, a bare breaker reset left it enabled
  // but never mounted.
  resetPlugin(pluginName: string): Promise<PluginMetadata | undefined> {
    return this.enablePlugin(pluginName);
  }

  /**
   * Disable a plugin: stop it, unmount its devices, and persist the choice so
   * a bridge restart does not bring it back (#439). The shutdown runs outside
   * the circuit breaker, a broken plugin still has to release its resources.
   * Returns the resulting metadata, or undefined for an unknown name.
   */
  async disablePlugin(pluginName: string): Promise<PluginMetadata | undefined> {
    const instance = this.instances.get(pluginName);
    if (!instance) return undefined;
    return this.inTransition(instance, async () => {
      this.persistEnabled(pluginName, false);
      instance.metadata.enabled = false;
      instance.epoch++;
      instance.suspending = true;
      try {
        if (instance.startCalled && instance.plugin.onShutdown) {
          await this.runner.runCleanup(pluginName, "onShutdown", () =>
            instance.plugin.onShutdown!("Plugin disabled"),
          );
        }
        instance.started = false;
        instance.startCalled = false;
        await this.sweepDevices(pluginName, instance);
      } finally {
        instance.suspending = false;
      }
      for (const [domain, owner] of this.domainMappingOwners) {
        if (owner === pluginName) {
          this.domainMappings.delete(domain);
          this.domainMappingOwners.delete(domain);
        }
      }
      return instance.metadata;
    });
  }

  // Unmount whatever a shutdown left registered, keeping the numbers.
  private async sweepDevices(
    pluginName: string,
    instance: PluginInstance,
  ): Promise<void> {
    for (const deviceId of [...instance.devices.keys()]) {
      instance.devices.delete(deviceId);
      await this.onDeviceUnregistered?.(pluginName, deviceId, {
        keepIdentity: true,
      });
    }
  }

  /**
   * Enable a plugin, persist the choice, and start it right away so its
   * devices come back without a bridge restart. Returns the resulting
   * metadata, or undefined for an unknown name.
   */
  async enablePlugin(pluginName: string): Promise<PluginMetadata | undefined> {
    const instance = this.instances.get(pluginName);
    if (!instance) return undefined;
    return this.inTransition(instance, async () => {
      this.persistEnabled(pluginName, true);
      this.runner.resetCircuitBreaker(pluginName);
      instance.metadata.enabled = true;
      if (instance.started) return instance.metadata;
      // A start that failed or timed out may still hold what it set up.
      if (instance.startCalled) {
        instance.epoch++;
        instance.suspending = true;
        try {
          if (instance.plugin.onShutdown) {
            await this.runner.runCleanup(pluginName, "onShutdown", () =>
              instance.plugin.onShutdown!("Plugin restarting"),
            );
          }
          await this.sweepDevices(pluginName, instance);
        } finally {
          instance.suspending = false;
        }
      }
      instance.startCalled = false;
      // A save parked during the disable becomes the config this start
      // reads, or the old config would mount first and the parked one
      // remount everything right behind it. Cleared only once persisted, so
      // a failed start cannot lose it.
      const pending = instance.pendingConfig;
      if (pending) {
        try {
          await instance.context.storage.set(PLUGIN_CONFIG_KEY, pending);
          await instance.context.storage.flush?.();
          instance.metadata.config = pending;
          instance.pendingConfig = undefined;
        } catch (e) {
          logger.warn(
            `Failed to persist the parked config for "${pluginName}", it stays parked:`,
            e,
          );
        }
      }
      logger.info(`Starting plugin: ${pluginName}`);
      const epoch = ++instance.epoch;
      instance.startCalled = true;
      await this.runner.run(pluginName, "onStart", () =>
        instance.plugin.onStart(instance.contextAt(epoch)),
      );
      if (this.runner.isDisabled(pluginName)) {
        instance.metadata.enabled = false;
        return instance.metadata;
      }
      if (this.runner.getState(pluginName).failures === 0) {
        instance.started = true;
      }
      this.syncCurrentConfig(pluginName, instance);
      if (instance.started && instance.plugin.onConfigure) {
        await this.runner.run(pluginName, "onConfigure", () =>
          instance.plugin.onConfigure!(),
        );
      }
      return instance.metadata;
    });
  }

  private readEnabledState(): Record<string, boolean> {
    try {
      if (fs.existsSync(this.stateFile)) {
        return JSON.parse(fs.readFileSync(this.stateFile, "utf-8"));
      }
    } catch (e) {
      logger.warn(`Failed to read the plugin state file:`, e);
    }
    return {};
  }

  private persistEnabled(pluginName: string, enabled: boolean): void {
    try {
      const state = this.readEnabledState();
      state[pluginName] = enabled;
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
      const tmp = `${this.stateFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
      fs.renameSync(tmp, this.stateFile);
    } catch (e) {
      logger.warn(
        `Failed to persist enabled=${enabled} for "${pluginName}":`,
        e,
      );
      throw e;
    }
  }

  getConfigSchema(pluginName: string): PluginConfigSchema | undefined {
    const instance = this.instances.get(pluginName);
    if (!instance) return undefined;
    try {
      return instance.plugin.getConfigSchema?.();
    } catch (e) {
      logger.warn(`Plugin "${pluginName}" getConfigSchema failed:`, e);
      return undefined;
    }
  }

  getDomainMappings(): Map<string, PluginDomainMapping> {
    return new Map(this.domainMappings);
  }

  async updateConfig(
    pluginName: string,
    config: Record<string, unknown>,
  ): Promise<boolean> {
    const instance = this.instances.get(pluginName);
    if (!instance) return false;
    return this.inTransition(instance, async () => {
      config = { ...config };
      // The listing redacts secret fields to the placeholder; a save carrying
      // it back means "keep what is stored", never store the placeholder
      // itself.
      const schema = this.getConfigSchema(pluginName);
      if (schema) {
        for (const [key, prop] of Object.entries(schema.properties)) {
          if (prop.secret && config[key] === SECRET_UNCHANGED) {
            const stored = instance.metadata.config[key];
            if (stored == null) delete config[key];
            else config[key] = stored;
          }
        }
      }
      if (instance.metadata.source === "builtin") {
        instance.context.storage.saveConfig(config);
      } else if (!this.registry?.updateConfig(instance.packageName, config)) {
        throw new Error(`No installed package named "${instance.packageName}"`);
      }
      instance.metadata.config = config;
      if (instance.plugin.onConfigChanged) {
        if (!instance.metadata.enabled) {
          if (instance.metadata.source !== "builtin")
            instance.pendingConfig = config;
        } else {
          const applied = await this.runner.run(
            pluginName,
            "onConfigChanged",
            async () => {
              await instance.plugin.onConfigChanged!(config);
              return true;
            },
          );
          if (!applied)
            throw new Error(
              `Plugin "${pluginName}" saved the config but could not apply it`,
            );
        }
      }
      return true;
    });
  }
}
