import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type EntityMappingConfig,
  HomeAssistantMatcherType,
} from "@home-assistant-matter-hub/common";
import { Environment, type Logger, VariableService } from "@matter/general";
import { Endpoint, VendorId } from "@matter/main";
import { OnOffPlugInUnitDevice } from "@matter/main/devices";
import { ServerNode } from "@matter/main/node";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EntityEndpoint } from "../../matter/endpoints/entity-endpoint.js";
import { LegacyEndpoint } from "../../matter/endpoints/legacy/legacy-endpoint.js";
import { VacuumAreaSwitchEndpoint } from "../../matter/endpoints/legacy/vacuum/vacuum-area-switch.js";
import {
  type HomeAssistantAction,
  HomeAssistantActions,
} from "../home-assistant/home-assistant-actions.js";
import { HomeAssistantConfig } from "../home-assistant/home-assistant-config.js";
import type { EntityIdentityStorage } from "../storage/entity-identity-storage.js";
import type { EntityMappingStorage } from "../storage/entity-mapping-storage.js";
import { BridgeDataProvider } from "./bridge-data-provider.js";
import {
  BridgeEndpointManager,
  ISOLATION_REMOUNT_PERIOD_MS,
} from "./bridge-endpoint-manager.js";
import { BridgeRegistry } from "./bridge-registry.js";
import { EntityIsolationService } from "./entity-isolation-service.js";
import { EntityStateProvider } from "./entity-state-provider.js";

// #445: plugin devices mount as bare Endpoints in root.parts. The entity flows
// cast every part to EntityEndpoint, so one mounted plugin device broke every
// HA-to-Matter state update and the removal grace window deleted the plugin
// endpoints 65s after any refresh. Harness mirrors the 355 bringup: a real
// ServerNode, a real manager over a fake HA, plus one bare plugin part added
// exactly like onDeviceRegistered does.

const VACUUM = "vacuum.robot";

class FakeIdentityStorage {
  // biome-ignore lint/suspicious/noExplicitAny: minimal record store
  private m = new Map<string, Map<string, any>>();
  getIdentity(b: string, k: string) {
    return this.m.get(b)?.get(k);
  }
  getBridgeIdentities(b: string) {
    return this.m.get(b) ?? new Map();
  }
  // biome-ignore lint/suspicious/noExplicitAny: minimal record store
  setIdentity(b: string, k: string, r: any) {
    let bm = this.m.get(b);
    if (!bm) {
      bm = new Map();
      this.m.set(b, bm);
    }
    bm.set(k, r);
  }
  markIdentityMissing() {}
  clearIdentityMissing() {}
  async deleteIdentity(b: string, k: string) {
    this.m.get(b)?.delete(k);
  }
  async deleteBridgeIdentities(b: string) {
    this.m.delete(b);
  }
}

class FakeMappingStorage {
  private m = new Map<string, Map<string, EntityMappingConfig>>();
  put(b: string, cfg: EntityMappingConfig) {
    let bm = this.m.get(b);
    if (!bm) {
      bm = new Map();
      this.m.set(b, bm);
    }
    bm.set(cfg.entityId, cfg);
  }
  getMapping(b: string, e: string) {
    return this.m.get(b)?.get(e);
  }
  getMappingsForBridge(b: string) {
    return [...(this.m.get(b)?.values() ?? [])];
  }
  markMappingMissing() {}
  clearMappingMissing() {}
  async deleteMapping(b: string, e: string) {
    this.m.get(b)?.delete(e);
  }
  async deleteBridgeMappings(b: string) {
    this.m.delete(b);
  }
}

interface FakeHa {
  // biome-ignore lint/suspicious/noExplicitAny: minimal registry stub
  entities: Record<string, any>;
  // biome-ignore lint/suspicious/noExplicitAny: minimal registry stub
  states: Record<string, any>;
  // biome-ignore lint/suspicious/noExplicitAny: minimal registry stub
  devices: Record<string, any>;
  areas: Map<string, string>;
  labels: unknown[];
  snapshotGeneration: number;
  markRefreshIncomplete: ReturnType<typeof vi.fn>;
  grantRefreshRetries: ReturnType<typeof vi.fn>;
}

function makeHa(): FakeHa {
  const ha: FakeHa = {
    entities: {},
    states: {},
    devices: {},
    areas: new Map(),
    labels: [],
    snapshotGeneration: 1,
    markRefreshIncomplete: vi.fn(),
    grantRefreshRetries: vi.fn(),
  };
  ha.entities[VACUUM] = { entity_id: VACUUM };
  ha.states[VACUUM] = {
    entity_id: VACUUM,
    state: "docked",
    attributes: { friendly_name: "Robot", supported_features: 4 },
    context: { id: "ctx" },
    last_changed: "2026-01-01T00:00:00",
    last_updated: "2026-01-01T00:00:00",
  };
  return ha;
}

let lastLogger: {
  info: ReturnType<typeof vi.fn>;
  warn: ReturnType<typeof vi.fn>;
  error: ReturnType<typeof vi.fn>;
  debug: ReturnType<typeof vi.fn>;
};

