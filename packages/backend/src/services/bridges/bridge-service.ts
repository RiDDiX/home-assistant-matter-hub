import crypto from "node:crypto";
import type {
  BridgeBasicInformation,
  BridgeData,
  CreateBridgeRequest,
  UpdateBridgeRequest,
} from "@home-assistant-matter-hub/common";
import { Logger } from "@matter/general";
import { Service } from "../../core/ioc/service.js";
import {
  MAX_RECOVERY_INTERVAL_MS,
  MIN_RECOVERY_INTERVAL_MS,
  type RecoverySettings,
} from "../storage/app-settings-storage.js";
import {
  type BridgeStorage,
  RESERVED_BRIDGE_IDS,
} from "../storage/bridge-storage.js";
import type { Bridge } from "./bridge.js";
import { HA_READY_WAIT_COMMISSIONED_MS } from "./bridge-base.js";
import type { BridgeFactory } from "./bridge-factory.js";
import { pairingGraces } from "./ignored-controllers.js";

export interface BridgeServiceProps {
  basicInformation: BridgeBasicInformation;
  autoRecovery?: boolean;
  recoveryIntervalMs?: number;
}

export interface RecoveryAttempt {
  timestamp: string;
  bridgeId: string;
  bridgeName: string;
  outcome: "success" | "failed";
}

// Keep the interval sane even if it came from corrupted storage or a bad flag,
// so a 0 or NaN can never turn the timer into a tight loop.
function clampRecoveryInterval(ms: number): number {
  if (!Number.isFinite(ms)) return 60000;
  return Math.min(
    Math.max(ms, MIN_RECOVERY_INTERVAL_MS),
    MAX_RECOVERY_INTERVAL_MS,
  );
}

// a hung bridge must not keep the others from picking up registry changes
const REFRESH_TIMEOUT_MS = 120_000;
// a paired bridge may legitimately wait that long for HA
const START_TIMEOUT_MS = HA_READY_WAIT_COMMISSIONED_MS + 60_000;
const STOP_TIMEOUT_MS = 90_000;

