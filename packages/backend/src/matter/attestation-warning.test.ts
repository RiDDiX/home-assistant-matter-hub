import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BridgeData } from "@home-assistant-matter-hub/common";
import { Environment, Logger, VariableService } from "@matter/general";
import {
  GeneralCommissioningServer,
  OperationalCredentialsServer,
} from "@matter/main/behaviors";
import { ServerNode } from "@matter/main/node";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBridgeServerConfig } from "../utils/json/create-bridge-server-config.js";
import {
  AttestationWarningServer,
  CSR_GRACE_MS,
  commissioningAbandoned,
  csrArrived,
  watchForCsr,
  watchKey,
} from "./attestation-warning.js";
import { rootEndpointType } from "./tc-general-commissioning.js";

// #465: a controller that does not trust the matter.js development attestation
// aborts right after AttestationRequest and never sends CSRRequest. Nothing in
// the log said so, the user only saw "Failed".

describe("attestation abort watch (#465)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("warns when no CSRRequest follows the attestation", () => {
    const onMissing = vi.fn();
    watchForCsr("bridge-1", onMissing);
    vi.advanceTimersByTime(CSR_GRACE_MS);
    expect(onMissing).toHaveBeenCalledTimes(1);
  });

  it("stays quiet when commissioning continues", () => {
    const onMissing = vi.fn();
    watchForCsr("bridge-1", onMissing);
    csrArrived("bridge-1");
    vi.advanceTimersByTime(CSR_GRACE_MS * 2);
    expect(onMissing).not.toHaveBeenCalled();
  });

  it("warns once when a controller retries the attestation", () => {
    const onMissing = vi.fn();
    watchForCsr("bridge-1", onMissing);
    vi.advanceTimersByTime(CSR_GRACE_MS / 2);
    watchForCsr("bridge-1", onMissing);
    vi.advanceTimersByTime(CSR_GRACE_MS);
    expect(onMissing).toHaveBeenCalledTimes(1);
  });

  it("keeps two controllers on one bridge apart", () => {
    const first = vi.fn();
    const second = vi.fn();
    watchForCsr("bridge-1:100", first);
    watchForCsr("bridge-1:200", second);
    csrArrived("bridge-1:200");
    vi.advanceTimersByTime(CSR_GRACE_MS);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).not.toHaveBeenCalled();
  });

  it("keeps bridges apart", () => {
    const first = vi.fn();
    const second = vi.fn();
    watchForCsr("bridge-1", first);
    watchForCsr("bridge-2", second);
    csrArrived("bridge-1");
    vi.advanceTimersByTime(CSR_GRACE_MS);
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });

  // #575: the TV disarms the failsafe right after the attestation.
  it("warns at once when the controller disarms the failsafe", () => {
    const onMissing = vi.fn();
    watchForCsr("bridge-1", onMissing);
    commissioningAbandoned("bridge-1");
    expect(onMissing).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(CSR_GRACE_MS * 2);
    expect(onMissing).toHaveBeenCalledTimes(1);
  });

  it("ignores a disarm without a pending watch", () => {
    const onMissing = vi.fn();
    watchForCsr("bridge-1", onMissing);
    vi.advanceTimersByTime(CSR_GRACE_MS);
    commissioningAbandoned("bridge-1");
    commissioningAbandoned("bridge-2");
    expect(onMissing).toHaveBeenCalledTimes(1);
  });

  it("stays quiet on a disarm after the CSR arrived", () => {
    const onMissing = vi.fn();
    watchForCsr("bridge-1", onMissing);
    csrArrived("bridge-1");
    commissioningAbandoned("bridge-1");
    vi.advanceTimersByTime(CSR_GRACE_MS);
    expect(onMissing).not.toHaveBeenCalled();
  });

  it("keeps two controllers apart on a disarm", () => {
    const first = vi.fn();
    const second = vi.fn();
    watchForCsr("bridge-1:100", first);
    watchForCsr("bridge-1:200", second);
    commissioningAbandoned("bridge-1:100");
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).not.toHaveBeenCalled();
    vi.advanceTimersByTime(CSR_GRACE_MS);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
  });

  it("keys the watch by endpoint and session", () => {
    const behavior = (context: object) =>
      // biome-ignore lint/suspicious/noExplicitAny: minimal behavior shape
      ({ endpoint: { id: "bridge-1" }, context }) as any;
    expect(watchKey(behavior({ session: { id: 7 } }))).toBe("bridge-1:7");
    expect(watchKey(behavior({}))).toBe("bridge-1:local");
  });
});

