import * as net from "node:net";
import type * as os from "node:os";
import express from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type NetworkDiagnosticCheck,
  networkDiagnosticApi,
  runDiagnostics,
} from "./network-diagnostic-api.js";

let fakeInterfaces: ReturnType<typeof os.networkInterfaces> | undefined;
let fakeRoutes = "";

vi.mock("node:os", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:os")>();
  const networkInterfaces = () => fakeInterfaces ?? real.networkInterfaces();
  return { ...real, networkInterfaces };
});

vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const readFileSync = (...args: Parameters<typeof real.readFileSync>) =>
    args[0] === "/proc/net/ipv6_route"
      ? fakeRoutes
      : real.readFileSync(...args);
  return { ...real, readFileSync };
});

function addr(address: string): os.NetworkInterfaceInfo {
  const v6 = address.includes(":");
  return {
    address,
    family: v6 ? "IPv6" : "IPv4",
    internal: false,
    mac: "00:11:22:33:44:55",
    netmask: v6 ? "ffff:ffff:ffff:ffff::" : "255.255.255.0",
    cidr: null,
    ...(v6 ? { scopeid: 0 } : {}),
  } as os.NetworkInterfaceInfo;
}

// #478: probes a live listener on port 80

let listener: net.Server | undefined;

afterEach(async () => {
  fakeInterfaces = undefined;
  fakeRoutes = "";
  if (listener) {
    await new Promise<void>((resolve) => listener?.close(() => resolve()));
    listener = undefined;
  }
});

function port80Check(checks: NetworkDiagnosticCheck[]) {
  return checks.find((c) => c.name === "port_80_in_use");
}

type BindResult = "free" | "busy" | "denied";

// both tests skip when this runner can't own port 80
async function bind80(): Promise<BindResult> {
  const server = net.createServer();
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(80, "127.0.0.1", () => resolve());
    });
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "EADDRINUSE") return "busy";
    if (code === "EACCES" || code === "EPERM") return "denied";
    throw e;
  }
  listener = server;
  return "free";
}

describe("network diagnostics port 80 check", () => {
  it("stays quiet when nothing answers on port 80", async (ctx) => {
    if ((await bind80()) !== "free") {
      ctx.skip();
      return;
    }
    await new Promise<void>((resolve) => listener?.close(() => resolve()));
    listener = undefined;

    const result = await runDiagnostics(undefined, true);
    expect(port80Check(result.checks)).toBeUndefined();
  });

  it("warns when something is listening on port 80", async (ctx) => {
    if ((await bind80()) !== "free") {
      ctx.skip();
      return;
    }

    const result = await runDiagnostics(undefined, true);
    const check = port80Check(result.checks);
    expect(check).toBeDefined();
    expect(check?.status).toBe("warn");
    expect(check?.detail).toContain("127.0.0.1");
  });
});

describe("network diagnostics ipv6 check", () => {
  const ipv6Check = async (mdnsInterface?: string) =>
    (await runDiagnostics(mdnsInterface, true)).checks.find(
      (c) => c.name === "ipv6_available",
    );

  // the IPv4 is loopback so the port 80 probe fails fast
  it("warns when the configured interface has no IPv6", async () => {
    fakeInterfaces = {
      eth0: [addr("127.0.0.1")],
      docker0: [addr("fe80::1")],
    };
    const check = await ipv6Check("eth0");
    expect(check?.status).toBe("warn");
    expect(check?.message).toContain("No IPv6 address is advertised");
  });

  it("ignores container links when no interface is configured", async () => {
    fakeInterfaces = {
      eth0: [addr("127.0.0.1")],
      veth1a2b: [addr("fe80::1")],
    };
    expect((await ipv6Check())?.status).toBe("warn");

    fakeInterfaces.eth0 = [addr("127.0.0.1"), addr("fe80::2")];
    expect((await ipv6Check())?.status).toBe("pass");
  });
});

