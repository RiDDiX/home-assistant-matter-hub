import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type EntityMappingConfig,
  HomeAssistantMatcherType,
} from "@home-assistant-matter-hub/common";
import { Environment, type Logger, VariableService } from "@matter/general";
import {
  ControllerBehavior,
  Endpoint,
  EndpointNumber,
  ServerNodeStore,
  VendorId,
} from "@matter/main";
import {
  BasicInformationServer,
  BridgedDeviceBasicInformationServer,
  DescriptorServer,
} from "@matter/main/behaviors";
import {
  BasicInformation,
  BridgedDeviceBasicInformation,
  Descriptor,
  PressureMeasurement,
  RelativeHumidityMeasurement,
  TemperatureMeasurement,
} from "@matter/main/clusters";
import {
  HumiditySensorDevice,
  PressureSensorDevice,
  TemperatureSensorDevice,
} from "@matter/main/devices";
import {
  AggregatorEndpoint,
  BridgedNodeEndpoint,
} from "@matter/main/endpoints";
import { ServerNode } from "@matter/main/node";
import { Read, Subscribe } from "@matter/main/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VacuumAreaSwitchEndpoint } from "../../matter/endpoints/legacy/vacuum/vacuum-area-switch.js";
import { PluginManager } from "../../plugins/plugin-manager.js";
import type { MatterHubPlugin, PluginContext } from "../../plugins/types.js";
import {
  type HomeAssistantAction,
  HomeAssistantActions,
} from "../home-assistant/home-assistant-actions.js";
import { HomeAssistantConfig } from "../home-assistant/home-assistant-config.js";
import { EntityIdentityStorage } from "../storage/entity-identity-storage.js";
import type { EntityMappingStorage } from "../storage/entity-mapping-storage.js";
import { BridgeDataProvider } from "./bridge-data-provider.js";
import { BridgeEndpointManager } from "./bridge-endpoint-manager.js";
import { BridgeRegistry } from "./bridge-registry.js";
import { EntityStateProvider } from "./entity-state-provider.js";
import { TopologyTracker } from "./topology-tracker.js";

// The root ConfigurationVersion has to move once whenever the set of bridged
// endpoints changes, HA entities included, and never for a restart that
// brings back the same set (Matter 1.6, #505).

const BRIDGE_ID = "bridge-cv";