function fakeLogger(): Logger {
  lastLogger = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  };
  return lastLogger as unknown as Logger;
}

let dir: string;
let seq = 0;
const servers: ServerNode[] = [];
const managers: BridgeEndpointManager[] = [];

function makeProvider(
  patterns: string[] = ["vacuum.*"],
  featureFlags: Record<string, boolean> = {},
): BridgeDataProvider {
  return new BridgeDataProvider({
    id: "bridge-445",
    name: "b",
    port: 0,
    filter: {
      include: patterns.map((value) => ({
        type: HomeAssistantMatcherType.Pattern,
        value,
      })),
      exclude: [],
      includeMode: "any",
    },
    featureFlags,
    basicInformation: {
      vendorId: 0xfff1,
      vendorName: "t",
      productName: "t",
      productLabel: "t",
      hardwareVersion: 1,
      softwareVersion: 1,
      // biome-ignore lint/suspicious/noExplicitAny: test fixture
    } as any,
    // biome-ignore lint/suspicious/noExplicitAny: test fixture
  } as any);
}

async function buildManager(
  ha: FakeHa,
  patterns?: string[],
  featureFlags?: Record<string, boolean>,
) {
  const provider = makeProvider(patterns, featureFlags);
  const env = new Environment("test", Environment.default);
  env.get(VariableService).set("storage.path", dir);
  env.set(BridgeDataProvider, provider);
  env.set(HomeAssistantActions, {
    call(_action: HomeAssistantAction) {},
    fireEvent() {},
    // biome-ignore lint/suspicious/noExplicitAny: test stub
  } as any);
  env.set(HomeAssistantConfig, {
    unitSystem: { temperature: "°C" },
    // biome-ignore lint/suspicious/noExplicitAny: test stub
  } as any);
  env.set(EntityStateProvider, {
    getState: () => undefined,
    getNumericState: () => null,
    getBatteryPercent: () => null,
    // biome-ignore lint/suspicious/noExplicitAny: test stub
  } as any);
  const server = await ServerNode.create({
    // biome-ignore lint/suspicious/noExplicitAny: env valid at runtime
    environment: env as any,
    id: `bem445-node-${seq++}`,
    network: { port: 0 },
    commissioning: { passcode: 20202021, discriminator: 3840 },
    basicInformation: { vendorId: VendorId(0xfff1), productId: 0x8000 },
  });
  servers.push(server);
  // biome-ignore lint/suspicious/noExplicitAny: minimal registry stub
  const registry = new BridgeRegistry(ha as any, provider);
  const client = { connection: {}, haRunning: true, runningSince: 0 };
  const manager = new BridgeEndpointManager(
    // biome-ignore lint/suspicious/noExplicitAny: client only used for observing
    client as any,
    registry,
    new FakeMappingStorage() as unknown as EntityMappingStorage,
    new FakeIdentityStorage() as unknown as EntityIdentityStorage,
    provider.id,
    fakeLogger(),
  );
  managers.push(manager);
  await server.add(manager.root);
  return { manager, registry, ha, client };
}

// The exact shape onDeviceRegistered mounts: a bare Endpoint, no entityId,
// no mappedEntityIds, no updateStates.
async function addPluginPart(
  manager: BridgeEndpointManager,
): Promise<Endpoint> {
  const part = new Endpoint(OnOffPlugInUnitDevice, { id: "plugin_x" });
  await manager.root.add(part);
  return part;
}

function vacuumEndpoint(manager: BridgeEndpointManager): EntityEndpoint {
  const ep = [...manager.root.parts].find(
    (p) =>
      !(p instanceof VacuumAreaSwitchEndpoint) &&
      (p as EntityEndpoint).entityId === VACUUM,
  );
  if (!ep) throw new Error("vacuum endpoint not mounted");
  return ep as EntityEndpoint;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hamh-bem445-"));
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const m of managers.splice(0)) {
    await m.dispose().catch(() => {});
  }
  for (const s of servers.splice(0)) {
    await s.close().catch(() => {});
  }
  rmSync(dir, { recursive: true, force: true });
});