// undefined when the work is still running after ms, rejects with its error
export async function settlesWithin<T>(
  work: Promise<T>,
  ms: number,
): Promise<{ value: T } | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
  });
  try {
    return await Promise.race([work.then((value) => ({ value })), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export class BridgeService extends Service {
  private readonly pendingPorts = new Set<number>();
  private readonly deleting = new Map<string, Promise<void>>();
  private readonly updating = new Map<string, Promise<unknown>>();
  private readonly slowRefreshes = new Map<string, boolean>();
  private readonly log = Logger.get("BridgeService");
  public readonly bridges: Bridge[] = [];
  public autoRecoveryEnabled = false;
  public lastRecoveryAttempt?: Date;
  public recoveryCount = 0;

  // Called whenever a bridge's status changes (start, stop, update, delete, recovery).
  // Set by the caller (e.g. start-handler) to broadcast updates via WebSocket.
  public onBridgeChanged?: (bridgeId: string) => void;

  private recoveryInterval?: ReturnType<typeof setInterval>;
  private recoveryIntervalMs = 60000;
  private recoveryInProgress = false;
  private startRun = 0;
  private _recoveryHistory: RecoveryAttempt[] = [];
  private lastReactiveRecovery = 0;
  private static readonly MAX_RECOVERY_HISTORY = 20;
  private static readonly REACTIVE_DEBOUNCE_MS = 5000;

  constructor(
    private readonly bridgeStorage: BridgeStorage,
    private readonly bridgeFactory: BridgeFactory,
    private readonly props: BridgeServiceProps,
  ) {
    super("BridgeService");
    this.autoRecoveryEnabled = props.autoRecovery ?? true;
    this.recoveryIntervalMs = clampRecoveryInterval(
      props.recoveryIntervalMs ?? 60000,
    );
  }

  protected override async initialize() {
    // Snapshot first: addBridge mutates this.bridges and we may rewrite a port.
    for (const data of [...this.bridgeStorage.bridges]) {
      let normalized = data;
      try {
        normalized = this.normalizeBridgeData(data);
        // the schema takes two letters only, a stored "USA" would fail every save
        if (
          normalized.countryCode != null &&
          !/^[A-Za-z]{2}$/.test(normalized.countryCode)
        ) {
          this.log.warn(
            `Bridge ${normalized.name} country code "${normalized.countryCode}" is not two letters, dropped`,
          );
          const { countryCode: _, ...rest } = normalized;
          normalized = rest;
        }
        if (this.portUsed(normalized.port)) {
          // Two stored bridges want the same port. Only one can bind it, so move
          // this one to a free port instead of letting it fail offline (#378).
          const freePort = this.getNextAvailablePort(normalized.port);
          this.log.warn(
            `Bridge ${normalized.name} port ${normalized.port} already in use, moved to ${freePort}`,
          );
          normalized = { ...normalized, port: freePort };
        }
        await this.bridgeStorage.add(normalized);
        await this.addBridge(normalized);
      } catch (e) {
        // one broken bridge must not keep the others from loading, its stored
        // record still owns the port
        if (typeof normalized.port === "number") {
          this.pendingPorts.add(normalized.port);
        }
        this.log.error(
          `Failed to load bridge ${normalized.id} (${normalized.name}):`,
          e,
        );
      }
    }
    if (this.autoRecoveryEnabled) {
      this.startAutoRecovery();
    }
  }

  private normalizeBridgeData(bridgeData: BridgeData): BridgeData {
    const { basicInformation } = bridgeData;
    const current = this.props.basicInformation;
    return {
      ...bridgeData,
      basicInformation: {
        ...basicInformation,
        hardwareVersionString:
          basicInformation.hardwareVersionString ??
          current.hardwareVersionString ??
          String(basicInformation.hardwareVersion),
        // the spec wants the running software here, not the one that created the bridge
        softwareVersion: current.softwareVersion,
        softwareVersionString:
          current.softwareVersionString ?? String(current.softwareVersion),
      },
    };
  }

  private startAutoRecovery() {
    this.recoveryInterval = setInterval(() => {
      this.attemptRecovery();
    }, this.recoveryIntervalMs);
  }

  private stopAutoRecovery() {
    if (this.recoveryInterval) {
      clearInterval(this.recoveryInterval);
      this.recoveryInterval = undefined;
    }
  }

  get recoverySettings(): RecoverySettings {
    return {
      autoRecoveryEnabled: this.autoRecoveryEnabled,
      recoveryIntervalMs: this.recoveryIntervalMs,
    };
  }

  get recoveryHistory(): RecoveryAttempt[] {
    return [...this._recoveryHistory];
  }

  // Apply persisted recovery settings (at startup) or a change from the UI.
  applyRecoverySettings(settings: RecoverySettings) {
    this.autoRecoveryEnabled = settings.autoRecoveryEnabled;
    this.recoveryIntervalMs = clampRecoveryInterval(
      settings.recoveryIntervalMs,
    );
    this.stopAutoRecovery();
    if (this.autoRecoveryEnabled) {
      this.startAutoRecovery();
    }
  }

  // Run a recovery pass right away, e.g. just after Home Assistant reconnects,
  // instead of waiting for the next interval. Debounced so a burst of reconnect
  // events only triggers one pass. Still only touches failed bridges.
  recoverFailedBridgesNow() {
    if (!this.autoRecoveryEnabled) return;
    const now = Date.now();
    if (now - this.lastReactiveRecovery < BridgeService.REACTIVE_DEBOUNCE_MS) {
      return;
    }
    this.lastReactiveRecovery = now;
    void this.attemptRecovery();
  }

  private async attemptRecovery() {
    if (this.recoveryInProgress) return;
    const failedBridges = this.bridges.filter(
      (b) => b.data.status === "failed",
    );
    if (failedBridges.length === 0) return;

    this.recoveryInProgress = true;
    this.lastRecoveryAttempt = new Date();
    try {
      for (const bridge of failedBridges) {
        // the pass can take minutes, a bridge stopped or deleted meanwhile stays down
        const { status } = bridge.data;
        if (status !== "failed") continue;
        try {
          if (!(await settlesWithin(bridge.start(), START_TIMEOUT_MS))) {
            this.log.warn(`Recovery timed out for bridge ${bridge.id}`);
            this.recordRecovery(bridge, "failed");
            continue;
          }
          // start() catches its own errors and leaves the bridge failed
          if (bridge.data.status !== "running") {
            this.log.warn(`Recovery attempt failed for bridge ${bridge.id}`);
            this.recordRecovery(bridge, "failed");
            continue;
          }
          this.recoveryCount++;
          this.recordRecovery(bridge, "success");
        } catch (e) {
          this.log.warn(`Recovery attempt failed for bridge ${bridge.id}:`, e);
          this.recordRecovery(bridge, "failed");
        }
      }
    } finally {
      this.recoveryInProgress = false;
    }
  }

  private recordRecovery(bridge: Bridge, outcome: "success" | "failed") {
    this._recoveryHistory.push({
      timestamp: new Date().toISOString(),
      bridgeId: bridge.id,
      bridgeName: bridge.data.name,
      outcome,
    });
    if (this._recoveryHistory.length > BridgeService.MAX_RECOVERY_HISTORY) {
      this._recoveryHistory.shift();
    }
  }

  async restartBridge(bridgeId: string): Promise<boolean> {
    const bridge = this.get(bridgeId);
    if (!bridge || this.deleting.has(bridgeId)) return false;
    await this.enqueue(bridgeId, () => bridge.stop());
    if (this.deleting.has(bridgeId) || !this.bridges.includes(bridge)) {
      return false;
    }
    await bridge.start();
    return true;
  }

  isDeleting(bridgeId: string): boolean {
    return this.deleting.has(bridgeId);
  }

  override async dispose(): Promise<void> {
    this.stopAutoRecovery();
    await Promise.all(this.bridges.map((bridge) => bridge.dispose()));
  }

  getNextAvailablePort(startPort = 5540): number {
    const usedPorts = new Set([
      ...this.bridges.map((b) => b.data.port),
      ...this.pendingPorts,
    ]);
    const start =
      Number.isInteger(startPort) && startPort >= 1 && startPort <= 65535
        ? startPort
        : 5540;
    for (let port = start; port <= 65535; port++)
      if (!usedPorts.has(port)) return port;
    for (let port = 5540; port < start; port++)
      if (!usedPorts.has(port)) return port;
    for (let port = 1; port < Math.min(start, 5540); port++)
      if (!usedPorts.has(port)) return port;
    throw new Error("No available bridge port");
  }

  startAll() {
    return this.startInOrder(++this.startRun, this.bridges);
  }

  private async startInOrder(run: number, bridges: Bridge[], notify = false) {
    // Sort bridges by priority (lower = starts first), default priority is 100
    const sortedBridges = [...bridges].sort((a, b) => {
      const priorityA = a.data.priority ?? 100;
      const priorityB = b.data.priority ?? 100;
      return priorityA - priorityB;
    });
    for (const bridge of sortedBridges) {
      // a stopAll or restartAll since then owns the bridges
      if (run !== this.startRun) return;
      if (this.deleting.has(bridge.id) || !this.bridges.includes(bridge))
        continue;
      try {
        const start = bridge.start();
        if (!(await settlesWithin(start, START_TIMEOUT_MS))) {
          this.log.warn(
            `Start of bridge ${bridge.id} still pending after ${START_TIMEOUT_MS / 60_000} min, continuing with the next bridge`,
          );
          start.catch((e) =>
            this.log.error(`Failed to start bridge ${bridge.id}:`, e),
          );
        } else if (notify) {
          this.onBridgeChanged?.(bridge.id);
        }
      } catch (e) {
        // Isolate per-bridge failures so one failing bridge doesn't prevent others from starting
        this.log.error(`Failed to start bridge ${bridge.id}:`, e);
      }
    }
  }

  async stopAll() {
    this.startRun++;
    // Stop all bridges in parallel, stops are independent and a multi-bridge
    // shutdown should not wait for each one serially.
    await Promise.all(
      this.bridges.map(async (bridge) => {
        try {
          await bridge.stop();
          this.onBridgeChanged?.(bridge.id);
        } catch (e) {
          this.log.error(`Failed to stop bridge ${bridge.id}:`, e);
        }
      }),
    );
  }

  async restartAll() {
    const run = ++this.startRun;
    // Stop in parallel (no ordering requirement), then start sequentially
    // by priority so low-priority bridges always come up first.
    const stopped = await Promise.all(
      this.bridges.map(async (bridge) => {
        if (this.deleting.has(bridge.id)) return;
        try {
          if (await settlesWithin(bridge.stop(), STOP_TIMEOUT_MS)) {
            return bridge;
          }
          this.log.warn(`Stop of bridge ${bridge.id} timed out during restart`);
        } catch (e) {
          this.log.error(
            `Failed to stop bridge ${bridge.id} during restart:`,
            e,
          );
        }
      }),
    );
    await this.startInOrder(
      run,
      stopped.filter((bridge) => bridge !== undefined),
      true,
    );
  }

  async refreshAll(): Promise<boolean> {
    let complete = true;
    // a delete finishing mid-pass must not shift the next bridge out of the loop
    for (const bridge of [...this.bridges]) {
      if (this.deleting.has(bridge.id)) continue;
      // the follow-up of a slow refresh owns this bridge, not the caller's retries
      if (this.slowRefreshes.has(bridge.id)) {
        this.slowRefreshes.set(bridge.id, true);
        continue;
      }
      try {
        const refresh = bridge.refreshDevices(true);
        const settled = await settlesWithin(refresh, REFRESH_TIMEOUT_MS);
        if (!settled) {
          this.log.warn(
            `Refresh of bridge ${bridge.id} did not finish within ${REFRESH_TIMEOUT_MS / 1000} s, continuing with the next bridge`,
          );
          this.slowRefreshes.set(bridge.id, false);
          const failed = (e: unknown) =>
            this.log.error(`Failed to refresh bridge ${bridge.id}:`, e);
          // a delete removes the bridge from the list only after stopping it
          const live = () =>
            this.bridges.includes(bridge) && !this.deleting.has(bridge.id);
          void refresh.catch(failed).then(async () => {
            try {
              while (live()) {
                this.slowRefreshes.set(bridge.id, false);
                try {
                  if (!(await bridge.refreshDevices(true))) {
                    this.log.warn(
                      `Refresh of bridge ${bridge.id} is still incomplete`,
                    );
                  }
                } catch (e) {
                  failed(e);
                }
                try {
                  if (live()) this.onBridgeChanged?.(bridge.id);
                } catch (e) {
                  failed(e);
                }
                // a pass skipped during this attempt may carry a newer registry change
                if (!this.slowRefreshes.get(bridge.id)) break;
              }
            } finally {
              this.slowRefreshes.delete(bridge.id);
            }
          });
          continue;
        }
        this.onBridgeChanged?.(bridge.id);
        if (!settled.value) complete = false;
      } catch (e) {
        complete = false;
        // Isolate per-bridge failures so one failing bridge doesn't block others
        this.log.error(`Failed to refresh bridge ${bridge.id}:`, e);
      }
    }
    return complete;
  }

  get(id: string): Bridge | undefined {
    return this.bridges.find((bridge) => bridge.id === id);
  }

  async create(request: CreateBridgeRequest): Promise<Bridge> {
    // assign the next free port server-side when the request omits it
    const port = request.port ?? this.getNextAvailablePort();
    if (this.portUsed(port)) {
      throw new Error(`Port already in use: ${port}`);
    }
    // two creates racing on the same free port must not both pass
    this.pendingPorts.add(port);
    try {
      const bridge = await this.addStoredBridge({
        ...request,
        port,
        id: crypto.randomUUID().replace(/-/g, ""),
        basicInformation: this.props.basicInformation,
      });
      await bridge.start();
      this.onBridgeChanged?.(bridge.id);
      return bridge;
    } finally {
      this.pendingPorts.delete(port);
    }
  }

  // Apply an imported bridge live: overwrite the bridge with the same id or
  // add and start a new one. A taken port moves like it would on startup.
  async importBridge(
    data: BridgeData,
    overwriteExisting = true,
  ): Promise<Bridge> {
    if (RESERVED_BRIDGE_IDS.has(data.id)) throw new Error("Invalid bridge id");
    // overwrite or add and the port are decided when the job runs, not when requested
    return this.enqueue(data.id, async () => {
      // a stored bridge that failed to load keeps its port until the import replaces it
      const failed = this.get(data.id)
        ? undefined
        : this.bridgeStorage.bridges.find((b) => b.id === data.id);
      if (!overwriteExisting && (failed || this.get(data.id)))
        throw new Error(`Bridge ${data.id} already exists`);
      if (failed) this.pendingPorts.delete(failed.port);
      const port = this.portUsed(data.port, [data.id])
        ? this.getNextAvailablePort(data.port)
        : data.port;
      if (this.get(data.id)) {
        const { basicInformation: _, ...config } = data;
        const updated = await this.runUpdate({ ...config, port });
        if (!updated) throw new Error("Bridge was removed during import");
        return updated;
      }
      this.pendingPorts.add(port);
      try {
        const bridge = await this.addStoredBridge(
          this.normalizeBridgeData({ ...data, port }),
        );
        await bridge.start();
        this.onBridgeChanged?.(bridge.id);
        return bridge;
      } finally {
        this.pendingPorts.delete(port);
        if (failed && !this.get(data.id)) this.pendingPorts.add(failed.port);
      }
    });
  }

  update(request: UpdateBridgeRequest): Promise<Bridge | undefined> {
    // a second save or priority change waits, the running one holds this bridge's ports
    return this.enqueue(request.id, () => this.runUpdate(request));
  }

  // every mutation of a bridge runs one at a time in arrival order
  private enqueue<T>(id: string, work: () => Promise<T>): Promise<T> {
    const previous = this.updating.get(id);
    const run: Promise<T> = (
      previous ? previous.catch(() => {}).then(work) : work()
    ).finally(() => {
      if (this.updating.get(id) === run) {
        this.updating.delete(id);
      }
    });
    this.updating.set(id, run);
    return run;
  }

  private async runUpdate(
    request: UpdateBridgeRequest,
  ): Promise<Bridge | undefined> {
    const bridge = this.get(request.id);
    if (!bridge) {
      return;
    }
    const previousPort = bridge.data.port;
    if (
      this.portUsed(request.port, [request.id]) ||
      this.pendingPorts.has(previousPort)
    ) {
      throw new Error(
        `Port already in use: ${this.pendingPorts.has(previousPort) ? previousPort : request.port}`,
      );
    }
    // Keep the old port reserved until the node closes its old socket.
    this.pendingPorts.add(previousPort);
    this.pendingPorts.add(request.port);
    try {
      await bridge.update(request);
      // a delete that ran meanwhile already removed it from storage
      if (!this.bridges.includes(bridge)) return;
      await this.bridgeStorage.add(bridge.data);
      this.onBridgeChanged?.(bridge.id);
      // a fixed config should not wait for the next recovery pass
      if (
        bridge.data.status === "failed" &&
        !this.deleting.has(bridge.id) &&
        this.bridges.includes(bridge)
      ) {
        bridge
          .start()
          .catch((e) =>
            this.log.error(`Failed to start bridge ${bridge.id}:`, e),
          );
      }
      return bridge;
    } finally {
      this.pendingPorts.delete(previousPort);
      this.pendingPorts.delete(request.port);
    }
  }

  delete(bridgeId: string): Promise<void> {
    // a second delete while one runs (double click) waits for the first, but
    // runs again when other work of this bridge, e.g. an import, queued between
    const pending = this.deleting.get(bridgeId);
    if (pending && this.updating.get(bridgeId) === pending) return pending;
    const run = this.enqueue(bridgeId, () =>
      this.runDelete(bridgeId).finally(() => {
        if (this.deleting.get(bridgeId) === run) this.deleting.delete(bridgeId);
      }),
    );
    this.deleting.set(bridgeId, run);
    return run;
  }

  private async runDelete(bridgeId: string): Promise<void> {
    const bridge = this.bridges.find((bridge) => bridge.id === bridgeId);
    if (!bridge) {
      // a stored bridge that failed to load is not live but keeps its port
      const stored = this.bridgeStorage.bridges.find((b) => b.id === bridgeId);
      if (stored) {
        await this.bridgeStorage.remove(bridgeId);
        this.pendingPorts.delete(stored.port);
        pairingGraces.forget(bridgeId);
        this.onBridgeChanged?.(bridgeId);
      }
      return;
    }
    await bridge.stop();
    try {
      await bridge.delete();
    } catch (e) {
      // Ignore Matter.js internal errors during deletion
      // These occur when endpoints are already detached from the node
      const msg = e instanceof Error ? e.message : String(e);
      if (!msg.includes("Endpoint storage inaccessible")) {
        throw e;
      }
    }
    try {
      await bridge.dispose();
    } catch {
      // Ignore disposal errors during deletion
    }
    const index = this.bridges.indexOf(bridge);
    if (index >= 0) this.bridges.splice(index, 1);
    await this.bridgeStorage.remove(bridgeId);
    pairingGraces.forget(bridgeId);
    this.onBridgeChanged?.(bridgeId);
  }

  async updatePriorities(
    updates: Array<{ id: string; priority: number }>,
  ): Promise<void> {
    // queue every entry now, waiting per entry lets a later edit of the next bridge run first
    const jobs = updates.map((update) =>
      // read the data when the job runs, an earlier copy would undo the edits before it
      this.enqueue(update.id, async () => {
        const bridge = this.get(update.id);
        if (!bridge) return;
        // An update replaces the config, so carry every optional key over
        const currentData = bridge.data;
        await this.runUpdate({
          id: update.id,
          name: currentData.name,
          port: currentData.port,
          filter: currentData.filter,
          featureFlags: currentData.featureFlags,
          countryCode: currentData.countryCode,
          icon: currentData.icon,
          serialNumberSuffix: currentData.serialNumberSuffix,
          uniqueIdSuffix: currentData.uniqueIdSuffix,
          sessionMaxAgeHours: currentData.sessionMaxAgeHours,
          priority: update.priority,
        });
      }),
    );
    const failed = (await Promise.allSettled(jobs)).find(
      (r): r is PromiseRejectedResult => r.status === "rejected",
    );
    if (failed) throw failed.reason;
  }

  private async addBridge(bridgeData: BridgeData): Promise<Bridge> {
    const bridge = await this.bridgeFactory.create(bridgeData);
    // Wire up status change notifications so every transition
    // (Stopped → Starting → Running / Failed) is broadcast via WebSocket.
    bridge.onStatusChange = () => this.onBridgeChanged?.(bridge.id);
    this.bridges.push(bridge);
    return bridge;
  }

  // a bridge whose storage write failed must not stay listed unstored
  private async addStoredBridge(bridgeData: BridgeData): Promise<Bridge> {
    const bridge = await this.addBridge(bridgeData);
    try {
      await this.bridgeStorage.add(bridge.data);
    } catch (e) {
      const index = this.bridges.indexOf(bridge);
      if (index >= 0) this.bridges.splice(index, 1);
      try {
        await bridge.dispose();
      } catch {
        // the storage error is the one to report
      }
      throw e;
    }
    return bridge;
  }

  private portUsed(port: number, notId?: string[]): boolean {
    if (this.pendingPorts.has(port)) return true;
    return this.bridges
      .filter((bridge) => notId == null || !notId.includes(bridge.id))
      .some((bridge) => bridge.data.port === port);
  }
}
