import {
  BridgeStatus,
  type EntityCheckReason,
  type EntityCheckRow,
  type EntityCheckVerdict,
  type EntityNames,
  type ExposedDeviceType,
  type FailedEntity,
  isCoverPositionInverted,
  type UpdateBridgeRequest,
} from "@home-assistant-matter-hub/common";
import type { Endpoint } from "@matter/main";
import { BasicInformationServer } from "@matter/main/behaviors";
import { AdministratorCommissioning } from "@matter/main/clusters";
import { CommissioningServer, type ServerNode } from "@matter/main/node";
import {
  DeviceCommissioner,
  FabricManager,
  SessionManager,
} from "@matter/main/protocol";
import type { BetterLogger } from "../../core/app/logger.js";
import type { PairingObserver } from "../../matter/attestation-warning.js";
import { HomeAssistantEntityBehavior } from "../../matter/behaviors/home-assistant-entity-behavior.js";
import { updateEntityState } from "../../matter/endpoints/update-entity-state.js";
import {
  applyLegacySpecSessionParameters,
  specVersionValues,
} from "../../matter/legacy-spec-version.js";
import { applyTcpFlagBeforeStart } from "../../plugins/builtin/camera/camera-tcp-requirement.js";
import { ensureCommissioningConfig } from "../../utils/ensure-commissioning-config.js";
import { isHeapUnderPressure, logMemoryUsage } from "../../utils/log-memory.js";
import { diagnosticEventBus } from "../diagnostics/diagnostic-event-bus.js";
import { HomeAssistantRegistry } from "../home-assistant/home-assistant-registry.js";
import type {
  BridgeDataProvider,
  BridgeServerStatus,
} from "./bridge-data-provider.js";
import { BridgeRegistry } from "./bridge-registry.js";
import { SessionSupervisor } from "./session-supervisor.js";

// Auto Force Sync interval in milliseconds (90 seconds).
// When autoForceSync is enabled, this pushes changed entity states to
// Matter controllers. matter.js handles subscription keepalive internally
// via empty DataReports every ~sendInterval.
const AUTO_FORCE_SYNC_INTERVAL_MS = 90_000;

// a start whose server.start never settles must not block stop, and with it
// dispose and shutdown
const START_WAIT_MS = 60_000;

// a node that goes online before HA is ready shows controllers an empty set
// and every device comes back a refresh later (#543). A stop ends the wait,
// shutdown has only a few seconds.
const HA_READY_WAIT_MS = 30_000;
// a paired controller sees an empty start as every device removed, and HA
// can take minutes to run after a host reboot
export const HA_READY_WAIT_COMMISSIONED_MS = 10 * 60_000;
const HA_READY_POLL_MS = 3000;
// bridges start one after the other, once one gave up the others do not
// wait the full time again for the same HA outage. Only for a while: HA can
// recover through the auto-refresh, which never clears it, and fail again.
const HA_WAIT_GAVE_UP_MS = 2 * 60_000;
let haWaitGaveUpAt = Number.NEGATIVE_INFINITY;
// a short give up must not cut a commissioned bridge's longer wait
let haWaitGaveUpBound = 0;

// matter.js closes the window of an unpaired node after 48 h without telling
// anyone, so a running bridge checks for that and reopens it
export const COMMISSIONING_CHECK_MS = 10 * 60_000;

// left over from the last run on a stopped bridge, the other answers of an
// entity check come from the settings and hold either way
const RUNNING_ONLY: readonly EntityCheckReason[] = [
  "exposed",
  "grouped",
  "failed",
  "unknown",
];

interface LifecycleEndpointManager {
  entityNames(entityId: string): EntityNames;
  explainEntity(entityId: string): EntityCheckVerdict;
  readonly failedEntities: FailedEntity[];
  readonly refreshDeferred: boolean;
  readonly waitingForAllocatedEndpointState: boolean;
  readonly allocatedEndpointFailed: boolean;
  refreshDevices(checkFilteredReservations?: boolean): Promise<boolean>;
  startObserving(): Promise<void>;
  stopObserving(): void;
}

/**
 * Lifecycle shared by the aggregator Bridge and the ServerModeBridge, so
 * guards added to one cannot be missing from the other again.
 */