describe("plugin endpoints in entity flows (#445)", () => {
  it("updateStates with a changed set skips plugin parts and updates the entity", async () => {
    const ha = makeHa();
    const { manager } = await buildManager(ha);
    await manager.refreshDevices();
    await addPluginPart(manager);

    const vacuum = vacuumEndpoint(manager);
    const spy = vi.spyOn(vacuum, "updateStates").mockResolvedValue();

    await expect(
      manager.updateStates(ha.states, new Set([VACUUM])),
    ).resolves.toBeUndefined();
    expect(spy).toHaveBeenCalledWith(ha.states);
  });

  it("updateStates with changed === null skips plugin parts too", async () => {
    const ha = makeHa();
    const { manager } = await buildManager(ha);
    await manager.refreshDevices();
    await addPluginPart(manager);

    const vacuum = vacuumEndpoint(manager);
    const spy = vi.spyOn(vacuum, "updateStates").mockResolvedValue();

    await expect(manager.updateStates(ha.states)).resolves.toBeUndefined();
    expect(spy).toHaveBeenCalledWith(ha.states);
  });

  it("reconcile never queues plugin parts for removal, they survive the grace window", async () => {
    const ha = makeHa();
    const { manager } = await buildManager(ha);
    const part = await addPluginPart(manager);
    await manager.refreshDevices();

    // biome-ignore lint/suspicious/noExplicitAny: reach the private grace map
    const pendingRemovals = (manager as any).pendingRemovals as Map<
      string,
      number
    >;
    expect(pendingRemovals.size).toBe(0);

    const base = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => base + 61_000);
    await manager.refreshDevices();

    expect([...manager.root.parts]).toContain(part);
    expect(pendingRemovals.size).toBe(0);
  });

  it("a plugin part that defines updateStates still stays out of reconcile", async () => {
    // Future plugin endpoint types may carry an updateStates method; entity
    // identity, not update capability, decides reconcile membership.
    const ha = makeHa();
    const { manager } = await buildManager(ha);
    const part = await addPluginPart(manager);
    Object.assign(part, { updateStates: async () => {} });
    await manager.refreshDevices();

    // biome-ignore lint/suspicious/noExplicitAny: reach the private grace map
    const pendingRemovals = (manager as any).pendingRemovals as Map<
      string,
      number
    >;
    expect(pendingRemovals.size).toBe(0);

    const base = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => base + 61_000);
    await manager.refreshDevices();

    expect([...manager.root.parts]).toContain(part);
    expect(pendingRemovals.size).toBe(0);
  });

  it("isolation by a plugin part id never deletes the plugin endpoint", async () => {
    const ha = makeHa();
    const { manager } = await buildManager(ha);
    const part = await addPluginPart(manager);
    await manager.refreshDevices();

    await manager.isolateEntity("plugin_x");

    expect([...manager.root.parts]).toContain(part);
  });

  it("a failing queued state update is warned, not left unhandled", async () => {
    const ha = makeHa();
    const { manager, registry } = await buildManager(ha);
    await manager.refreshDevices();

    const vacuum = vacuumEndpoint(manager);
    vi.spyOn(vacuum, "updateStates").mockResolvedValue();

    const first = manager.updateStates(ha.states);
    // The queued batch hits the throwing merge, the first already passed it.
    vi.spyOn(registry, "mergeExternalStates").mockImplementation(() => {
      throw new Error("boom 445");
    });
    manager.updateStates(ha.states);
    await first;

    await vi.waitFor(() => {
      expect(lastLogger.warn).toHaveBeenCalledWith(
        "Queued state update failed:",
        expect.any(Error),
      );
    });
  });
});

