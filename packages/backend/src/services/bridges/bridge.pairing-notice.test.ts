import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Environment, VariableService } from "@matter/general";
import {
  GeneralCommissioningServer,
  OperationalCredentialsServer,
} from "@matter/main/behaviors";
import { GeneralCommissioning } from "@matter/main/clusters";
import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { healthApi } from "../../api/health-api.js";
import type { LoggerService } from "../../core/app/logger.js";
import { CSR_GRACE_MS } from "../../matter/attestation-warning.js";
import { AggregatorEndpoint } from "../../matter/endpoints/aggregator-endpoint.js";
import { ServerModeServerNode } from "../../matter/endpoints/server-mode-server-node.js";
import { Bridge } from "./bridge.js";
import { BridgeDataProvider } from "./bridge-data-provider.js";
import type { BridgeEndpointManager } from "./bridge-endpoint-manager.js";
import { ServerModeBridge } from "./server-mode-bridge.js";
import type { ServerModeEndpointManager } from "./server-mode-endpoint-manager.js";

type HealthApiArgs = Parameters<typeof healthApi>;

// The matter.js command bodies assert a remote actor, so only they are
// stubbed. The commands run through the real node of a real bridge.

let dir: string;
let bridge: Bridge | ServerModeBridge | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hamh-pairing-notice-"));
  vi.spyOn(
    OperationalCredentialsServer.prototype,
    "attestationRequest",
  ).mockResolvedValue({} as never);
  vi.spyOn(
    GeneralCommissioningServer.prototype,
    "armFailSafe",
  ).mockResolvedValue({ errorCode: 0, debugText: "" });
});

afterEach(async () => {
  vi.useRealTimers();
  await bridge?.stop().catch(() => {});
  await bridge?.server.close().catch(() => {});
  bridge = undefined;
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

const log = {
  debug() {},
  debugCtx() {},
  info() {},
  warn: vi.fn(),
  error() {},
};
const logger = { get: () => log } as unknown as LoggerService;

const endpointManager = () => ({
  root: new AggregatorEndpoint("aggregator"),
  devices: [],
  failedEntities: [],
  refreshDeferred: false,
  setTopologyChangeHandler() {},
  refreshDevices: async () => true,
  startObserving: async () => {},
  stopObserving() {},
  startPlugins: async () => {},
  stopPlugins: async () => {},
});

function make(serverMode: boolean) {
  const env = new Environment("test", Environment.default);
  env.get(VariableService).set("storage.path", dir);
  const data = new BridgeDataProvider({
    id: "b1",
    name: "b",
    port: 0,
    filter: { include: [], exclude: [] },
    basicInformation: {
      vendorId: 0xfff1,
      vendorName: "t",
      productId: 0x8000,
      productName: "t",
      productLabel: "t",
      hardwareVersion: 1,
      softwareVersion: 1,
    },
    // biome-ignore lint/suspicious/noExplicitAny: test fixture
  } as any);
  // biome-ignore lint/suspicious/noExplicitAny: env valid at runtime
  const nodeEnv = env as any;
  const manager = endpointManager();
  return serverMode
    ? new ServerModeBridge(
        logger,
        data,
        manager as unknown as ServerModeEndpointManager,
        new ServerModeServerNode(nodeEnv, data),
      )
    : new Bridge(
        nodeEnv,
        logger,
        data,
        manager as unknown as BridgeEndpointManager,
      );
}

describe.each([
  ["bridge", false],
  ["server mode", true],
])("pairing notice, %s", (_, serverMode) => {
  async function start() {
    const b = make(serverMode);
    bridge = b;
    await b.server.construction;
    const changed = vi.fn();
    b.onStatusChange = changed;
    const command = (cluster: string, name: string, request?: object) =>
      b.server.act((agent) =>
        // biome-ignore lint/suspicious/noExplicitAny: drive the cluster
        (agent as any)[cluster][name](request),
      );
    return {
      bridge: b,
      changed,
      attest: () =>
        command("operationalCredentials", "attestationRequest", {
          attestationNonce: new Uint8Array(32),
        }),
      disarm: () =>
        command("generalCommissioning", "armFailSafe", {
          expiryLengthSeconds: 0,
          breadcrumb: 0,
        }),
      complete: (errorCode: GeneralCommissioning.CommissioningError) => {
        vi.spyOn(
          GeneralCommissioningServer.prototype,
          "commissioningComplete",
        ).mockResolvedValue({ errorCode, debugText: "" });
        return command("generalCommissioning", "commissioningComplete");
      },
    };
  }

  it("appears when the controller stops after the attestation", async () => {
    const { bridge, changed, attest, disarm } = await start();
    const before = Date.now();
    await attest();
    expect(bridge.data.pairingRefusedAt).toBeUndefined();

    await disarm();

    const at = Date.parse(bridge.data.pairingRefusedAt ?? "");
    expect(at).toBeGreaterThanOrEqual(before);
    expect(at).toBeLessThanOrEqual(Date.now());
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it("is part of the health report", async () => {
    const { bridge, attest, disarm } = await start();
    await attest();
    await disarm();
    const app = express().use(
      healthApi(
        { bridges: [bridge] } as unknown as HealthApiArgs[0],
        {} as HealthApiArgs[1],
        "1.2.3",
        Date.now(),
      ),
    );
    const http = app.listen(0, "127.0.0.1");
    await new Promise<void>((r) => http.once("listening", r));
    try {
      const { port } = http.address() as AddressInfo;
      const res = await fetch(`http://127.0.0.1:${port}/detailed`);
      const [details] = (await res.json()).bridgeDetails;
      expect(details.pairingRefusedAt).toBe(bridge.data.pairingRefusedAt);
      expect(details.pairingRefusedAt).toBeDefined();
    } finally {
      await new Promise<void>((r) => http.close(() => r()));
    }
  });

  it("stays until a pairing succeeds", async () => {
    const { bridge, changed, attest, disarm, complete } = await start();
    const { CommissioningError } = GeneralCommissioning;
    await attest();
    await disarm();

    await complete(CommissioningError.NoFailSafe);
    expect(bridge.data.pairingRefusedAt).toBeDefined();

    await complete(CommissioningError.Ok);
    expect(bridge.data.pairingRefusedAt).toBeUndefined();
    expect(changed).toHaveBeenCalledTimes(2);
  });

  it("drops a late report once another pairing succeeded", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { bridge, attest, complete } = await start();
    await attest();
    vi.setSystemTime(Date.now() + 1000);
    await complete(GeneralCommissioning.CommissioningError.Ok);

    vi.advanceTimersByTime(CSR_GRACE_MS);

    expect(bridge.data.pairingRefusedAt).toBeUndefined();
  });

  it("does not blame the controller for a pairing that a stop cut off", async () => {
    const { bridge, attest, disarm } = await start();
    await attest();
    await bridge.stop();
    await disarm();
    expect(bridge.data.pairingRefusedAt).toBeUndefined();
  });

  it("goes away with a factory reset", async () => {
    const { bridge, attest, disarm } = await start();
    await bridge.start();
    await attest();
    await disarm();
    expect(bridge.data.pairingRefusedAt).toBeDefined();

    expect(await bridge.factoryReset()).toBe(true);

    expect(bridge.data.pairingRefusedAt).toBeUndefined();
  }, 30_000);

  it("does not break the pairing when the update cannot be sent", async () => {
    const { bridge, attest, disarm } = await start();
    bridge.onStatusChange = () => {
      throw new Error("no clients");
    };
    await attest();
    await expect(disarm()).resolves.toEqual({ errorCode: 0, debugText: "" });
  });
});
