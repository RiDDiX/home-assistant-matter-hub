import { Logger } from "@matter/general";
import { afterEach, describe, expect, it, vi } from "vitest";
import { warnAboutAdvertising } from "./mdns.js";

const host = vi.hoisted(() => ({
  interfaces: {} as Record<
    string,
    { address: string; family: string; internal: boolean }[]
  >,
  // undefined reads like a host without /proc/net/ipv6_route
  routes: undefined as string | undefined,
}));

vi.mock("node:os", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:os")>();
  return { ...real, networkInterfaces: () => host.interfaces };
});

vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const readFileSync = () => {
    if (host.routes === undefined) throw new Error("ENOENT");
    return host.routes;
  };
  return { ...real, readFileSync };
});

afterEach(() => {
  vi.restoreAllMocks();
  host.routes = undefined;
});

const OTBR_ROUTE =
  "fc000000000000000000000000000000 07 00000000000000000000000000000000 00 00000000000000000000000000000000 00000400 00000001 00000000 00000001    wpan0";

function addr(address: string) {
  return {
    address,
    family: address.includes(":") ? "IPv6" : "IPv4",
    internal: false,
  };
}

function warnings(stripGlobalIpv6: boolean, networkInterface?: string) {
  const warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {});
  // a second spyOn in one test returns the same spy
  warn.mockClear();
  warnAboutAdvertising({ ipv4: true, stripGlobalIpv6, networkInterface });
  return warn.mock.calls.map((c) => String(c[0]));
}

describe("warnAboutAdvertising", () => {
  it("warns about global IPv6 by default and not about Docker", () => {
    host.interfaces = {
      eth0: [addr("192.168.1.10"), addr("2001:db8::10")],
      docker0: [addr("172.17.0.1")],
      hassio: [addr("172.30.32.1")],
      veth1a2b: [addr("fe80::1")],
    };
    const lines = warnings(false);
    expect(lines.some((l) => l.includes("global IPv6"))).toBe(true);
    expect(lines.some((l) => l.includes("Docker"))).toBe(false);
  });

  it("stays quiet when global IPv6 is stripped", () => {
    host.interfaces = {
      eth0: [addr("192.168.1.10"), addr("2001:db8::10")],
      docker0: [addr("172.17.0.1")],
    };
    expect(warnings(true)).toEqual([]);
  });

  it("checks only the configured interface for global IPv6", () => {
    host.interfaces = {
      eth0: [addr("192.168.1.10"), addr("fe80::10")],
      eth1: [addr("10.0.0.10"), addr("2001:db8::10")],
    };
    expect(warnings(false, "eth0")).toEqual([]);
    expect(warnings(false, "eth1").some((l) => l.includes("global IPv6"))).toBe(
      true,
    );
  });

  it("names a configured interface that does not exist", () => {
    host.interfaces = { eth0: [addr("192.168.1.10")] };
    const lines = warnings(false, "nope0");
    expect(lines.some((l) => l.includes('"nope0"') && l.includes("eth0"))).toBe(
      true,
    );
  });

  it("warns about the OTBR route only when the kernel has it", () => {
    host.interfaces = {
      eth0: [addr("192.168.1.10"), addr("fd10::10")],
      wpan0: [addr("fd11::1"), addr("fe80::1")],
    };
    expect(warnings(false).some((l) => l.includes("#388"))).toBe(false);
    host.routes = "";
    expect(warnings(false).some((l) => l.includes("#388"))).toBe(false);
    host.routes = OTBR_ROUTE;
    for (const pinned of [undefined, "eth0"]) {
      const lines = warnings(false, pinned).filter((l) => l.includes("#388"));
      expect(lines.length).toBe(1);
      expect(lines[0]).toContain("fc00::/7");
      expect(lines[0]).not.toContain("Set mdns-network-interface");
    }
  });

  // users and the docs search the log for these
  it("keeps the wording of the log lines", () => {
    host.routes = OTBR_ROUTE;
    host.interfaces = { eth0: [addr("172.17.0.2"), addr("2001:db8::2")] };
    expect(warnings(false)).toEqual([
      "Matter mDNS is advertising a global IPv6 address that controllers may not reach on the LAN, so devices can show No Response (#361). If devices work, nothing to do; otherwise turn on mdns_strip_global_ipv6 (add-on) or --mdns-strip-global-ipv6 (container).",
      'An OpenThread/OTBR interface (wpan/otbr) is present. OTBR adds a kernel route for fc00::/7 via wpan0 that can send replies to controllers on another ULA VLAN into the Thread mesh, so devices show offline (#388). If that matches, add a more specific route, see "OTBR route trap across ULA VLANs" in the connectivity guide.',
      "Matter mDNS only finds Docker network addresses (eth0 (172.17.0.2)), so HAMH seems to run without host networking and controllers on the LAN cannot find it. Matter needs host networking or a macvlan address. If your LAN really uses 172.16.0.0/12, ignore this line.",
    ]);
  });

  it("warns a container that only has a Docker network address", () => {
    host.interfaces = { eth0: [addr("172.17.0.2"), addr("fe80::2")] };
    expect(warnings(false).some((l) => l.includes("host networking"))).toBe(
      true,
    );
    expect(warnings(false, "eth0")).toEqual([]);
  });

  it("does not blame host networking when the LAN link is down", () => {
    host.interfaces = {
      lo: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
      docker0: [addr("172.17.0.1")],
      hassio: [addr("172.30.32.1")],
    };
    expect(warnings(false).some((l) => l.includes("host networking"))).toBe(
      false,
    );
  });

  it("does not warn a HA OS host about host networking", () => {
    host.interfaces = {
      end0: [addr("10.0.0.209"), addr("fe80::1")],
      docker0: [addr("172.30.232.1")],
      hassio: [addr("172.30.32.1")],
    };
    expect(warnings(false)).toEqual([]);
  });
});