// #438: while HA is restarting its whole registry reads empty, so endpoints
// got deleted, their Matter numbers erased, and controllers re-added the lot,
// wiping groups. A removal only counts when HA still reports other entities.
describe("empty registry removal guard (#438)", () => {
  // A non-vacuum entity keeps the HA registry non-empty while the vacuum is
  // gone from the bridge filter, so a real removal can be told from HA down.
  function addOtherEntity(ha: FakeHa) {
    ha.entities["light.x"] = { entity_id: "light.x" };
    ha.states["light.x"] = { ...ha.states[VACUUM], entity_id: "light.x" };
  }

  it("keeps the endpoint and its number when HA reports no entities", async () => {
    const ha = makeHa();
    const { manager } = await buildManager(ha);
    await manager.refreshDevices();
    const before = vacuumEndpoint(manager).number;

    // HA down: the whole registry empties.
    ha.entities = {};
    ha.states = {};
    await manager.refreshDevices();
    const base = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => base + 301_000);
    ha.snapshotGeneration++;
    await manager.refreshDevices();

    expect(vacuumEndpoint(manager).number).toBe(before);
  });

  it("deletes an entity that is really gone while HA is up", async () => {
    const ha = makeHa();
    const { manager } = await buildManager(ha);
    await manager.refreshDevices();
    expect(() => vacuumEndpoint(manager)).not.toThrow();

    // The vacuum is removed but HA still has other entities.
    delete ha.entities[VACUUM];
    delete ha.states[VACUUM];
    addOtherEntity(ha);
    await manager.refreshDevices();
    const base = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => base + 301_000);
    ha.snapshotGeneration++;
    await manager.refreshDevices();

    const gone = [...manager.root.parts].every(
      (p) => (p as EntityEndpoint).entityId !== VACUUM,
    );
    expect(gone).toBe(true);
  });

  // #604: an integration that starts late, or never, leaves its entities
  // unavailable. Only an entity that is gone from HA may be removed.
  it("keeps an entity that stays unavailable long past the grace", async () => {
    const ha = makeHa();
    addOtherEntity(ha);
    const { manager } = await buildManager(ha);
    await manager.refreshDevices();
    const before = vacuumEndpoint(manager);
    const close = vi.spyOn(before, "close");
    const remove = vi.spyOn(before, "delete");

    ha.states[VACUUM] = { ...ha.states[VACUUM], state: "unavailable" };
    delete ha.entities["light.x"];
    delete ha.states["light.x"];
    const base = Date.now();
    let clock = base;
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    for (const minutes of [0, 6, 60, 600]) {
      clock = base + minutes * 60_000;
      ha.snapshotGeneration++;
      await manager.refreshDevices();
    }

    expect(vacuumEndpoint(manager)).toBe(before);
    expect(close).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    // the grace did run out, for the entity HA no longer has
    expect(
      [...manager.root.parts].map((p) => (p as EntityEndpoint).entityId),
    ).toEqual([VACUUM]);
  });

  it("restarts the grace after HA comes back instead of deleting at once", async () => {
    const ha = makeHa();
    const { manager } = await buildManager(ha);
    await manager.refreshDevices();
    const before = vacuumEndpoint(manager).number;

    // Vacuum gone, HA still up: the grace starts.
    const base = Date.now();
    let clock = base;
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    delete ha.entities[VACUUM];
    delete ha.states[VACUUM];
    addOtherEntity(ha);
    await manager.refreshDevices();

    // HA drops entirely mid-grace, then returns past the old grace.
    ha.entities = {};
    ha.states = {};
    clock = base + 150_000;
    ha.snapshotGeneration++;
    await manager.refreshDevices();
    addOtherEntity(ha);
    clock = base + 450_000;
    ha.snapshotGeneration++;
    await manager.refreshDevices();

    // The down window reset the grace, so it survives this refresh.
    expect(vacuumEndpoint(manager).number).toBe(before);
  });

  it("keeps everything while HA is not running", async () => {
    const ha = makeHa();
    const { manager, client } = await buildManager(ha);
    await manager.refreshDevices();
    const before = vacuumEndpoint(manager).number;

    // Reconnect mid-HA-boot: snapshot is partial, vacuum missing, but the
    // client knows HA has not reached RUNNING again.
    client.haRunning = false;
    delete ha.entities[VACUUM];
    delete ha.states[VACUUM];
    addOtherEntity(ha);
    await manager.refreshDevices();
    const base = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => base + 301_000);
    ha.snapshotGeneration++;
    await manager.refreshDevices();

    expect(vacuumEndpoint(manager).number).toBe(before);
  });

  it("needs a fresh reload before deleting, a stale snapshot never confirms", async () => {
    const ha = makeHa();
    const { manager } = await buildManager(ha);
    await manager.refreshDevices();
    const before = vacuumEndpoint(manager).number;

    delete ha.entities[VACUUM];
    delete ha.states[VACUUM];
    addOtherEntity(ha);
    await manager.refreshDevices();

    // Grace elapsed but no reload succeeded since the stamp: keep.
    const base = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => base + 301_000);
    await manager.refreshDevices();
    expect(vacuumEndpoint(manager).number).toBe(before);

    // A fresh reload still shows it gone: now it may go.
    ha.snapshotGeneration++;
    await manager.refreshDevices();
    const gone = [...manager.root.parts].every(
      (p) => (p as EntityEndpoint).entityId !== VACUUM,
    );
    expect(gone).toBe(true);
  });
});