export abstract class BridgeBase<
  S extends ServerNode &
    PairingObserver & {
      factoryReset(): Promise<void>;
      eraseOnline?: () => Promise<void>;
    },
  M extends LifecycleEndpointManager,
> {
  protected readonly sessions: SessionSupervisor;

  protected status: BridgeServerStatus = {
    code: BridgeStatus.Stopped,
    reason: undefined,
  };

  // Called whenever the bridge status changes. Set by BridgeService to
  // broadcast updates via WebSocket so the frontend sees every transition
  // (e.g. Stopped → Starting → Running).
  public onStatusChange?: () => void;

  private autoForceSyncTimer: ReturnType<typeof setInterval> | null = null;
  private commissioningCheckTimer: ReturnType<typeof setInterval> | null = null;

  // Serialize concurrent lifecycle calls so auto-recovery and a manual
  // restartBridge can't race past each other's Starting/Stopping states.
  private startInFlight?: Promise<void>;
  private stopInFlight?: Promise<void>;
  private timedOutStartTeardown?: Promise<void>;
  // a stop during a start: the start does not take the node online
  private stopRequest?: symbol;
  private startedFor?: symbol;
  private resetInFlight?: Promise<void>;
  private wakeHaWait?: () => void;
  private pairingRefusedAt?: string;
  private pairingClearedAt = 0;

  // Tracks the last synced state JSON per entity to avoid pushing unchanged states.
  // Key: entity_id, Value: JSON.stringify of entity.state
  protected readonly lastSyncedStates = new Map<string, string>();

  protected constructor(
    protected readonly log: BetterLogger,
    protected readonly dataProvider: BridgeDataProvider,
    protected readonly endpointManager: M,
    readonly server: S,
    sessionMaxAgeHours: number,
  ) {
    this.sessions = new SessionSupervisor(
      log,
      server,
      dataProvider,
      () => this.data,
      sessionMaxAgeHours,
    );
    server.eraseOnline = () => this.resetAfterLastFabric();
    server.pairingRefused = (startedAt) => {
      // reported late, a stop, reset or another pairing since then outdates it
      if (startedAt <= this.pairingClearedAt) return;
      this.setPairingRefused(new Date(startedAt).toISOString());
    };
    server.pairingCompleted = () => this.clearPairingRefused();
  }

  /** "Bridge" or "Server mode bridge", for status reasons and events. */
  protected abstract get label(): string;

  /** The device endpoints directly under the node or the aggregator. */
  protected abstract topLevelEndpoints(): Endpoint[];

  /** Runs right before server.start, once the endpoints are mounted. */
  protected async onServerStarting(): Promise<void> {}

  /** Runs after server.start, before the bridge reports Running. */
  protected async onServerStarted(): Promise<void> {}

  /** Runs after the controller sessions closed, before the node cancels. */
  protected async onServerStopping(): Promise<void> {}

  get id(): string {
    return this.dataProvider.id;
  }

  get data() {
    const data = this.dataProvider.withMetadata(
      this.status,
      this.server,
      this.topLevelEndpoints().length,
      this.endpointManager.failedEntities,
      this.getExposedDeviceTypes(),
      this.pairingRefusedAt,
    );
    return {
      ...data,
      controllerWarnings: data.controllerWarnings?.map((w) => ({
        ...w,
        ...this.entityNames(w.entityId),
      })),
    };
  }

  /** UI, device and area name of an entity (#589, #580), never for Matter. */
  entityNames(entityId: string): EntityNames {
    return this.endpointManager.entityNames(entityId);
  }

  /** Whether this bridge exposes an entity, and if not, why. */
  checkEntity(entityId: string): EntityCheckRow {
    const verdict = this.endpointManager.explainEntity(entityId);
    const { device } = verdict;
    return {
      bridgeId: this.id,
      bridgeName: this.dataProvider.name,
      ...(this.status.code !== BridgeStatus.Running &&
      RUNNING_ONLY.includes(verdict.reason)
        ? { reason: "bridge_not_running" }
        : {
            ...verdict,
            ...(device && {
              device: { ...device, ...this.entityNames(device.entityId) },
            }),
          }),
    };
  }

  /**
   * The entity id and numeric Matter device type of every exposed endpoint,
   * walking composed sub-endpoints. Used to warn when a device type is not
   * supported by a commissioned controller (#365 class).
   */
  getExposedDeviceTypes(): ExposedDeviceType[] {
    const out: ExposedDeviceType[] = [];
    const collect = (ep: Endpoint, inheritedEntityId?: string) => {
      const entityId =
        (ep as { entityId?: string }).entityId ?? inheritedEntityId;
      const deviceTypeId = ep.type?.deviceType;
      if (typeof deviceTypeId === "number" && entityId) {
        out.push({ entityId, deviceTypeId });
      }
      for (const child of ep.parts) {
        collect(child, entityId);
      }
    };
    for (const ep of this.topLevelEndpoints()) {
      collect(ep);
    }
    return out;
  }

  getSessionInfo() {
    return this.sessions.getSessionInfo();
  }

  async initialize(): Promise<void> {
    await this.server.construction.ready.then();
    try {
      await this.refreshDevices();
    } catch (e) {
      // start refreshes again and marks the bridge failed with the reason
      this.log.warn("Initial device refresh failed:", e);
    }
  }

  async dispose(): Promise<void> {
    await this.stop();
  }

  /** Resolves false when matching entities stayed unmounted for a transient reason. */
  async refreshDevices(tick = false): Promise<boolean> {
    let complete = false;
    try {
      complete = await this.endpointManager.refreshDevices(
        this.status.code === BridgeStatus.Starting &&
          (this.server.env.maybeGet(FabricManager)?.length ?? 0) > 0,
      );
    } finally {
      // a start, update or API refresh earns new retries, a tick never does
      if (!complete && !tick) {
        this.server.env.maybeGet(BridgeRegistry)?.grantRefreshRetries();
      }
    }
    // Prune stale entries from lastSyncedStates for entities that were removed
    // same keys as forceSync, a composed child carries its own entity id
    const currentEntityIds = new Set<string>();
    for (const endpoint of this.entityEndpoints()) {
      try {
        currentEntityIds.add(
          endpoint.stateOf(HomeAssistantEntityBehavior).entity.entity_id,
        );
      } catch {
        // unreadable, forceSync skips it too
      }
    }
    for (const entityId of this.lastSyncedStates.keys()) {
      if (!currentEntityIds.has(entityId)) {
        this.lastSyncedStates.delete(entityId);
      }
    }
    return complete;
  }

  private setStatus(status: BridgeServerStatus) {
    this.status = status;
    this.onStatusChange?.();
  }

  private clearPairingRefused() {
    this.pairingClearedAt = Date.now();
    if (this.pairingRefusedAt) this.setPairingRefused(undefined);
  }

  private setPairingRefused(at: string | undefined) {
    this.pairingRefusedAt = at;
    // runs inside a pairing command or a timer, a throw would break those
    try {
      this.onStatusChange?.();
    } catch (e) {
      this.log.warn("Publishing the pairing notice failed:", e);
    }
  }

  private get stopRequested() {
    return this.stopRequest !== this.startedFor;
  }

  async start(): Promise<void> {
    const stopRequest = this.stopRequest;
    if (this.stopInFlight || this.timedOutStartTeardown) {
      await this.stopInFlight;
      await this.startInFlight;
      if (this.stopRequest !== stopRequest) return;
    }
    if (this.status.code === BridgeStatus.Running) {
      return;
    }
    if (this.startInFlight) {
      return this.startInFlight;
    }
    this.startInFlight = this.runStart().finally(() => {
      this.startInFlight = undefined;
      this.timedOutStartTeardown = undefined;
    });
    return this.startInFlight;
  }

  protected async runStart(): Promise<void> {
    this.lastSyncedStates.clear();
    this.startedFor = this.stopRequest;
    try {
      this.setStatus({
        code: BridgeStatus.Starting,
        reason: `The ${this.label.toLowerCase()} is starting... Please wait.`,
      });
      await this.refreshDevices();
      await this.waitForHomeAssistant();
      if (this.stopRequested) return;
      logMemoryUsage(
        this.log,
        `after refreshDevices (${this.topLevelEndpoints().length} endpoints)`,
      );
      this.endpointManager
        .startObserving()
        .catch((e) =>
          this.log.warn("Failed to subscribe to entity states:", e),
        );
      ensureCommissioningConfig(this.server);
      // before start: a fast commissioner can PASE immediately, and a node
      // kept across a flag change must follow the flag (#449)
      applyLegacySpecSessionParameters(
        this.server.env.get(SessionManager),
        this.dataProvider.featureFlags,
      );
      await this.server.setStateOf(
        BasicInformationServer,
        specVersionValues(this.dataProvider.featureFlags),
      );
      await applyTcpFlagBeforeStart(
        this.server,
        this.dataProvider.featureFlags,
      );
      // the node keeps its constructor port across cancel/start, a port edit
      // only reached BridgeData
      if (this.server.state.network.port !== this.dataProvider.port) {
        await this.server.set({ network: { port: this.dataProvider.port } });
      }
      await this.onServerStarting();
      if (this.stopRequested) return;
      // the node takes sessions and Subscribes before start() resolves
      this.sessions.start();
      await this.server.start();
      if (this.stopRequested) return;
      await this.onServerStarted();
      if (this.stopRequested) return;
      this.setStatus({ code: BridgeStatus.Running });
      this.startAutoForceSyncIfEnabled();

      // Force sync immediately on startup to push current HA state to controllers
      // before they reconnect and execute any queued commands
      if (this.dataProvider.featureFlags?.autoForceSync) {
        this.forceSync(true).catch((e) => {
          this.log.warn("Startup force sync failed:", e);
        });
      }

      this.commissioningCheckTimer = setInterval(
        () => this.reopenExpiredCommissioning(),
        COMMISSIONING_CHECK_MS,
      );
      logMemoryUsage(this.log, `${this.label.toLowerCase()} running`);
      this.log.info(`${this.label} started`);
      diagnosticEventBus.emit("bridge_started", `${this.label} started`, {
        bridgeId: this.id,
        bridgeName: this.dataProvider.name,
        details: { deviceCount: this.topLevelEndpoints().length },
      });
    } catch (e) {
      const reason = `Failed to start ${this.label.toLowerCase()} due to error:`;
      this.log.error(reason, e);
      if (this.stopRequested) return;
      await this.runStop();
      if (!this.stopRequested) {
        this.publishStop(BridgeStatus.Failed, `${reason}\n${e?.toString()}`);
      }
    } finally {
      if (this.timedOutStartTeardown) {
        // A late start can bring the node back online after the first teardown.
        this.timedOutStartTeardown = this.timedOutStartTeardown
          .catch(() => {})
          .then(() => this.runStop());
        await this.timedOutStartTeardown;
      }
    }
  }

  private async waitForHomeAssistant(): Promise<void> {
    const since = Date.now();
    const commissioned =
      (this.endpointManager.refreshDeferred ||
        this.endpointManager.waitingForAllocatedEndpointState ||
        this.endpointManager.allocatedEndpointFailed) &&
      this.server.env.get(FabricManager).length > 0;
    const missingAllocatedState = () =>
      commissioned && this.endpointManager.waitingForAllocatedEndpointState;
    const waiting = () =>
      this.endpointManager.refreshDeferred ||
      missingAllocatedState() ||
      (commissioned && this.endpointManager.allocatedEndpointFailed);
    const bound =
      commissioned && this.endpointManager.refreshDeferred
        ? HA_READY_WAIT_COMMISSIONED_MS
        : HA_READY_WAIT_MS;
    let deadline = since + bound;
    let nextInfo = since + 60_000;
    let reload: Promise<unknown> | undefined;
    while (waiting() && !this.stopRequested) {
      // Once HA runs, reserved endpoints get the shorter retry window so
      // one broken endpoint cannot hold back the remaining bridges.
      if (!this.endpointManager.refreshDeferred) {
        deadline = Math.min(deadline, Date.now() + HA_READY_WAIT_MS);
      }
      const left = deadline - Date.now();
      const gaveUp =
        this.endpointManager.refreshDeferred &&
        Date.now() - haWaitGaveUpAt < HA_WAIT_GAVE_UP_MS &&
        haWaitGaveUpBound >= bound;
      if (left <= 0 || gaveUp) {
        const reason =
          this.endpointManager.refreshDeferred || missingAllocatedState()
            ? "Home Assistant data not ready"
            : "Previously allocated endpoints not ready";
        this.log.warn(
          `${reason}${gaveUp ? "" : ` after ${Math.round((deadline - since) / 1000)}s`}, starting with what the bridge has`,
        );
        if (!gaveUp && this.endpointManager.refreshDeferred) {
          haWaitGaveUpAt = Date.now();
          haWaitGaveUpBound = bound;
        }
        return;
      }
      if (Date.now() >= nextInfo) {
        this.log.info(
          `Waiting for Home Assistant data, ${Math.round((Date.now() - since) / 1000)}s of ${Math.round((deadline - since) / 1000)}s`,
        );
        nextInfo += 60_000;
      }
      // Auto-refresh starts after all bridges, so fetch missing registry data here.
      const registry = this.server.env.maybeGet(HomeAssistantRegistry);
      if (
        !reload &&
        registry &&
        (missingAllocatedState() || Object.keys(registry.entities).length === 0)
      ) {
        reload = registry
          .reload()
          .catch((e) => this.log.debug("Registry reload failed:", e))
          .finally(() => {
            reload = undefined;
          });
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.min(HA_READY_POLL_MS, left));
        this.wakeHaWait = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      this.wakeHaWait = undefined;
      if (!this.stopRequested) await this.refreshDevices();
    }
    if (!waiting()) {
      haWaitGaveUpAt = Number.NEGATIVE_INFINITY;
    }
  }

  private async waitForStart(onTimeout?: () => void): Promise<void> {
    const start = this.startInFlight;
    if (!start) {
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bound = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), START_WAIT_MS);
    });
    try {
      if ((await Promise.race([start, bound])) === "timeout") {
        onTimeout?.();
        this.log.warn(
          `${this.id}: start still pending after ${START_WAIT_MS / 1000}s, stopping anyway`,
        );
      }
    } finally {
      clearTimeout(timer);
    }
  }

  async stop(
    code: BridgeStatus = BridgeStatus.Stopped,
    reason = "Manually stopped",
  ): Promise<void> {
    this.stopRequest = Symbol();
    this.wakeHaWait?.();
    // a pairing it cuts off was not refused by the controller
    this.pairingClearedAt = Date.now();
    if (this.stopInFlight) {
      return this.stopInFlight;
    }
    const previousTeardown = this.timedOutStartTeardown;
    const ready = previousTeardown
      ? previousTeardown.catch(() => {})
      : this.waitForStart(() => {
          this.timedOutStartTeardown = this.stopInFlight;
        });
    this.stopInFlight = ready
      .then(async () => {
        await this.runStop();
        this.publishStop(code, reason);
      })
      .finally(() => {
        this.stopInFlight = undefined;
      });
    if (previousTeardown) this.timedOutStartTeardown = this.stopInFlight;
    return this.stopInFlight;
  }

  protected async runStop(): Promise<void> {
    this.sessions.stop();
    this.stopAutoForceSync();
    if (this.commissioningCheckTimer) {
      clearInterval(this.commissioningCheckTimer);
      this.commissioningCheckTimer = null;
    }
    await this.sessions.closeActiveSessions();
    await this.onServerStopping();
    this.endpointManager.stopObserving();
    try {
      await this.server.cancel();
    } catch (e) {
      // Ignore mutex-closed errors during shutdown - this is expected
      // when the environment is being disposed
      const errorMessage = e instanceof Error ? e.message : String(e);
      if (
        !errorMessage.includes("mutex-closed") &&
        !errorMessage.includes("mutex is closed")
      ) {
        this.log.warn(`Error stopping ${this.label.toLowerCase()}:`, e);
      }
    }
  }

  private publishStop(code: BridgeStatus, reason: string): void {
    this.setStatus({ code, reason });
    diagnosticEventBus.emit(
      "bridge_stopped",
      `${this.label} stopped: ${reason}`,
      {
        bridgeId: this.id,
        bridgeName: this.dataProvider.name,
      },
    );
  }

  private startAutoForceSyncIfEnabled() {
    // Stop any existing timer first
    this.stopAutoForceSync();

    const forceSyncEnabled =
      this.dataProvider.featureFlags?.autoForceSync ?? false;

    if (!forceSyncEnabled) {
      return;
    }

    // Force sync pushes changed entity states to Matter controllers.
    // matter.js handles subscription keepalive internally via empty DataReports.
    this.autoForceSyncTimer = setInterval(() => {
      this.forceSync(true).catch((e) => {
        this.log.warn("Auto force sync failed:", e);
      });
    }, AUTO_FORCE_SYNC_INTERVAL_MS);

    this.log.info(`Force sync: every ${AUTO_FORCE_SYNC_INTERVAL_MS / 1000}s`);
  }

  private stopAutoForceSync() {
    if (this.autoForceSyncTimer) {
      clearInterval(this.autoForceSyncTimer);
      this.autoForceSyncTimer = null;
    }
  }

  async update(update: UpdateBridgeRequest): Promise<void> {
    // a port edit during Starting would skip the rebind below
    await this.waitForStart();
    try {
      const { code } = this.status;
      const rebind =
        update.port !== this.dataProvider.port &&
        (code === BridgeStatus.Running || code === BridgeStatus.Failed);
      const oldFlags = this.dataProvider.featureFlags;
      this.dataProvider.update(update);
      if (rebind) {
        await this.stop(BridgeStatus.Stopped, "Port changed");
        await this.start();
        return;
      }
      await this.refreshDevices();
      if (
        isCoverPositionInverted(oldFlags) !==
        isCoverPositionInverted(this.dataProvider.featureFlags)
      ) {
        this.reapplyCoverStates();
      }
      // Re-evaluate auto force sync and session rotation after config update,
      // not on a bridge a stop is taking down, it sets the status last
      if (this.status.code === BridgeStatus.Running && !this.stopInFlight) {
        this.startAutoForceSyncIfEnabled();
        // Re-read sessionMaxAgeHours so UI changes apply without restart (#287)
        this.sessions.reconfigure();
      }
    } catch (e) {
      const reason = `Failed to update ${this.label.toLowerCase()} due to error:`;
      this.log.error(reason, e);
      await this.stop(BridgeStatus.Failed, `${reason}\n${e?.toString()}`);
    }
  }

  // Every endpoint with an HA entity, composed sub-endpoints included (e.g.
  // ComposedSensorEndpoint has T/H/P sub-endpoints).
  private entityEndpoints(): Endpoint[] {
    const out: Endpoint[] = [];
    const collect = (ep: Endpoint) => {
      if (ep.behaviors.has(HomeAssistantEntityBehavior)) out.push(ep);
      for (const child of ep.parts) collect(child);
    };
    for (const ep of this.topLevelEndpoints()) collect(ep);
    return out;
  }

  // The cover conversion reads the flags live, but only a changed HA state runs
  // it again, so a cover space flip re-pushes each cover once (#448). Not
  // awaited, a cover whose construction never settles must not hold the save.
  private reapplyCoverStates() {
    const warn = (e: unknown) =>
      this.log.warn("Re-applying cover state after a feature flag change:", e);
    for (const endpoint of this.entityEndpoints()) {
      try {
        const { entity } = endpoint.stateOf(HomeAssistantEntityBehavior);
        if (entity.entity_id.startsWith("cover.")) {
          updateEntityState(endpoint).catch(warn);
        }
      } catch (e) {
        warn(e);
      }
    }
  }

  // beforeReset runs only after a successful erase, so a bridge that stopped
  // after the caller looked or failed to erase keeps what beforeReset drops.
  async factoryReset(beforeReset?: () => Promise<void>): Promise<boolean> {
    // A second request mid reset joins the first, it must not erase again.
    if (this.resetInFlight) {
      await this.resetInFlight;
      return true;
    }
    if (this.status.code !== BridgeStatus.Running) {
      return false;
    }
    await this.runReset(beforeReset);
    return true;
  }

  private runReset(beforeReset?: () => Promise<void>) {
    this.resetInFlight ??= this.runFactoryReset(beforeReset).finally(() => {
      this.resetInFlight = undefined;
    });
    return this.resetInFlight;
  }

  private async runFactoryReset(beforeReset?: () => Promise<void>) {
    const stopped = this.stopRequested;
    // Regular stop first, or the restart rejects every plugin as already
    // registered (#477, #478).
    const stopping = this.stop(BridgeStatus.Stopped, "Factory reset");
    // only a stop or delete from here on keeps the bridge down
    if (!stopped) this.startedFor = this.stopRequest;
    await stopping;
    try {
      await this.server.factoryReset();
      this.clearPairingRefused();
      await beforeReset?.();
    } catch (e) {
      this.log.error(`${this.id}: factory reset failed:`, e);
      // auto-recovery restarts only a Failed bridge
      if (!this.stopRequested) {
        await this.stop(
          BridgeStatus.Failed,
          `Factory reset failed:\n${e?.toString()}`,
        ).catch((e) =>
          this.log.error(`${this.id}: stop after failed reset:`, e),
        );
      }
      throw e;
    }
    if (this.stopRequested) return;
    await this.start();
  }

  // the node's erase hands an online reset here, matter.js runs it once the
  // last fabric is gone and its rejection would crash the runtime
  private async resetAfterLastFabric(): Promise<void> {
    try {
      await this.runReset();
    } catch (e) {
      this.log.error(
        `${this.id}: factory reset after the last fabric failed:`,
        e,
      );
    }
  }

  private async reopenExpiredCommissioning() {
    try {
      // a fabric exists from AddNOC on, so this also skips a pairing that is
      // finishing and not yet marked commissioned
      if (
        this.status.code !== BridgeStatus.Running ||
        this.server.env.get(FabricManager).length > 0 ||
        this.server.env.get(DeviceCommissioner).windowStatus !==
          AdministratorCommissioning.CommissioningWindowStatus.WindowNotOpen
      ) {
        return;
      }
      await this.server.act((agent) =>
        agent.get(CommissioningServer).enterCommissionableMode(),
      );
      this.log.info("Commissioning window expired before pairing, reopened it");
    } catch (e) {
      this.log.warn("Reopening commissioning failed:", e);
    }
  }

  /**
   * Open a basic commissioning window so additional controllers can pair.
   * After first commissioning the bridge stops advertising; this re-enables
   * mDNS commissionable advertising with the original passcode/discriminator
   * for the standard 15-minute window.
   */
  async openCommissioningWindow(): Promise<void> {
    if (this.status.code !== BridgeStatus.Running) {
      throw new Error("Bridge is not running");
    }
    const commissioning = this.server.state.commissioning;
    if (!commissioning.commissioned) {
      throw new Error("Bridge is not yet commissioned");
    }
    await this.server.act((agent) =>
      agent.get(CommissioningServer).enterCommissionableMode(),
    );
    this.log.info("Opened basic commissioning window for multi-fabric pairing");
  }

  // Manual force sync resends all states. Automatic sync skips unchanged states to limit traffic.
  async forceSync(changedOnly = false): Promise<number> {
    if (this.status.code !== BridgeStatus.Running) {
      return 0;
    }

    if (isHeapUnderPressure()) {
      this.log.warn(
        "Force sync skipped: heap under pressure, reduce entities or raise the heap (add-on: heap_size_mb, container: NODE_OPTIONS=--max-old-space-size)",
      );
      return 0;
    }

    let syncedCount = 0;
    let skippedCount = 0;

    for (const endpoint of this.entityEndpoints()) {
      try {
        const behavior = endpoint.stateOf(HomeAssistantEntityBehavior);
        const currentEntity = behavior.entity;

        if (currentEntity?.state) {
          const entityId = currentEntity.entity_id;
          // Compare only meaningful fields, ignore volatile HA metadata
          // (last_changed, last_updated, context) to avoid unnecessary MRP traffic.
          const stateJson = JSON.stringify({
            s: currentEntity.state.state,
            a: currentEntity.state.attributes,
          });
          const lastJson = this.lastSyncedStates.get(entityId);

          if (!changedOnly || stateJson !== lastJson) {
            await updateEntityState(endpoint);
            this.lastSyncedStates.set(entityId, stateJson);
            syncedCount++;
          } else {
            skippedCount++;
          }
        }
      } catch (e) {
        this.log.debug(`Force sync: Skipped endpoint due to error:`, e);
      }
    }

    if (syncedCount > 0) {
      this.log.info(
        `Force sync: Pushed ${syncedCount} device(s), skipped ${skippedCount} unchanged`,
      );
    }

    return syncedCount;
  }

  async delete(): Promise<void> {
    await this.server.delete();
  }
}