describe("network diagnostics ipv4 check", () => {
  const ipv4Check = async () =>
    (await runDiagnostics(undefined, true)).checks.find(
      (c) => c.name === "ipv4_available",
    );

  it("counts only the interfaces the ipv6 check counts", async () => {
    fakeInterfaces = {
      eth0: [addr("fe80::2")],
      docker0: [addr("127.0.0.1")],
    };
    expect((await ipv4Check())?.status).toBe("warn");

    fakeInterfaces.eth0 = [addr("127.0.0.1"), addr("fe80::2")];
    expect((await ipv4Check())?.status).toBe("pass");
  });
});

describe("network diagnostics interfaces", () => {
  it("raises nothing for the Docker interfaces of a HA OS host", async () => {
    fakeInterfaces = {
      end0: [addr("127.0.0.1"), addr("fe80::2")],
      docker0: [addr("172.30.232.1")],
      hassio: [addr("172.30.32.1")],
      veth1a2b: [addr("fe80::1")],
    };
    const result = await runDiagnostics(undefined, true);
    // port 80 depends on the runner, the other checks cover the interfaces
    expect(
      result.checks.filter(
        (c) => c.status !== "pass" && c.name !== "port_80_in_use",
      ),
    ).toEqual([]);
  });
});

describe("network diagnostics checks shared with the startup log", () => {
  const find = async (
    name: string,
    mdnsInterface?: string,
    stripGlobalIpv6?: boolean,
  ) =>
    (await runDiagnostics(mdnsInterface, true, stripGlobalIpv6)).checks.find(
      (c) => c.name === name,
    );

  it("reports a global IPv6 as information, not as a warning", async () => {
    fakeInterfaces = { eth0: [addr("127.0.0.1"), addr("2001:db8::10")] };
    expect((await find("global_ipv6"))?.status).toBe("info");
    expect(await find("global_ipv6", undefined, true)).toBeUndefined();

    fakeInterfaces = { eth0: [addr("127.0.0.1"), addr("fd10::10")] };
    expect(await find("global_ipv6")).toBeUndefined();
  });

  it("names the OTBR route only when the kernel has it", async () => {
    fakeInterfaces = { eth0: [addr("127.0.0.1"), addr("fd10::10")] };
    expect(await find("otbr_route")).toBeUndefined();

    fakeRoutes =
      "fc000000000000000000000000000000 07 00000000000000000000000000000000 00 00000000000000000000000000000000 00000400 00000001 00000000 00000001    wpan0";
    expect((await find("otbr_route"))?.status).toBe("info");
  });

  it("warns a container without host networking", async () => {
    fakeInterfaces = { eth0: [addr("172.17.0.2"), addr("fe80::2")] };
    const check = await find("host_networking");
    expect(check?.status).toBe("warn");
    expect(check?.detail).toContain("eth0 (172.17.0.2)");
    expect(await find("host_networking", "eth0")).toBeUndefined();

    fakeInterfaces = {
      eth0: [addr("127.0.0.1")],
      docker0: [addr("172.17.0.1")],
    };
    expect(await find("host_networking")).toBeUndefined();
  });

  it("hands the strip option through the router", async () => {
    fakeInterfaces = { eth0: [addr("127.0.0.1"), addr("2001:db8::10")] };
    const names = async (stripGlobalIpv6: boolean) => {
      const server = express()
        .use(networkDiagnosticApi(undefined, true, stripGlobalIpv6))
        .listen(0, "127.0.0.1");
      await new Promise<void>((r) => server.once("listening", r));
      try {
        const { port } = server.address() as net.AddressInfo;
        const res = await fetch(`http://127.0.0.1:${port}/`);
        const body = (await res.json()) as { checks: NetworkDiagnosticCheck[] };
        return body.checks.map((c) => c.name);
      } finally {
        await new Promise<void>((r) => server.close(() => r()));
      }
    };
    expect(await names(false)).toContain("global_ipv6");
    expect(await names(true)).not.toContain("global_ipv6");
  });
});