describe("reconcile keeps working when a refresh goes wrong (#438)", () => {
  it("keeps the failed-entity list while HA is down", async () => {
    const ha = makeHa();
    const { manager, client } = await buildManager(ha);
    await manager.refreshDevices();
    // biome-ignore lint/suspicious/noExplicitAny: reach the private list
    (manager as any)._failedEntities = [{ entityId: "light.x", reason: "r" }];

    client.haRunning = false;
    await manager.refreshDevices();

    expect(manager.failedEntities).toHaveLength(1);
  });

  it("flags only a refresh deferred for HA as deferred", async () => {
    const ha = makeHa();
    const { manager, client } = await buildManager(ha);
    vi.spyOn(LegacyEndpoint, "create").mockRejectedValueOnce(
      new Error("create failed"),
    );
    await expect(manager.refreshDevices()).resolves.toBe(false);
    expect(manager.refreshDeferred).toBe(false);

    client.haRunning = false;
    await expect(manager.refreshDevices()).resolves.toBe(false);
    expect(manager.refreshDeferred).toBe(true);

    client.haRunning = true;
    await expect(manager.refreshDevices()).resolves.toBe(true);
    expect(manager.refreshDeferred).toBe(false);
  });

  it("warns about a deferred refresh once per HA outage", async () => {
    const ha = makeHa();
    const { manager, client } = await buildManager(ha);
    const deferWarns = () =>
      lastLogger.warn.mock.calls.filter((c) =>
        String(c[0]).includes("deferring reconcile"),
      );

    client.haRunning = false;
    await manager.refreshDevices();
    await manager.refreshDevices();
    expect(deferWarns()).toHaveLength(1);
    expect(lastLogger.debug).toHaveBeenCalledWith(
      expect.stringContaining("deferring reconcile"),
    );

    client.haRunning = true;
    await manager.refreshDevices();
    client.haRunning = false;
    await manager.refreshDevices();
    expect(deferWarns()).toHaveLength(2);
  });

  it("stopObserving kills the recheck timer, bridges never call dispose", async () => {
    const ha = makeHa();
    const { manager } = await buildManager(ha);
    await manager.refreshDevices();

    // The vacuum leaves, so a removal is held and the timer is armed.
    delete ha.entities[VACUUM];
    delete ha.states[VACUUM];
    ha.entities["light.x"] = { entity_id: "light.x" };
    ha.states["light.x"] = { entity_id: "light.x", state: "on" };
    await manager.refreshDevices();
    // biome-ignore lint/suspicious/noExplicitAny: reach the private timer
    expect((manager as any).removalRecheckTimer).not.toBeNull();

    // A stopped bridge must not keep a timer that deletes endpoints later.
    manager.stopObserving();
    // biome-ignore lint/suspicious/noExplicitAny: reach the private timer
    expect((manager as any).removalRecheckTimer).toBeNull();
  });

  it("a composed sub-entity is closed, not deleted, so the flag can go back", async () => {
    const ha = makeHa();
    const { manager, registry } = await buildManager(ha);
    await manager.refreshDevices();
    const before = vacuumEndpoint(manager).number;

    // The entity gets absorbed into a composed device (#218).
    vi.spyOn(registry, "isAutoComposedDevicesEnabled").mockReturnValue(true);
    vi.spyOn(registry, "isComposedSubEntityUsed").mockImplementation(
      (id: string) => id === VACUUM,
    );
    await manager.refreshDevices();
    expect(() => vacuumEndpoint(manager)).toThrow();

    // Flag off again: the same endpoint id must return under its old number.
    vi.restoreAllMocks();
    await manager.refreshDevices();
    expect(vacuumEndpoint(manager).number).toBe(before);
  });

  it("re-arms the removal recheck when the recheck refresh itself throws", async () => {
    vi.useFakeTimers();
    const ha = makeHa();
    const { manager, registry } = await buildManager(ha);
    await manager.refreshDevices();

    // The vacuum leaves while HA is up, so a removal is now pending.
    delete ha.entities[VACUUM];
    delete ha.states[VACUUM];
    ha.entities["light.x"] = { entity_id: "light.x" };
    ha.states["light.x"] = { entity_id: "light.x", state: "on" };
    await manager.refreshDevices();
    // biome-ignore lint/suspicious/noExplicitAny: reach the private timer
    expect((manager as any).removalRecheckTimer).not.toBeNull();

    // The timer fires into a refresh that dies: the pending removal must not
    // be left with no timer to finish it.
    vi.spyOn(registry, "refresh").mockImplementationOnce(() => {
      throw new Error("boom 438");
    });
    await vi.advanceTimersByTimeAsync(306_000);

    // biome-ignore lint/suspicious/noExplicitAny: reach the private timer
    expect((manager as any).removalRecheckTimer).not.toBeNull();
    vi.useRealTimers();
  });
});

// #438 follow-up: transient matter.js errors used to delete() the endpoint,
// erasing the number, so the auto-recreate re-minted the device. close()
// keeps the number and the recreate keeps its identity.
describe("identity survives isolation and plugin stops (#438)", () => {
  it("an isolated entity comes back under the same number", async () => {
    const ha = makeHa();
    const { manager } = await buildManager(ha);
    await manager.refreshDevices();
    const before = vacuumEndpoint(manager).number;

    await manager.isolateEntity(VACUUM);
    expect(
      [...manager.root.parts].some(
        (p) => (p as EntityEndpoint).entityId === VACUUM,
      ),
    ).toBe(false);

    await manager.refreshDevices();
    expect(vacuumEndpoint(manager).number).toBe(before);
  });

  it("arms one remount per isolated entity, a second isolation stays closed", async () => {
    const ha = makeHa();
    const { manager } = await buildManager(ha);
    await manager.refreshDevices();

    await manager.isolateEntity(VACUUM);
    expect(ha.grantRefreshRetries).toHaveBeenCalledTimes(1);
    await manager.refreshDevices();
    expect(vacuumEndpoint(manager)).toBeDefined();

    await manager.isolateEntity(VACUUM);
    expect(ha.grantRefreshRetries).toHaveBeenCalledTimes(1);
  });

  it("arms the remount again for an isolation after a healthy hour", async () => {
    const ha = makeHa();
    const { manager } = await buildManager(ha);
    await manager.refreshDevices();
    const isolateAt = async (time: number) => {
      const now = vi.spyOn(Date, "now").mockReturnValue(time);
      await manager.isolateEntity(VACUUM).finally(() => now.mockRestore());
    };

    await isolateAt(1_000_000);
    await manager.refreshDevices();
    await isolateAt(1_000_000 + ISOLATION_REMOUNT_PERIOD_MS);

    expect(ha.grantRefreshRetries).toHaveBeenCalledTimes(2);
  });

  it("a recreated entity no longer lists as failed", async () => {
    const ha = makeHa();
    const { manager } = await buildManager(ha);
    await manager.refreshDevices();
    // The record isolateFromError leaves; it needs a 32-hex bridge id to parse.
    // biome-ignore lint/suspicious/noExplicitAny: seed the private record map
    (EntityIsolationService as any).isolatedEntities.set(
      `bridge-445:${vacuumEndpoint(manager).id}`,
      { entityId: vacuumEndpoint(manager).id, reason: "test", failedAt: "" },
    );
    await manager.isolateEntity(VACUUM);
    expect(manager.failedEntities).toHaveLength(1);

    await manager.refreshDevices();
    expect(vacuumEndpoint(manager)).toBeDefined();
    expect(manager.failedEntities).toHaveLength(0);
  });

  it("plugin endpoints keep their number across stopPlugins", async () => {
    const ha = makeHa();
    const { manager } = await buildManager(ha);
    await manager.refreshDevices();
    const part = await addPluginPart(manager);
    const before = part.number;

    // biome-ignore lint/suspicious/noExplicitAny: reach the private plugin state
    (manager as any).pluginManager = { shutdownAll: async () => {} };
    // biome-ignore lint/suspicious/noExplicitAny: reach the private plugin state
    (manager as any).pluginEndpoints.set("x", part);
    await manager.stopPlugins();
    expect([...manager.root.parts]).not.toContain(part);

    const again = await addPluginPart(manager);
    expect(again.number).toBe(before);
  });
});