describe("root endpoint composition (#465)", () => {
  let dir: string;
  let server: ServerNode | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "hamh-465-"));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await server?.close().catch(() => {});
    server = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  function bridgeData(flags: Record<string, unknown>): BridgeData {
    return {
      id: `att465-${JSON.stringify(flags).length}`,
      name: "b",
      port: 0,
      filter: { include: [], exclude: [], includeMode: "any" },
      featureFlags: flags,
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
    } as any;
  }

  it("mounts the watch with and without the terms flag", () => {
    expect(rootEndpointType({}).behaviors.operationalCredentials).toBe(
      AttestationWarningServer,
    );
    const withTerms = rootEndpointType({ supportTermsAndConditions: true });
    expect(withTerms.behaviors.operationalCredentials).toBe(
      AttestationWarningServer,
    );
    expect(withTerms.behaviors.generalCommissioning).not.toBe(
      rootEndpointType({}).behaviors.generalCommissioning,
    );
  });

  // The two override bodies cannot be driven offline, both matter.js
  // implementations assert a remote actor, so the wiring is pinned instead.
  it("overrides both commissioning steps", () => {
    expect(AttestationWarningServer.prototype.attestationRequest).not.toBe(
      OperationalCredentialsServer.prototype.attestationRequest,
    );
    expect(AttestationWarningServer.prototype.csrRequest).not.toBe(
      OperationalCredentialsServer.prototype.csrRequest,
    );
  });

  async function mount(opts?: {
    stock?: boolean;
    store?: string;
    id?: string;
    flags?: Record<string, unknown>;
  }) {
    const env = new Environment("test", Environment.default);
    env.get(VariableService).set("storage.path", join(dir, opts?.store ?? "a"));
    const config = createBridgeServerConfig(bridgeData(opts?.flags ?? {}));
    return ServerNode.create({
      ...config,
      ...(opts?.stock ? { type: ServerNode.RootEndpoint } : {}),
      ...(opts?.id ? { id: opts.id } : {}),
      // biome-ignore lint/suspicious/noExplicitAny: env valid at runtime
      environment: env as any,
      network: { ...config.network, port: 0 },
      commissioning: { passcode: 20202021, discriminator: 3840 },
    });
  }

  it("still builds a working node", async () => {
    server = await mount();
    expect(server.state.operationalCredentials.supportedFabrics).toBe(254);
  });

  // Both matter.js commands assert a remote actor, which a local agent cannot
  // pass, so only the upstream bodies are stubbed and the overrides run as is.
  it.each([
    {},
    { supportTermsAndConditions: true },
  ])("warns as soon as the controller disarms the failsafe (#575) %o", async (flags) => {
    vi.spyOn(
      OperationalCredentialsServer.prototype,
      "attestationRequest",
    ).mockResolvedValue({} as never);
    const response = { errorCode: 0, debugText: "" };
    vi.spyOn(
      GeneralCommissioningServer.prototype,
      "armFailSafe",
    ).mockResolvedValue(response);
    const warn = vi.spyOn(Logger.prototype, "warn");
    const warnings = () =>
      warn.mock.calls.filter((args) => String(args[0]).includes("CSRRequest"));
    server = await mount({ flags });
    const armFailSafe = (expiryLengthSeconds: number) =>
      server?.act((agent) =>
        // biome-ignore lint/suspicious/noExplicitAny: drive the cluster
        (agent as any).generalCommissioning.armFailSafe({
          expiryLengthSeconds,
          breadcrumb: 0,
        }),
      );

    await server.act((agent) =>
      // biome-ignore lint/suspicious/noExplicitAny: drive the cluster
      (agent as any).operationalCredentials.attestationRequest({
        attestationNonce: new Uint8Array(32),
      }),
    );
    expect(await armFailSafe(60)).toBe(response);
    expect(warnings()).toHaveLength(0);

    expect(await armFailSafe(0)).toBe(response);
    expect(warnings()).toHaveLength(1);
    expect(String(warnings()[0][0])).toContain(
      `Bridge ${server.id}: The controller stopped`,
    );
    expect(String(warnings()[0][0])).toContain(
      "/guides/connectivity-issues#controllers-that-only-pair-with-csa-certified-products",
    );
  });

  it("stays quiet on a disarm after the CSR went through the override", async () => {
    vi.spyOn(
      OperationalCredentialsServer.prototype,
      "attestationRequest",
    ).mockResolvedValue({} as never);
    const csr = vi
      .spyOn(OperationalCredentialsServer.prototype, "csrRequest")
      .mockResolvedValue({} as never);
    vi.spyOn(
      GeneralCommissioningServer.prototype,
      "armFailSafe",
    ).mockResolvedValue({ errorCode: 0, debugText: "" });
    const warn = vi.spyOn(Logger.prototype, "warn");
    server = await mount();

    await server.act((agent) =>
      // biome-ignore lint/suspicious/noExplicitAny: drive the cluster
      (agent as any).operationalCredentials.attestationRequest({
        attestationNonce: new Uint8Array(32),
      }),
    );
    await server.act((agent) =>
      // biome-ignore lint/suspicious/noExplicitAny: drive the cluster
      (agent as any).operationalCredentials.csrRequest({
        csrNonce: new Uint8Array(32),
      }),
    );
    await server.act((agent) =>
      // biome-ignore lint/suspicious/noExplicitAny: drive the cluster
      (agent as any).generalCommissioning.armFailSafe({
        expiryLengthSeconds: 0,
        breadcrumb: 0,
      }),
    );
    expect(csr).toHaveBeenCalledTimes(1);
    expect(
      warn.mock.calls.filter((args) => String(args[0]).includes("CSRRequest")),
    ).toHaveLength(0);
  });

  // The watch must stay invisible to controllers, an added attribute or command
  // would change the fingerprint of every bridge that is already paired (#456).
  it("leaves the operational credentials cluster unchanged", async () => {
    server = await mount();
    const stock = await mount({ stock: true, store: "b", id: "stock" });
    try {
      const shape = (node: ServerNode) => {
        // biome-ignore lint/suspicious/noExplicitAny: read cluster metadata
        const state = node.state as any;
        const s = state.operationalCredentials;
        return {
          attributeList: s.attributeList,
          acceptedCommandList: s.acceptedCommandList,
          generatedCommandList: s.generatedCommandList,
          clusterRevision: s.clusterRevision,
          featureMap: s.featureMap,
          commissioningAttributes: state.generalCommissioning.attributeList,
          commissioningCommands: state.generalCommissioning.acceptedCommandList,
          // the root cluster list is the fingerprint a controller stores
          serverList: state.descriptor.serverList,
          deviceTypeList: state.descriptor.deviceTypeList,
        };
      };
      expect(shape(server).attributeList.length).toBeGreaterThan(0);
      expect(shape(server).serverList.length).toBeGreaterThan(0);
      expect(shape(server)).toEqual(shape(stock));
    } finally {
      await stock.close().catch(() => {});
    }
  });

  // The upgrade path: storage written before the watch existed has to come back
  // up under the composed root endpoint, or every paired bridge breaks.
  it("reopens storage written without the watch", async () => {
    const before = await mount({ stock: true, store: "c" });
    expect(before.state.operationalCredentials.supportedFabrics).toBe(254);
    await before.close();

    server = await mount({ store: "c" });
    expect(server.state.operationalCredentials.supportedFabrics).toBe(254);
  });
});