class FakeIdentityStorage {
  // biome-ignore lint/suspicious/noExplicitAny: minimal record store
  private m = new Map<string, Map<string, any>>();
  getIdentity(b: string, k: string) {
    return this.m.get(b)?.get(k);
  }
  getBridgeIdentities(b: string) {
    return this.m.get(b) ?? new Map();
  }
  heldByOtherIdentity = EntityIdentityStorage.prototype.heldByOtherIdentity;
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
  set(b: string, mapping: EntityMappingConfig) {
    let bm = this.m.get(b);
    if (!bm) {
      bm = new Map();
      this.m.set(b, bm);
    }
    bm.set(mapping.entityId, mapping);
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
  markRefreshIncomplete: () => void;
  grantRefreshRetries: () => void;
  refreshRetriesSpent: boolean;
}

function addEntity(ha: FakeHa, id: string) {
  ha.entities[id] = { entity_id: id };
  ha.states[id] = {
    entity_id: id,
    state: "docked",
    attributes: { friendly_name: id, supported_features: 4 },
    context: { id: "ctx" },
    last_changed: "2026-01-01T00:00:00",
    last_updated: "2026-01-01T00:00:00",
  };
}

function makeHa(ids: string[]): FakeHa {
  const ha: FakeHa = {
    entities: {},
    states: {},
    devices: {},
    areas: new Map(),
    labels: [],
    snapshotGeneration: 1,
    markRefreshIncomplete: () => {},
    grantRefreshRetries: () => {},
    refreshRetriesSpent: false,
  };
  for (const id of ids) addEntity(ha, id);
  return ha;
}

function makeProvider(
  patterns: string[],
  featureFlags: Record<string, boolean>,
): BridgeDataProvider {
  return new BridgeDataProvider({
    id: BRIDGE_ID,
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

let dir: string;
let server: ServerNode | undefined;
let manager: BridgeEndpointManager | undefined;
let mappings: FakeMappingStorage;

// One bridge process: same storage dir and node id across restarts.
async function startBridge(
  ha: FakeHa,
  patterns = ["vacuum.*"],
  plugins?: PluginManager,
  featureFlags: Record<string, boolean> = {},
) {
  const provider = makeProvider(patterns, featureFlags);
  const env = new Environment("test", Environment.default);
  env.get(VariableService).set("storage.path", dir);
  env.set(BridgeDataProvider, provider);
  env.set(HomeAssistantConfig, {
    unitSystem: { temperature: "°C" },
    // biome-ignore lint/suspicious/noExplicitAny: test stub
  } as any);
  env.set(HomeAssistantActions, {
    call(_action: HomeAssistantAction) {},
    fireEvent() {},
    // biome-ignore lint/suspicious/noExplicitAny: test stub
  } as any);
  env.set(EntityStateProvider, {
    getState: () => undefined,
    getNumericState: () => null,
    getBatteryPercent: () => null,
    // biome-ignore lint/suspicious/noExplicitAny: test stub
  } as any);
  const node = await ServerNode.create({
    // biome-ignore lint/suspicious/noExplicitAny: env valid at runtime
    environment: env as any,
    id: "bem-cv-node",
    network: { port: 0 },
    commissioning: { passcode: 20202021, discriminator: 3840 },
    // A bridge without accessories needs an explicit device type to pair.
    productDescription: {
      name: "b",
      deviceType: AggregatorEndpoint.deviceType,
    },
    basicInformation: { vendorId: VendorId(0xfff1), productId: 0x8000 },
  });
  server = node;
  // biome-ignore lint/suspicious/noExplicitAny: minimal registry stub
  const registry = new BridgeRegistry(ha as any, provider);
  const client = { connection: {}, haRunning: true, runningSince: 0 };
  const bem = new BridgeEndpointManager(
    // biome-ignore lint/suspicious/noExplicitAny: client only used for observing
    client as any,
    registry,
    mappings as unknown as EntityMappingStorage,
    new FakeIdentityStorage() as unknown as EntityIdentityStorage,
    provider.id,
    {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    } as unknown as Logger,
    plugins,
  );
  manager = bem;
  await node.add(bem.root);
  // same handler as bridge.ts
  bem.setTopologyChangeHandler(async (change) => {
    await node.act("topology change", (agent) =>
      agent.get(BasicInformationServer).increaseConfigurationVersion(change),
    );
  });
  // bridge.ts start order: reconcile, then the plugin start
  await bem.refreshDevices();
  await bem.startPlugins();
  return { bem, provider };
}

async function stopBridge() {
  await manager?.stopPlugins();
  manager?.stopObserving();
  await manager?.dispose().catch(() => {});
  await server?.close().catch(() => {});
  manager = undefined;
  server = undefined;
}

const version = () =>
  server!.stateOf(BasicInformationServer).configurationVersion;

const trackerOf = (bem: BridgeEndpointManager) =>
  (
    bem as unknown as {
      topology: {
        timer?: ReturnType<typeof setTimeout>;
        enqueue(run: () => Promise<unknown>): Promise<void>;
        compare(): Promise<void>;
        signature(): string;
      };
    }
  ).topology;

// Runs the armed settle compare now instead of after TOPOLOGY_SETTLE_MS.
async function settle(bem: BridgeEndpointManager) {
  const t = trackerOf(bem);
  if (t.timer === undefined) return;
  clearTimeout(t.timer);
  t.timer = undefined;
  await t.enqueue(() => t.compare());
}

// Runs one compare now, armed timer or not.
async function compare(bem: BridgeEndpointManager) {
  const t = trackerOf(bem);
  await t.enqueue(() => t.compare());
}

const settleArmed = (bem: BridgeEndpointManager) =>
  trackerOf(bem).timer !== undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hamh-bem-cv-"));
  mappings = new FakeMappingStorage();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await stopBridge();
  rmSync(dir, { recursive: true, force: true });
});

describe("root ConfigurationVersion follows the bridged endpoint set", () => {
  it("stores the first set without bumping", async () => {
    const { bem } = await startBridge(makeHa(["vacuum.a"]));
    await settle(bem);
    expect(version()).toBe(1);
  });

  it("bumps once for an HA endpoint added at runtime", async () => {
    const ha = makeHa(["vacuum.a"]);
    const { bem } = await startBridge(ha);
    await settle(bem);
    addEntity(ha, "vacuum.b");
    await bem.refreshDevices();
    await settle(bem);
    expect(bem.root.parts.size).toBe(2);
    expect(version()).toBe(2);
  });

  it("bumps once for an HA endpoint removed", async () => {
    const { bem, provider } = await startBridge(
      makeHa(["vacuum.a", "vacuum.b"]),
    );
    await settle(bem);
    provider.update({
      id: BRIDGE_ID,
      filter: {
        include: [
          { type: HomeAssistantMatcherType.Pattern, value: "vacuum.a" },
        ],
        exclude: [],
        includeMode: "any",
      },
      // biome-ignore lint/suspicious/noExplicitAny: partial update is enough
    } as any);
    await bem.refreshDevices();
    await settle(bem);
    expect(bem.root.parts.size).toBe(1);
    expect(version()).toBe(2);
  });

  it("bumps once for two adds in one reconcile", async () => {
    const ha = makeHa(["vacuum.a"]);
    const { bem } = await startBridge(ha);
    await settle(bem);
    addEntity(ha, "vacuum.b");
    addEntity(ha, "vacuum.c");
    await bem.refreshDevices();
    await settle(bem);
    expect(bem.root.parts.size).toBe(3);
    expect(version()).toBe(2);
  });

  it("bumps once for two separate changes inside one settle window", async () => {
    const ha = makeHa(["vacuum.a"]);
    const { bem } = await startBridge(ha);
    await settle(bem);
    addEntity(ha, "vacuum.b");
    await bem.refreshDevices();
    addEntity(ha, "vacuum.c");
    await bem.refreshDevices();
    expect(version()).toBe(1);
    await settle(bem);
    expect(bem.root.parts.size).toBe(3);
    expect(version()).toBe(2);
  });

  it("bumps once for a set change the reconcile itself did not make", async () => {
    const ha = makeHa(["vacuum.a", "vacuum.b"]);
    const { bem } = await startBridge(ha);
    await settle(bem);
    // isolation closes the endpoint between reconciles, and without a state
    // the next reconcile cannot bring it back
    await bem.isolateEntity("vacuum.b");
    delete ha.states["vacuum.b"];
    await bem.refreshDevices();
    expect(bem.root.parts.size).toBe(1);
    await settle(bem);
    expect(version()).toBe(2);
  });

  it("stays put when a reconcile changes nothing", async () => {
    const { bem } = await startBridge(makeHa(["vacuum.a"]));
    await settle(bem);
    await bem.refreshDevices();
    await bem.refreshDevices();
    await settle(bem);
    expect(version()).toBe(1);
  });

  it("stays put across a restart with the same set", async () => {
    const ha = makeHa(["vacuum.a"]);
    const { bem } = await startBridge(ha);
    await settle(bem);
    addEntity(ha, "vacuum.b");
    await bem.refreshDevices();
    await settle(bem);
    expect(version()).toBe(2);
    await stopBridge();

    const restarted = await startBridge(ha);
    await settle(restarted.bem);
    expect(version()).toBe(2);
  });

  it("stays put when a start passes through a partial set", async () => {
    const ha = makeHa(["vacuum.a", "vacuum.b"]);
    const { bem } = await startBridge(ha);
    await settle(bem);
    await stopBridge();

    // vacuum.b has no state yet after a reboot, it mounts a tick later
    const late = ha.states["vacuum.b"];
    delete ha.states["vacuum.b"];
    const restarted = await startBridge(ha);
    expect(restarted.bem.root.parts.size).toBe(1);
    ha.states["vacuum.b"] = late;
    await restarted.bem.refreshDevices();
    expect(restarted.bem.root.parts.size).toBe(2);
    await settle(restarted.bem);
    expect(version()).toBe(1);
  });

  it("bumps once across a restart with a changed set", async () => {
    const ha = makeHa(["vacuum.a"]);
    const { bem } = await startBridge(ha);
    await settle(bem);
    expect(version()).toBe(1);
    await stopBridge();

    addEntity(ha, "vacuum.b");
    addEntity(ha, "vacuum.c");
    const restarted = await startBridge(ha);
    await settle(restarted.bem);
    expect(restarted.bem.root.parts.size).toBe(3);
    expect(version()).toBe(2);
    await restarted.bem.refreshDevices();
    await settle(restarted.bem);
    expect(version()).toBe(2);
  });

  it("bumps once for an endpoint rebuilt under its id with another device type", async () => {
    const ha = makeHa(["switch.a"]);
    const { bem } = await startBridge(ha, ["switch.*"]);
    await settle(bem);
    const before = [...bem.root.parts].map((p) => p.id);
    mappings.set(BRIDGE_ID, {
      entityId: "switch.a",
      matterDeviceType: "on_off_light",
    } as EntityMappingConfig);
    await bem.refreshDevices();
    expect([...bem.root.parts].map((p) => p.id)).toEqual(before);
    expect(version()).toBe(1);
    await settle(bem);
    expect(version()).toBe(2);
    await bem.refreshDevices();
    await settle(bem);
    expect(version()).toBe(2);
  });

  it("replaces a signature stored in the old format without bumping", async () => {
    const ha = makeHa(["vacuum.a"]);
    const { bem } = await startBridge(ha);
    await settle(bem);
    await stopBridge();

    // the old format hashed the part ids only, no prefix
    const restarted = await startBridge(ha);
    const storage = restarted.bem.root.env
      .get(ServerNodeStore)
      .storage.createContext("hamh");
    await storage.set("topology", "0123456789abcdef");
    addEntity(ha, "vacuum.b");
    await restarted.bem.refreshDevices();
    await settle(restarted.bem);
    expect(version()).toBe(1);
    expect(await storage.get<string>("topology", "")).toMatch(/^v3:/);
    await stopBridge();

    const again = await startBridge(ha);
    await settle(again.bem);
    expect(version()).toBe(1);
  });

  it("survives a part whose Descriptor state cannot be read", async () => {
    // only the signature read throws, matter.js itself reads the state too
    const proto = TopologyTracker.prototype;
    const signature = proto.signature;
    let inSignature = false;
    vi.spyOn(proto, "signature").mockImplementation(function (
      this: TopologyTracker,
    ) {
      inSignature = true;
      try {
        return signature.call(this);
      } finally {
        inSignature = false;
      }
    });
    const stateOf = Endpoint.prototype.stateOf;
    vi.spyOn(Endpoint.prototype, "stateOf").mockImplementation(function (
      this: Endpoint,
      ...args: Parameters<Endpoint["stateOf"]>
    ) {
      if (
        inSignature &&
        args[0] === DescriptorServer &&
        this.id === "vacuum_b"
      ) {
        throw new Error("not initialized");
      }
      return stateOf.apply(this, args);
    });
    const ha = makeHa(["vacuum.a", "vacuum.b"]);
    const { bem } = await startBridge(ha);
    await settle(bem);
    await expect(bem.refreshDevices()).resolves.toBe(true);
    expect(bem.root.parts.size).toBe(2);
    expect(version()).toBe(1);
    await stopBridge();

    const restarted = await startBridge(ha);
    await settle(restarted.bem);
    expect(version()).toBe(1);
  });

  // Fails the Descriptor read of vacuum_b inside the signature while
  // failures() says so, matter.js itself reads the state too.
  function unreadableInSignature(failures: () => boolean) {
    const proto = TopologyTracker.prototype;
    const signature = proto.signature;
    let inSignature = false;
    vi.spyOn(proto, "signature").mockImplementation(function (
      this: TopologyTracker,
      ...args: [boolean?]
    ) {
      inSignature = true;
      try {
        return signature.apply(this, args);
      } finally {
        inSignature = false;
      }
    });
    const stateOf = Endpoint.prototype.stateOf;
    vi.spyOn(Endpoint.prototype, "stateOf").mockImplementation(function (
      this: Endpoint,
      ...args: Parameters<Endpoint["stateOf"]>
    ) {
      if (
        inSignature &&
        args[0] === DescriptorServer &&
        this.id === "vacuum_b" &&
        failures()
      ) {
        throw new Error("not initialized");
      }
      return stateOf.apply(this, args);
    });
  }

  it("retries a compare that met an unreadable part instead of bumping (#543)", async () => {
    const { bem } = await startBridge(makeHa(["vacuum.a", "vacuum.b"]));
    await settle(bem);
    let fail = 1;
    unreadableInSignature(() => fail-- > 0);

    await compare(bem);
    expect(version()).toBe(1);
    expect(settleArmed(bem)).toBe(true);
    await settle(bem);
    expect(version()).toBe(1);
    expect(settleArmed(bem)).toBe(false);
  });

  it("announces once when a part stays unreadable through every retry (#543)", async () => {
    const { bem } = await startBridge(makeHa(["vacuum.a", "vacuum.b"]));
    await settle(bem);
    unreadableInSignature(() => true);

    await compare(bem);
    let compares = 1;
    while (settleArmed(bem) && compares < 10) {
      await settle(bem);
      compares++;
    }
    expect(compares).toBe(4);
    expect(version()).toBe(2);
    await compare(bem);
    expect(version()).toBe(2);
  });

  it("bumps once when the signature write fails and is retried", async () => {
    const ha = makeHa(["vacuum.a"]);
    const { bem } = await startBridge(ha);
    await settle(bem);
    const storage = bem.root.env.get(ServerNodeStore).storage;
    const createContext = storage.createContext.bind(storage);
    let failWrite = true;
    let failedWrites = 0;
    vi.spyOn(storage, "createContext").mockImplementation((name) => {
      const context = createContext(name);
      if (name === "hamh" && failWrite) {
        failWrite = false;
        vi.spyOn(context, "set").mockImplementationOnce(async () => {
          failedWrites++;
          throw new Error("disk full");
        });
      }
      return context;
    });

    addEntity(ha, "vacuum.b");
    await bem.refreshDevices();
    await settle(bem);
    expect(failedWrites).toBe(1);
    expect(version()).toBe(2);
    await compare(bem);
    expect(version()).toBe(2);
    const signature = trackerOf(bem).signature();
    expect(await createContext("hamh").get<string>("topology", "")).toBe(
      signature,
    );
  });

  it("retries the announcement after the handler failed", async () => {
    const ha = makeHa(["vacuum.a"]);
    const { bem } = await startBridge(ha);
    await settle(bem);
    const node = server!;
    let failBump = true;
    bem.setTopologyChangeHandler(async (change) => {
      if (failBump) {
        failBump = false;
        throw new Error("lock held");
      }
      await node.act("topology change", (agent) =>
        agent.get(BasicInformationServer).increaseConfigurationVersion(change),
      );
    });

    addEntity(ha, "vacuum.b");
    await bem.refreshDevices();
    await settle(bem);
    expect(version()).toBe(1);
    expect(settleArmed(bem)).toBe(true);
    await settle(bem);
    expect(version()).toBe(2);
    expect(settleArmed(bem)).toBe(false);
  });

  it("bumps for a stored signature that moved away after the last bump", async () => {
    const ha = makeHa(["vacuum.a"]);
    const { bem } = await startBridge(ha);
    await settle(bem);
    addEntity(ha, "vacuum.b");
    await bem.refreshDevices();
    await settle(bem);
    expect(version()).toBe(2);

    // a wipe and a first run with another set leave a foreign v3 signature
    const storage = bem.root.env
      .get(ServerNodeStore)
      .storage.createContext("hamh");
    await storage.set("topology", "v3:0123456789abcdef");
    await compare(bem);
    expect(version()).toBe(3);
  });

  it("gives a new change its own retries after a failed one spent them", async () => {
    const ha = makeHa(["vacuum.a"]);
    const { bem } = await startBridge(ha);
    await settle(bem);
    bem.setTopologyChangeHandler(async () => {
      throw new Error("lock held");
    });

    addEntity(ha, "vacuum.b");
    await bem.refreshDevices();
    let compares = 0;
    while (settleArmed(bem) && compares < 10) {
      await settle(bem);
      compares++;
    }
    expect(settleArmed(bem), "settle timer still armed after 10 rounds").toBe(
      false,
    );
    expect(compares).toBe(4);

    addEntity(ha, "vacuum.c");
    await bem.refreshDevices();
    expect(settleArmed(bem)).toBe(true);
    await settle(bem);
    expect(settleArmed(bem)).toBe(true);
  });

  it("retries a failed announcement after a short delay and gives up with one warning", async () => {
    const ha = makeHa(["vacuum.a"]);
    const { bem } = await startBridge(ha);
    await settle(bem);
    bem.setTopologyChangeHandler(async () => {
      throw new Error("lock held");
    });
    const timeouts = vi.spyOn(globalThis, "setTimeout");
    const armedDelay = () => {
      const timer = trackerOf(bem).timer;
      const i = timeouts.mock.results.findIndex((r) => r.value === timer);
      return timeouts.mock.calls[i]?.[1];
    };
    const log = (bem as unknown as { log: Logger }).log;
    const givenUp = () =>
      vi
        .mocked(log.warn)
        .mock.calls.filter((c) => String(c[0]).startsWith("Giving up")).length;

    addEntity(ha, "vacuum.b");
    await bem.refreshDevices();
    expect(armedDelay()).toBe(90_000);
    for (let i = 0; i < 3; i++) {
      await settle(bem);
      expect(armedDelay()).toBe(10_000);
      expect(givenUp()).toBe(0);
    }
    await settle(bem);
    expect(settleArmed(bem)).toBe(false);
    expect(givenUp()).toBe(1);
  });

  it("keeps a change that was still settling when the bridge stopped", async () => {
    const ha = makeHa(["vacuum.a"]);
    const { bem } = await startBridge(ha);
    await settle(bem);
    addEntity(ha, "vacuum.b");
    await bem.refreshDevices();
    await stopBridge();

    const restarted = await startBridge(ha);
    await settle(restarted.bem);
    expect(version()).toBe(2);
  });

  it("replaces a v2 signature of an unchanged set without bumping", async () => {
    const ha = makeHa(["vacuum.a"]);
    const { bem } = await startBridge(ha);
    await settle(bem);
    await stopBridge();

    const restarted = await startBridge(ha);
    const storage = restarted.bem.root.env
      .get(ServerNodeStore)
      .storage.createContext("hamh");
    await storage.set("topology", "v2:0123456789abcdef");
    await compare(restarted.bem);
    expect(version()).toBe(1);
    expect(await storage.get<string>("topology", "")).toMatch(/^v3:/);
  });

  it("bumps for an entity that returns under its id with a new number inside the settle window (#543)", async () => {
    const ha = makeHa(["vacuum.a", "vacuum.b"]);
    const { bem } = await startBridge(ha);
    await settle(bem);
    const part = () =>
      [...bem.root.parts].find(
        (p) => (p as { entityId?: string }).entityId === "vacuum.b",
      );
    const before = part()!;
    const pending = (
      bem as unknown as { pendingRemovals: Map<string, { since: number }> }
    ).pendingRemovals;

    delete ha.entities["vacuum.b"];
    delete ha.states["vacuum.b"];
    await bem.refreshDevices();
    // past the grace and a fresh HA reload
    pending.get("vacuum.b")!.since = 0;
    ha.snapshotGeneration++;
    await bem.refreshDevices();
    expect(part()).toBeUndefined();

    addEntity(ha, "vacuum.b");
    await bem.refreshDevices();
    expect(part()!.id).toBe(before.id);
    expect(part()!.number).not.toBe(before.number);
    expect(version()).toBe(1);
    await settle(bem);
    expect(version()).toBe(2);
  });

  it("keeps the pending removal when the grace delete fails", async () => {
    const ha = makeHa(["vacuum.a", "vacuum.b"]);
    const { bem } = await startBridge(ha);
    await settle(bem);
    const part = () =>
      [...bem.root.parts].find(
        (p) => (p as { entityId?: string }).entityId === "vacuum.b",
      );
    const pending = (
      bem as unknown as { pendingRemovals: Map<string, { since: number }> }
    ).pendingRemovals;

    delete ha.entities["vacuum.b"];
    delete ha.states["vacuum.b"];
    await bem.refreshDevices();
    pending.get("vacuum.b")!.since = 0;
    ha.snapshotGeneration++;
    vi.spyOn(part()!, "delete").mockRejectedValueOnce(new Error("busy"));
    await bem.refreshDevices();
    expect(part()).toBeDefined();
    expect(pending.has("vacuum.b")).toBe(true);

    // what the removal recheck runs
    await bem.refreshDevices();
    expect(part()).toBeUndefined();
    expect(pending.has("vacuum.b")).toBe(false);
  });

  // keyed like a real HA registry entry, so the identity record applies
  function addKeyed(ha: FakeHa, id: string) {
    addEntity(ha, id);
    Object.assign(ha.entities[id], { unique_id: id, platform: "test" });
  }

  // vacuum.b leaves HA and its grace has passed for the next refresh
  async function removeAfterGrace(ha: FakeHa, bem: BridgeEndpointManager) {
    const pending = (
      bem as unknown as { pendingRemovals: Map<string, { since: number }> }
    ).pendingRemovals;
    delete ha.entities["vacuum.b"];
    delete ha.states["vacuum.b"];
    await bem.refreshDevices();
    pending.get("vacuum.b")!.since = 0;
    ha.snapshotGeneration++;
    return pending;
  }

  it("keeps the number of an entity that returns after the grace with Stable Device Identity (#543)", async () => {
    const ha = makeHa([]);
    addKeyed(ha, "vacuum.a");
    addKeyed(ha, "vacuum.b");
    const { bem } = await startBridge(ha, undefined, undefined, {
      stableIdentity: true,
    });
    await settle(bem);
    const part = () =>
      [...bem.root.parts].find(
        (p) => (p as { entityId?: string }).entityId === "vacuum.b",
      );
    const before = part()!;
    const number = before.number;

    const pending = await removeAfterGrace(ha, bem);
    await bem.refreshDevices();
    expect(part()).toBeUndefined();
    expect(pending.has("vacuum.b")).toBe(false);
    await settle(bem);
    expect(version()).toBe(2);

    addKeyed(ha, "vacuum.b");
    await bem.refreshDevices();
    expect(part()!.id).toBe(before.id);
    expect(part()!.number).toBe(number);
    await settle(bem);
    expect(version()).toBe(3);
    await bem.refreshDevices();
    await settle(bem);
    expect(version()).toBe(3);
  });

  it("keeps the pending removal when the grace close fails with Stable Device Identity", async () => {
    const ha = makeHa([]);
    addKeyed(ha, "vacuum.a");
    addKeyed(ha, "vacuum.b");
    const { bem } = await startBridge(ha, undefined, undefined, {
      stableIdentity: true,
    });
    await settle(bem);
    const part = () =>
      [...bem.root.parts].find(
        (p) => (p as { entityId?: string }).entityId === "vacuum.b",
      );
    const pending = await removeAfterGrace(ha, bem);
    vi.spyOn(part()!, "close").mockRejectedValueOnce(new Error("busy"));
    await bem.refreshDevices();
    expect(part()).toBeDefined();
    expect(pending.has("vacuum.b")).toBe(true);

    await bem.refreshDevices();
    expect(part()).toBeUndefined();
    expect(pending.has("vacuum.b")).toBe(false);
  });

  // id to number of vacuum.b and its room switches
  const roomSetOf = (bem: BridgeEndpointManager) =>
    Object.fromEntries(
      [...bem.root.parts]
        .filter(
          (p) =>
            p.id === "vacuum_b" ||
            (p instanceof VacuumAreaSwitchEndpoint &&
              p.vacuumEndpointId === "vacuum_b"),
        )
        .map((p) => [p.id, p.number]),
    );

  async function startWithRooms() {
    const ha = makeHa([]);
    addKeyed(ha, "vacuum.a");
    addKeyed(ha, "vacuum.b");
    const rooms = { "16": "Kitchen", "17": "Bedroom" };
    ha.states["vacuum.b"].attributes.rooms = rooms;
    mappings.set(BRIDGE_ID, {
      entityId: "vacuum.b",
      vacuumRoomSwitches: true,
    } as EntityMappingConfig);
    const { bem } = await startBridge(ha, undefined, undefined, {
      stableIdentity: true,
    });
    await settle(bem);
    const before = roomSetOf(bem);
    expect(Object.keys(before)).toHaveLength(3);
    await removeAfterGrace(ha, bem);
    await bem.refreshDevices();
    expect(roomSetOf(bem)).toEqual({});
    // a later refresh while it is away must not touch the closed switches
    await bem.refreshDevices();
    await settle(bem);
    expect(version()).toBe(2);
    return { ha, bem, before, rooms };
  }

  it("brings a vacuum and its room switches back on their numbers after the grace with Stable Device Identity (#543)", async () => {
    const { ha, bem, before, rooms } = await startWithRooms();
    addKeyed(ha, "vacuum.b");
    ha.states["vacuum.b"].attributes.rooms = rooms;
    await bem.refreshDevices();
    expect(roomSetOf(bem)).toEqual(before);
    await settle(bem);
    expect(version()).toBe(3);
    await bem.refreshDevices();
    await settle(bem);
    expect(version()).toBe(3);
  });

  it("does not bring back the switch of a room that left while the vacuum was away", async () => {
    const { ha, bem, before } = await startWithRooms();
    addKeyed(ha, "vacuum.b");
    ha.states["vacuum.b"].attributes.rooms = { "16": "Kitchen" };
    await bem.refreshDevices();
    const { vacuum_b_roomsw_17: _gone, ...kept } = before;
    expect(roomSetOf(bem)).toEqual(kept);
  });

  it("keeps the room switch numbers of a vacuum renamed out of the filter when a new one takes its entity_id", async () => {
    const ha = makeHa([]);
    const keyed = (id: string, key: string) => {
      addEntity(ha, id);
      Object.assign(ha.entities[id], { unique_id: key, platform: "test" });
    };
    const rooms = { "16": "Kitchen", "17": "Bedroom" };
    keyed("vacuum.x_a", "UA");
    ha.states["vacuum.x_a"].attributes.rooms = rooms;
    // mapped up front, so A's return finds its room switches without a re-key
    for (const entityId of ["vacuum.x_a", "vacuum.x_c"]) {
      mappings.set(BRIDGE_ID, {
        entityId,
        vacuumRoomSwitches: true,
      } as EntityMappingConfig);
    }
    const { bem } = await startBridge(ha, ["vacuum.x*"], undefined, {
      stableIdentity: true,
    });
    const setOf = (vacuumId: string) =>
      Object.fromEntries(
        [...bem.root.parts]
          .filter(
            (p) =>
              p.id === vacuumId ||
              (p instanceof VacuumAreaSwitchEndpoint &&
                p.vacuumEndpointId === vacuumId),
          )
          .map((p) => [p.id, p.number]),
      );
    const a = setOf("vacuum_x_a");
    expect(Object.keys(a)).toHaveLength(3);

    // A is renamed out of the filter, a new vacuum B without rooms takes its entity_id
    delete ha.entities["vacuum.x_a"];
    delete ha.states["vacuum.x_a"];
    keyed("vacuum.a", "UA");
    keyed("vacuum.x_a", "UB");
    await bem.refreshDevices();
    const b = setOf("vacuum_x_a_2");
    expect(Object.keys(b)).toEqual(["vacuum_x_a_2"]);
    expect(setOf("vacuum_x_a")).toEqual({});

    // A comes back into the filter
    delete ha.entities["vacuum.a"];
    delete ha.states["vacuum.a"];
    keyed("vacuum.x_c", "UA");
    ha.states["vacuum.x_c"].attributes.rooms = rooms;
    await bem.refreshDevices();
    expect(setOf("vacuum_x_a")).toEqual(a);
    expect(setOf("vacuum_x_a_2")).toEqual(b);
  });

  // Fails the add of vacuum_b, each time with its own reason when distinct.
  function failAdd(times: number, distinct = false) {
    const add = Endpoint.prototype.add;
    let failed = 0;
    vi.spyOn(Endpoint.prototype, "add").mockImplementation(function (
      this: Endpoint,
      ...args: Parameters<Endpoint["add"]>
    ) {
      if (
        (args[0] as unknown as Endpoint).id === "vacuum_b" &&
        failed < times
      ) {
        failed++;
        return Promise.reject(
          new Error(distinct ? `add failed ${failed}` : "add failed"),
        );
      }
      return add.apply(this, args);
    } as Endpoint["add"]);
  }

  it("waits for a partial start to retry before comparing the set", async () => {
    const ha = makeHa(["vacuum.a", "vacuum.b"]);
    const { bem } = await startBridge(ha);
    await settle(bem);
    await stopBridge();

    failAdd(1);
    const restarted = await startBridge(ha);
    expect(restarted.bem.root.parts.size).toBe(1);
    expect(settleArmed(restarted.bem)).toBe(false);
    await settle(restarted.bem);
    expect(version()).toBe(1);

    await expect(restarted.bem.refreshDevices()).resolves.toBe(true);
    expect(restarted.bem.root.parts.size).toBe(2);
    await settle(restarted.bem);
    expect(version()).toBe(1);
  });

  it("compares a set that stays partial once the retries are spent", async () => {
    const ha = makeHa(["vacuum.a", "vacuum.b"]);
    const { bem } = await startBridge(ha);
    await settle(bem);
    await stopBridge();

    failAdd(Number.POSITIVE_INFINITY, true);
    const restarted = await startBridge(ha);
    for (let i = 0; i < 2; i++) {
      await expect(restarted.bem.refreshDevices()).resolves.toBe(false);
      expect(settleArmed(restarted.bem)).toBe(false);
    }
    // the registry's third retry, none follows it
    ha.refreshRetriesSpent = true;
    await expect(restarted.bem.refreshDevices()).resolves.toBe(false);
    expect(settleArmed(restarted.bem)).toBe(true);
    await settle(restarted.bem);
    expect(restarted.bem.root.parts.size).toBe(1);
    expect(version()).toBe(2);
  });

  it("waits again for the retries HA's return grants after deferred runs", async () => {
    const ha = makeHa(["vacuum.a", "vacuum.b"]);
    const { bem } = await startBridge(ha);
    await settle(bem);
    await stopBridge();

    const entities = ha.entities;
    ha.entities = {};
    const restarted = await startBridge(ha);
    for (let i = 0; i < 3; i++) await restarted.bem.refreshDevices();
    expect(restarted.bem.refreshDeferred).toBe(true);
    ha.refreshRetriesSpent = true;

    // the registry coming back is a change, it grants new retries
    ha.entities = entities;
    ha.refreshRetriesSpent = false;
    failAdd(1);
    await expect(restarted.bem.refreshDevices()).resolves.toBe(false);
    expect(restarted.bem.root.parts.size).toBe(1);
    expect(settleArmed(restarted.bem)).toBe(false);
    await settle(restarted.bem);
    expect(version()).toBe(1);

    await expect(restarted.bem.refreshDevices()).resolves.toBe(true);
    await settle(restarted.bem);
    expect(version()).toBe(1);
  });

  const clientOf = (bem: BridgeEndpointManager) =>
    (bem as unknown as { client: { haRunning: boolean } }).client;

  it("compares a partial set once runs deferred while HA was down spent the retries", async () => {
    const ha = makeHa(["vacuum.a"]);
    const { bem } = await startBridge(ha);
    await settle(bem);

    // a change while HA is down, its run and two retries are deferred
    addEntity(ha, "vacuum.b");
    addEntity(ha, "vacuum.c");
    clientOf(bem).haRunning = false;
    for (let i = 0; i < 3; i++) await bem.refreshDevices();
    expect(bem.refreshDeferred).toBe(true);

    // the third retry finds HA back, none follows it
    ha.refreshRetriesSpent = true;
    clientOf(bem).haRunning = true;
    failAdd(Number.POSITIVE_INFINITY);
    await expect(bem.refreshDevices()).resolves.toBe(false);
    expect(bem.root.parts.size).toBe(2);
    expect(settleArmed(bem)).toBe(true);
    await settle(bem);
    expect(version()).toBe(2);
    await bem.refreshDevices();
    await settle(bem);
    expect(version()).toBe(2);
  });

  it("compares a partial set when a deferred run spends the last retry", async () => {
    const ha = makeHa(["vacuum.a"]);
    const { bem } = await startBridge(ha);
    await settle(bem);

    addEntity(ha, "vacuum.b");
    addEntity(ha, "vacuum.c");
    failAdd(Number.POSITIVE_INFINITY);
    await expect(bem.refreshDevices()).resolves.toBe(false);
    expect(settleArmed(bem)).toBe(false);
    clientOf(bem).haRunning = false;
    for (let i = 0; i < 2; i++) await bem.refreshDevices();
    expect(settleArmed(bem)).toBe(false);

    ha.refreshRetriesSpent = true;
    await bem.refreshDevices();
    expect(settleArmed(bem)).toBe(true);
    await settle(bem);
    expect(bem.root.parts.size).toBe(2);
    expect(version()).toBe(2);
  });

  it("waits for the retry of a run that threw after a removal", async () => {
    const ha = makeHa(["vacuum.a", "vacuum.b"]);
    const { bem, provider } = await startBridge(ha);
    await settle(bem);

    addEntity(ha, "vacuum.c");
    provider.update({
      id: BRIDGE_ID,
      filter: {
        include: [
          { type: HomeAssistantMatcherType.Pattern, value: "vacuum.a" },
          { type: HomeAssistantMatcherType.Pattern, value: "vacuum.c" },
        ],
        exclude: [],
        includeMode: "any",
      },
      // biome-ignore lint/suspicious/noExplicitAny: partial update is enough
    } as any);
    // throws after vacuum_b is gone and before vacuum_c is added
    vi.spyOn(
      bem as unknown as { scheduleRemovalRecheck(): void },
      "scheduleRemovalRecheck",
    ).mockImplementationOnce(() => {
      throw new Error("boom");
    });
    await expect(bem.refreshDevices()).rejects.toThrow("boom");
    expect(bem.root.parts.size).toBe(1);
    expect(settleArmed(bem)).toBe(false);

    await expect(bem.refreshDevices()).resolves.toBe(true);
    expect(bem.root.parts.size).toBe(2);
    await settle(bem);
    expect(version()).toBe(2);
  });

  it("retries a failed move off another identity's id before comparing the set", async () => {
    const ha = makeHa([]);
    const keyed = (id: string, key: string) => {
      addEntity(ha, id);
      Object.assign(ha.entities[id], { unique_id: key, platform: "test" });
    };
    keyed("vacuum.x_a", "UA");
    const { bem } = await startBridge(ha, ["vacuum.x*"], undefined, {
      stableIdentity: true,
    });
    await settle(bem);
    const ids = () =>
      [...bem.root.parts]
        .filter((p) => (p as { entityId?: string }).entityId === "vacuum.x_a")
        .map((p) => p.id);

    // A is renamed out of the filter, a new vacuum takes its entity_id, C joins
    delete ha.entities["vacuum.x_a"];
    delete ha.states["vacuum.x_a"];
    keyed("vacuum.a", "UA");
    keyed("vacuum.x_a", "UB");
    keyed("vacuum.x_c", "UC");
    const old = [...bem.root.parts].find((p) => p.id === "vacuum_x_a")!;
    vi.spyOn(old, "close").mockRejectedValueOnce(new Error("busy"));
    const marked = vi.spyOn(ha, "markRefreshIncomplete");
    await expect(bem.refreshDevices()).resolves.toBe(false);
    expect(marked).toHaveBeenCalled();
    expect(ids()).toEqual(["vacuum_x_a"]);
    expect(settleArmed(bem)).toBe(false);

    await expect(bem.refreshDevices()).resolves.toBe(true);
    expect(ids()).toEqual(["vacuum_x_a_2"]);
    await settle(bem);
    expect(version()).toBe(2);
  });

  it("announces an isolated endpoint that stays unmounted", async () => {
    const ha = makeHa(["vacuum.a", "vacuum.b"]);
    const { bem } = await startBridge(ha);
    await settle(bem);
    expect(settleArmed(bem)).toBe(false);
    await bem.isolateEntity("vacuum.b");
    expect(bem.root.parts.size).toBe(1);
    expect(settleArmed(bem)).toBe(true);
    await settle(bem);
    expect(version()).toBe(2);
  });

  it("skips a compare during a refresh and announces the set once after it", async () => {
    const ha = makeHa(["vacuum.a"]);
    const { bem } = await startBridge(ha);
    await settle(bem);
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let mounted!: () => void;
    const added = new Promise<void>((r) => {
      mounted = r;
    });
    const add = bem.root.add.bind(bem.root);
    vi.spyOn(bem.root, "add").mockImplementationOnce(async (endpoint) => {
      const part = await add(endpoint);
      mounted();
      await gate;
      return part;
    });

    addEntity(ha, "vacuum.b");
    const refresh = bem.refreshDevices();
    await added;
    // the new endpoint is mounted, the refresh is not done yet
    await compare(bem);
    expect(version()).toBe(1);
    release();
    await refresh;
    await settle(bem);
    expect(version()).toBe(2);
    await compare(bem);
    expect(version()).toBe(2);
  });
});

// What a controller on loopback receives when the endpoint set moves (#545).
describe("controller view of a changed endpoint set", () => {
  interface Report {
    ep: number;
    cluster: number;
    attr: number;
    value: unknown;
  }

  let ctl: ServerNode | undefined;

  afterEach(async () => {
    vi.useRealTimers();
    // the controller must ack the last report, or the bridge close waits
    // out the retransmissions of a dead peer
    await stopBridge();
    await ctl?.close().catch(() => {});
    ctl = undefined;
  });

  const PARTS = Descriptor.Complete.attributes.partsList.id;
  const DESCRIPTOR = Descriptor.Complete.id;

  const collect =
    (into: Report[]) =>
    // biome-ignore lint/suspicious/noExplicitAny: matter.js client API is loosely typed
    async (data: any) => {
      for await (const chunk of data) {
        for (const r of chunk) {
          if (r.kind !== "attr-value") continue;
          into.push({
            ep: Number(r.path.endpointId),
            cluster: Number(r.path.clusterId),
            attr: Number(r.path.attributeId),
            value: r.value,
          });
        }
      }
    };

  const partsOf = (seen: Report[], ep: number) =>
    seen
      .filter(
        (r) => r.ep === ep && r.cluster === DESCRIPTOR && r.attr === PARTS,
      )
      .map((r) => (r.value as unknown[]).map(Number));

  const numberOf = (bem: BridgeEndpointManager, id: string) =>
    [...bem.root.parts].find((p) => p.id === id)!.number;

  async function commission() {
    await server!.start();
    // biome-ignore lint/suspicious/noExplicitAny: matter.js client API is loosely typed
    const port = (server!.state as any).network.operationalPort as number;
    expect(port).toBeGreaterThan(0);
    const cenv = new Environment("ctl", Environment.default);
    cenv.get(VariableService).set("storage.path", join(dir, "ctl"));
    ctl = await ServerNode.create(
      ServerNode.RootEndpoint.with(ControllerBehavior),
      {
        // biome-ignore lint/suspicious/noExplicitAny: env valid at runtime
        environment: cenv as any,
        id: "ctl",
        network: { port: 0 },
        basicInformation: { vendorId: VendorId(0xfff1), productId: 0x8001 },
      },
    );
    await ctl.start();
    const client = await ctl.peers.forDescriptor({
      addresses: [{ type: "udp", ip: "127.0.0.1", port }],
      deviceIdentifier: "bem-cv",
      D: 3840,
      CM: 1,
      // biome-ignore lint/suspicious/noExplicitAny: matter.js client API is loosely typed
    } as any);
    await client.commission({
      passcode: 20202021,
      discriminator: 3840,
      autoSubscribe: false,
      autoStateInitialize: false,
    });
    return client;
  }

  // Resolves once the priming report is in, then starts from an empty list.
  async function subscribe(
    client: Awaited<ReturnType<typeof commission>>,
    req: Subscribe,
  ) {
    const seen: Report[] = [];
    req.updated = collect(seen);
    await client.interaction.subscribe(req);
    await vi.waitFor(() => expect(partsOf(seen, 0)).not.toHaveLength(0));
    seen.length = 0;
    return seen;
  }

  const partsOnly = (bem: BridgeEndpointManager) =>
    Subscribe(
      { keepSubscriptions: true },
      Read.Attribute({
        endpoint: EndpointNumber(0),
        cluster: Descriptor.Complete,
        attributes: ["partsList"],
      }),
      Read.Attribute({
        endpoint: bem.root.number,
        cluster: Descriptor.Complete,
        attributes: ["partsList"],
      }),
    );

  const wildcard = () =>
    Subscribe({ keepSubscriptions: true, attributes: [{}] });

  const poll = { timeout: 5_000 };

  it(
    "reports partsList to a partsList-only subscriber after a runtime add",
    { timeout: 30_000 },
    async () => {
      const ha = makeHa(["vacuum.a"]);
      const { bem } = await startBridge(ha);
      const client = await commission();
      const seen = await subscribe(client, partsOnly(bem));

      addEntity(ha, "vacuum.b");
      await bem.refreshDevices();
      const added = numberOf(bem, "vacuum_b");
      await expect
        .poll(() => partsOf(seen, 0).some((p) => p.includes(added)), poll)
        .toBe(true);
      await expect
        .poll(
          () => partsOf(seen, bem.root.number).some((p) => p.includes(added)),
          poll,
        )
        .toBe(true);
    },
  );

  it(
    "reports the new endpoint to a wildcard subscriber and reads it back",
    { timeout: 30_000 },
    async () => {
      const ha = makeHa(["vacuum.a"]);
      const { bem } = await startBridge(ha);
      const client = await commission();
      const seen = await subscribe(client, wildcard());

      addEntity(ha, "vacuum.b");
      await bem.refreshDevices();
      const added = numberOf(bem, "vacuum_b");
      await expect
        .poll(() => partsOf(seen, 0).some((p) => p.includes(added)), poll)
        .toBe(true);
      await expect
        .poll(
          () => partsOf(seen, bem.root.number).some((p) => p.includes(added)),
          poll,
        )
        .toBe(true);
      await expect
        .poll(() => seen.some((r) => r.ep === added), poll)
        .toBe(true);

      const req = Read(
        Read.Attribute({
          endpoint: added,
          cluster: Descriptor.Complete,
          attributes: ["deviceTypeList"],
        }),
        Read.Attribute({
          endpoint: added,
          cluster: BridgedDeviceBasicInformation.Complete,
          attributes: ["reachable", "uniqueId", "nodeLabel"],
        }),
      );
      (req as { includeKnownVersions?: boolean }).includeKnownVersions = true;
      const read: Report[] = [];
      await collect(read)(client.interaction.read(req));
      const value = (cluster: number, attr: number) =>
        read.find((r) => r.cluster === cluster && r.attr === attr)?.value;
      const bdbi = BridgedDeviceBasicInformation.Complete;
      const types = value(
        DESCRIPTOR,
        Descriptor.Complete.attributes.deviceTypeList.id,
      ) as { deviceType: number }[];
      // RoboticVacuumCleaner
      expect(types.map((t) => Number(t.deviceType))).toContain(0x74);
      const served = [...bem.root.parts]
        .find((p) => p.id === "vacuum_b")!
        .stateOf(BridgedDeviceBasicInformationServer);
      expect(served.uniqueId).toMatch(/./);
      expect(value(bdbi.id, bdbi.attributes.reachable.id)).toBe(true);
      expect(value(bdbi.id, bdbi.attributes.uniqueId.id)).toBe(served.uniqueId);
      expect(value(bdbi.id, bdbi.attributes.nodeLabel.id)).toBe("vacuum.b");
    },
  );

  function addSensorMeasurements(ha: FakeHa) {
    ha.devices.climate = { id: "climate", name: "Climate", labels: [] };
    for (const [deviceClass, state, unit] of [
      ["temperature", "21", "°C"],
      ["humidity", "40", "%"],
      ["pressure", "1013", "hPa"],
    ]) {
      const id = `sensor.${deviceClass}`;
      ha.entities[id] = { entity_id: id, device_id: "climate", labels: [] };
      ha.states[id] = {
        entity_id: id,
        state,
        attributes: { device_class: deviceClass, unit_of_measurement: unit },
        context: { id: "ctx" },
        last_changed: "2026-01-01T00:00:00",
        last_updated: "2026-01-01T00:00:00",
      };
    }
  }

  it.each([
    {
      scenario: "separate endpoints before commissioning",
      addBeforeCommissioning: true,
      composed: false,
      include: "sensor.*",
    },
    {
      scenario: "out-of-filter siblings after commissioning",
      addBeforeCommissioning: false,
      composed: false,
      include: "sensor.temperature",
    },
    {
      scenario: "explicit composition",
      addBeforeCommissioning: true,
      composed: true,
      include: "sensor.temperature",
    },
  ])(
    "reads one measurement type per endpoint for $scenario",
    { timeout: 30_000 },
    async ({ addBeforeCommissioning, composed, include }) => {
      const ha = makeHa([]);
      if (addBeforeCommissioning) addSensorMeasurements(ha);
      const { bem } = await startBridge(ha, [include], undefined, {
        autoComposedDevices: composed,
      });
      const client = await commission();
      if (!addBeforeCommissioning) {
        const seen = await subscribe(client, partsOnly(bem));
        addSensorMeasurements(ha);
        await bem.refreshDevices();
        const siblings = [...bem.root.parts].map((p) => p.number);
        expect(siblings).toHaveLength(3);
        for (const ep of [0, bem.root.number]) {
          await expect
            .poll(
              () =>
                partsOf(seen, ep).some((p) =>
                  siblings.every((n) => p.includes(n)),
                ),
              poll,
            )
            .toBe(true);
        }
      }

      const parent = bem.root.parts.get("sensor_temperature")!;
      expect(parent).toBeDefined();
      const endpoints = composed ? parent.parts : bem.root.parts;
      expect(bem.root.parts.size).toBe(composed ? 1 : 3);
      const temp = composed
        ? endpoints.get("sensor_temperature_temp")!
        : parent;
      const hum = endpoints.get(
        composed ? "sensor_temperature_humidity" : "sensor_humidity",
      )!;
      const press = endpoints.get(
        composed ? "sensor_temperature_pressure" : "sensor_pressure",
      )!;
      expect(new Set([temp.number, hum.number, press.number]).size).toBe(3);

      const read: Report[] = [];
      await collect(read)(
        client.interaction.read(
          Read(
            Read.Attribute({
              cluster: Descriptor.Complete,
              attributes: ["deviceTypeList", "partsList", "serverList"],
            }),
            Read.Attribute({
              endpoint: temp.number,
              cluster: TemperatureMeasurement.Complete,
              attributes: ["measuredValue"],
            }),
            Read.Attribute({
              endpoint: hum.number,
              cluster: RelativeHumidityMeasurement.Complete,
              attributes: ["measuredValue"],
            }),
            Read.Attribute({
              endpoint: press.number,
              cluster: PressureMeasurement.Complete,
              attributes: ["measuredValue"],
            }),
          ),
        ),
      );
      const attribute = (ep: number, cluster: number, attr: number) =>
        read.find(
          (r) => r.ep === ep && r.cluster === cluster && r.attr === attr,
        )?.value;
      const descriptor = Descriptor.Complete.attributes;
      const typeEntry = ({
        deviceType,
        deviceRevision,
      }: {
        deviceType: number;
        deviceRevision: number;
      }) => ({ deviceType, revision: deviceRevision });
      for (const [endpoint, type, measurement, raw] of [
        [temp, TemperatureSensorDevice, TemperatureMeasurement.Complete, 2100],
        [hum, HumiditySensorDevice, RelativeHumidityMeasurement.Complete, 4000],
        [press, PressureSensorDevice, PressureMeasurement.Complete, 1013],
      ] as const) {
        const types = attribute(
          endpoint.number,
          DESCRIPTOR,
          descriptor.deviceTypeList.id,
        );
        const expected = composed
          ? [typeEntry(type)]
          : [typeEntry(type), typeEntry(BridgedNodeEndpoint)];
        expect(types).toEqual(expect.arrayContaining(expected));
        expect(types).toHaveLength(expected.length);
        expect(attribute(endpoint.number, DESCRIPTOR, PARTS)).toEqual([]);
        const servers = attribute(
          endpoint.number,
          DESCRIPTOR,
          descriptor.serverList.id,
        ) as number[];
        expect(
          servers.filter((id) =>
            [
              TemperatureMeasurement.Complete.id,
              RelativeHumidityMeasurement.Complete.id,
              PressureMeasurement.Complete.id,
            ].some((measurementId) => measurementId === id),
          ),
        ).toEqual([measurement.id]);
        expect(
          attribute(
            endpoint.number,
            measurement.id,
            measurement.attributes.measuredValue.id,
          ),
        ).toBe(raw);
      }
      if (composed) {
        expect(
          attribute(parent.number, DESCRIPTOR, descriptor.deviceTypeList.id),
        ).toEqual([typeEntry(BridgedNodeEndpoint)]);
        expect(attribute(parent.number, DESCRIPTOR, PARTS)).toEqual(
          expect.arrayContaining([temp.number, hum.number, press.number]),
        );
      }
    },
  );

  it(
    "reports partsList without an endpoint the filter dropped",
    { timeout: 30_000 },
    async () => {
      const { bem, provider } = await startBridge(
        makeHa(["vacuum.a", "vacuum.b"]),
      );
      const kept = numberOf(bem, "vacuum_a");
      const dropped = numberOf(bem, "vacuum_b");
      const client = await commission();
      const seen = await subscribe(client, partsOnly(bem));

      provider.update({
        id: BRIDGE_ID,
        filter: {
          include: [
            { type: HomeAssistantMatcherType.Pattern, value: "vacuum.a" },
          ],
          exclude: [],
          includeMode: "any",
        },
        // biome-ignore lint/suspicious/noExplicitAny: partial update is enough
      } as any);
      await bem.refreshDevices();
      expect(bem.root.parts.size).toBe(1);
      for (const ep of [0, bem.root.number]) {
        await expect
          .poll(
            () =>
              partsOf(seen, ep).some(
                (p) => p.includes(kept) && !p.includes(dropped),
              ),
            poll,
          )
          .toBe(true);
      }
    },
  );

  it("bumps ConfigurationVersion once from the settle timer", async () => {
    const ha = makeHa(["vacuum.a"]);
    const { bem } = await startBridge(ha);
    await settle(bem);
    const before = version();

    // no controller here, a live session must never run on the fake clock
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    addEntity(ha, "vacuum.b");
    await bem.refreshDevices();
    expect(settleArmed(bem)).toBe(true);
    expect(version()).toBe(before);
    await vi.advanceTimersByTimeAsync(90_000);

    await expect.poll(version, poll).toBe(before + 1);
    expect(settleArmed(bem)).toBe(false);
    expect(version()).toBe(before + 1);
  });

  it(
    "reports the bumped ConfigurationVersion to a wildcard subscriber",
    { timeout: 30_000 },
    async () => {
      const ha = makeHa(["vacuum.a"]);
      const { bem } = await startBridge(ha);
      await settle(bem);
      const client = await commission();
      const seen = await subscribe(client, wildcard());
      const before = version();

      addEntity(ha, "vacuum.b");
      await bem.refreshDevices();
      await settle(bem);
      expect(version()).toBe(before + 1);
      const info = BasicInformation.Complete;
      // late priming chunks may still carry the old value
      const reported = () =>
        seen
          .filter(
            (r) =>
              r.ep === 0 &&
              r.cluster === info.id &&
              r.attr === info.attributes.configurationVersion.id,
          )
          .map((r) => Number(r.value));
      await expect.poll(reported, poll).toContain(before + 1);
      expect(Math.max(...reported())).toBe(before + 1);
    },
  );

  it("keeps the version across a plugin restart and bumps for a new plugin device", async () => {
    let ctx: PluginContext | undefined;
    const plugin: MatterHubPlugin = {
      name: "cv-plugin",
      version: "1.0.0",
      async onStart(context) {
        ctx = context;
        await context.registerDevice({
          id: "p1",
          name: "P1",
          deviceType: "on_off_light",
          clusters: [{ clusterId: "onOff", attributes: { onOff: false } }],
        });
      },
    };
    const plugins = new PluginManager(BRIDGE_ID, dir);
    await plugins.registerBuiltIn(plugin);
    const { bem } = await startBridge(makeHa(["vacuum.a"]), undefined, plugins);
    await settle(bem);
    expect([...bem.root.parts].some((p) => p.id.includes("p1"))).toBe(true);
    const before = version();

    await bem.stopPlugins();
    expect([...bem.root.parts].some((p) => p.id.includes("p1"))).toBe(false);
    await plugins.registerBuiltIn(plugin);
    await bem.startPlugins();
    expect([...bem.root.parts].some((p) => p.id.includes("p1"))).toBe(true);
    await compare(bem);
    expect(version()).toBe(before);

    await ctx!.registerDevice({
      id: "p2",
      name: "P2",
      deviceType: "on_off_light",
      clusters: [{ clusterId: "onOff", attributes: { onOff: false } }],
    });
    expect([...bem.root.parts].some((p) => p.id.includes("p2"))).toBe(true);
    await compare(bem);
    expect(version()).toBe(before + 1);
  });
});