// Poll instead of a fixed sleep, CI runners stretch the retry timing. The
// condition may throw mid-rebuild (endpoint removed, not yet re-added).
async function until(cond: () => boolean, ms = 5000) {
  const start = Date.now();
  for (;;) {
    try {
      if (cond()) return;
    } catch {}
    if (Date.now() - start >= ms) return;
    await new Promise((r) => setTimeout(r, 25));
  }
}

// An unavailable or unknown battery maps at once (#543), so the catch-up
// below starts from a value the resolver cannot read.
const UNREADABLE = "Unknown";

// #450: a battery sensor that was unavailable when the endpoint was built
// never got picked up later. The resolved battery is part of the mapping
// fingerprint now, so the endpoint rebuilds once the sensor appears.
describe("battery sensor appearing after endpoint creation (#450)", () => {
  const BATTERY = "sensor.robot_battery";

  function haWithBattery(batteryState: string): FakeHa {
    const ha = makeHa();
    ha.entities[VACUUM].device_id = "dev450";
    ha.entities[BATTERY] = { entity_id: BATTERY, device_id: "dev450" };
    ha.devices.dev450 = { id: "dev450", name: "Robot" };
    ha.states[BATTERY] = {
      entity_id: BATTERY,
      state: batteryState,
      attributes: { device_class: "battery" },
      context: { id: "ctx" },
      last_changed: "2026-01-01T00:00:00",
      last_updated: "2026-01-01T00:00:00",
    };
    return ha;
  }

  it("rebuilds the endpoint with the battery once the sensor resolves", async () => {
    const ha = haWithBattery(UNREADABLE);
    const { manager, registry } = await buildManager(ha);
    await manager.refreshDevices();
    const first = vacuumEndpoint(manager);
    expect(first.mappedEntityIds).not.toContain(BATTERY);

    ha.states[BATTERY].state = "85";
    registry.refresh();
    await manager.refreshDevices();
    const second = vacuumEndpoint(manager);
    expect(second).not.toBe(first);
    expect(second.mappedEntityIds).toContain(BATTERY);

    // stable afterwards, no rebuild churn
    registry.refresh();
    await manager.refreshDevices();
    expect(vacuumEndpoint(manager)).toBe(second);
  });

  it("an exposed battery sensor endpoint does not displace the vacuum candidate", async () => {
    // sensor.* inside the filter: the battery sensor mounts as its own
    // endpoint on the same device and must not steal the retry slot
    const ha = haWithBattery(UNREADABLE);
    const { manager } = await buildManager(ha, ["vacuum.*", "sensor.*"]);
    await manager.refreshDevices();
    // biome-ignore lint/suspicious/noExplicitAny: the retry only runs while observing
    (manager as any).observingRequested = true;
    // the deferred refresh must not dial the fake connection
    vi.spyOn(manager, "startObserving").mockResolvedValue(undefined);
    const first = vacuumEndpoint(manager);
    expect(first.mappedEntityIds).not.toContain(BATTERY);

    ha.states[BATTERY].state = "85";
    await manager.updateStates(ha.states, new Set([BATTERY]));
    await until(() => vacuumEndpoint(manager) !== first);
    expect(vacuumEndpoint(manager)).not.toBe(first);
    expect(vacuumEndpoint(manager).mappedEntityIds).toContain(BATTERY);
    // drain the deferred refresh before teardown
    // biome-ignore lint/suspicious/noExplicitAny: reach the retry flag
    await until(() => !(manager as any).mappingSync.retryPending);
  });

  it("a device move drops the kept battery mapping", async () => {
    const ha = haWithBattery("85");
    const { manager, registry } = await buildManager(ha);
    await manager.refreshDevices();
    const first = vacuumEndpoint(manager);
    expect(first.mappedEntityIds).toContain(BATTERY);

    // sensor moves to another HA device while still existing: the mapping
    // must not survive on the old device
    ha.entities[BATTERY].device_id = "other-device";
    ha.states[BATTERY].state = "unavailable";
    registry.refresh();
    await manager.refreshDevices();
    const rebuilt = vacuumEndpoint(manager);
    expect(rebuilt).not.toBe(first);
    expect(rebuilt.mappedEntityIds).not.toContain(BATTERY);
  });

  it("no retry schedule after stopObserving, queued batches included", async () => {
    const ha = haWithBattery(UNREADABLE);
    const { manager } = await buildManager(ha);
    await manager.refreshDevices();

    manager.stopObserving();
    ha.states[BATTERY].state = "85";
    const refresh = vi.spyOn(manager, "refreshDevices");
    // the queued-batch path delivers states after the stop landed
    // biome-ignore lint/suspicious/noExplicitAny: drive the private hook
    const m = manager as any;
    m.mappingSync.maybeRetry(
      ha.states,
      new Set([BATTERY]),
      () => m.observingRequested,
      () => manager.refreshDevices(),
    );
    await new Promise((r) => setTimeout(r, 50));
    expect(refresh).not.toHaveBeenCalled();
  });

  it("an unavailable snapshot does not strip a mapped battery", async () => {
    const ha = haWithBattery("85");
    const { manager, registry } = await buildManager(ha);
    await manager.refreshDevices();
    const first = vacuumEndpoint(manager);
    expect(first.mappedEntityIds).toContain(BATTERY);

    // HA restart snapshot: sensor briefly unavailable must not rebuild the
    // endpoint battery-less
    ha.states[BATTERY].state = "unavailable";
    registry.refresh();
    await manager.refreshDevices();
    expect(vacuumEndpoint(manager)).toBe(first);

    // the sensor entity leaving HA entirely does rebuild without it
    delete ha.entities[BATTERY];
    delete ha.states[BATTERY];
    registry.refresh();
    await manager.refreshDevices();
    const rebuilt = vacuumEndpoint(manager);
    expect(rebuilt).not.toBe(first);
    expect(rebuilt.mappedEntityIds).not.toContain(BATTERY);
  });

  it("subscribes the device sensors while the battery is unresolved", async () => {
    const ha = haWithBattery(UNREADABLE);
    const { manager } = await buildManager(ha);
    await manager.refreshDevices();
    // biome-ignore lint/suspicious/noExplicitAny: pin the subscription list
    expect((manager as any).collectSubscriptionEntityIds()).toContain(BATTERY);
  });

  it("a state update alone triggers the rebuild, registry ticks skip state-only changes", async () => {
    const ha = haWithBattery(UNREADABLE);
    const { manager } = await buildManager(ha);
    await manager.refreshDevices();
    // biome-ignore lint/suspicious/noExplicitAny: the retry only runs while observing
    (manager as any).observingRequested = true;
    // the deferred refresh must not dial the fake connection
    vi.spyOn(manager, "startObserving").mockResolvedValue(undefined);
    const first = vacuumEndpoint(manager);
    expect(first.mappedEntityIds).not.toContain(BATTERY);

    ha.states[BATTERY].state = "85";
    await manager.updateStates(ha.states, new Set([BATTERY]));
    await until(() => vacuumEndpoint(manager) !== first);

    const second = vacuumEndpoint(manager);
    expect(second).not.toBe(first);
    expect(second.mappedEntityIds).toContain(BATTERY);

    // an unrelated later state batch does not rebuild again
    await manager.updateStates(ha.states, new Set([BATTERY]));
    await new Promise((r) => setTimeout(r, 150));
    expect(vacuumEndpoint(manager)).toBe(second);
    // drain the deferred refresh before teardown
    // biome-ignore lint/suspicious/noExplicitAny: reach the retry flag
    await until(() => !(manager as any).mappingSync.retryPending);
  });
});

// #498: a battery sensor unavailable during a refresh is not auto-assigned, so
// it mounts beside the temperature sensor. Once it reports, that extra endpoint
// goes, and a sensor built without its battery picks it up like the vacuum
// does (#450).
describe("battery sensor of a composed temperature sensor (#498)", () => {
  const TEMP = "sensor.koket_temperature";
  const HUMIDITY = "sensor.koket_humidity";
  const BATTERY = "sensor.koket_battery";

  function sensorHa(batteryState: string): FakeHa {
    const ha = makeHa();
    ha.devices.koket = { id: "koket", name: "Koket" };
    const add = (id: string, state: string, attrs: object) => {
      ha.entities[id] = { entity_id: id, device_id: "koket" };
      ha.states[id] = {
        entity_id: id,
        state,
        attributes: { friendly_name: id, ...attrs },
        context: { id: "ctx" },
        last_changed: "2026-01-01T00:00:00",
        last_updated: "2026-01-01T00:00:00",
      };
    };
    add(TEMP, "21", { device_class: "temperature", unit_of_measurement: "°C" });
    add(HUMIDITY, "50", { device_class: "humidity", unit_of_measurement: "%" });
    add(BATTERY, batteryState, { device_class: "battery" });
    return ha;
  }

  async function build(ha: FakeHa) {
    return buildManager(ha, ["sensor.*"], { autoComposedDevices: true });
  }

  function mounted(manager: BridgeEndpointManager): string[] {
    return [...manager.root.parts]
      .map((p) => (p as EntityEndpoint).entityId)
      .sort();
  }

  function temp(manager: BridgeEndpointManager): EntityEndpoint {
    const ep = [...manager.root.parts].find(
      (p) => (p as EntityEndpoint).entityId === TEMP,
    );
    if (!ep) throw new Error("temperature endpoint not mounted");
    return ep as EntityEndpoint;
  }

  it("drops the standalone battery a flaky refresh built once it is back", async () => {
    const ha = sensorHa("90");
    const { manager } = await build(ha);
    await manager.refreshDevices();
    expect(mounted(manager)).toEqual([TEMP]);

    ha.states[BATTERY].state = UNREADABLE;
    await manager.refreshDevices();
    expect(mounted(manager)).toEqual([BATTERY, TEMP]);

    ha.states[BATTERY].state = "80";
    await manager.refreshDevices();
    expect(mounted(manager)).toEqual([TEMP]);
    expect(temp(manager).mappedEntityIds).toContain(BATTERY);
  });

  it("rebuilds a sensor built without its battery and closes the standalone", async () => {
    const ha = sensorHa(UNREADABLE);
    const { manager } = await build(ha);
    await manager.refreshDevices();
    expect(mounted(manager)).toEqual([BATTERY, TEMP]);
    const first = temp(manager);
    expect(first.mappedEntityIds).not.toContain(BATTERY);

    ha.states[BATTERY].state = "85";
    await manager.refreshDevices();
    expect(mounted(manager)).toEqual([TEMP]);
    const second = temp(manager);
    expect(second).not.toBe(first);
    expect(second.mappedEntityIds).toContain(BATTERY);

    // stable afterwards, no rebuild churn
    await manager.refreshDevices();
    expect(temp(manager)).toBe(second);
  });

  it("a state update alone triggers that rebuild", async () => {
    const ha = sensorHa(UNREADABLE);
    const { manager } = await build(ha);
    await manager.refreshDevices();
    // biome-ignore lint/suspicious/noExplicitAny: the retry only runs while observing
    (manager as any).observingRequested = true;
    vi.spyOn(manager, "startObserving").mockResolvedValue(undefined);
    const first = temp(manager);

    ha.states[BATTERY].state = "85";
    await manager.updateStates(ha.states, new Set([BATTERY]));
    await until(() => temp(manager) !== first);
    expect(temp(manager).mappedEntityIds).toContain(BATTERY);
    expect(mounted(manager)).toEqual([TEMP]);
    // biome-ignore lint/suspicious/noExplicitAny: reach the retry flag
    await until(() => !(manager as any).mappingSync.retryPending);
  });

  it("a sibling sensor endpoint does not displace the vacuum candidate", async () => {
    const ha = makeHa();
    ha.entities[VACUUM].device_id = "dev498";
    ha.devices.dev498 = { id: "dev498", name: "Robot" };
    for (const [id, state, attrs] of [
      ["sensor.robot_battery", UNREADABLE, { device_class: "battery" }],
      [
        "sensor.robot_temp",
        "30",
        { device_class: "temperature", unit_of_measurement: "°C" },
      ],
    ] as const) {
      ha.entities[id] = { entity_id: id, device_id: "dev498" };
      ha.states[id] = {
        entity_id: id,
        state,
        attributes: { friendly_name: id, ...attrs },
        context: { id: "ctx" },
        last_changed: "2026-01-01T00:00:00",
        last_updated: "2026-01-01T00:00:00",
      };
    }
    const { manager } = await buildManager(ha, ["vacuum.*", "sensor.*"], {
      autoBatteryMapping: true,
    });
    await manager.refreshDevices();
    // biome-ignore lint/suspicious/noExplicitAny: read the retry slot
    const candidates = (manager as any).mappingSync.candidates as Map<
      string,
      string
    >;
    expect(candidates.get("dev498")).toBe(VACUUM);
  });
});

describe("overlapping refreshes", () => {
  it("a second refresh waits for the first, the endpoint is built once", async () => {
    const ha = makeHa();
    const { manager } = await buildManager(ha);
    // HA restart: the recovery start and a registry tick refresh at once
    await Promise.all([manager.refreshDevices(), manager.refreshDevices()]);
    expect(manager.failedEntities).toEqual([]);
    const vacuums = [...manager.root.parts].filter(
      (p) => (p as EntityEndpoint).entityId === VACUUM,
    );
    expect(vacuums).toHaveLength(1);
  });
});
