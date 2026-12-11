import { describe, expect, it } from "vitest";
import {
  hasOtbrUlaRoute,
  selectMdnsInterface,
} from "./select-mdns-interface.js";

function v4(address: string, internal = false) {
  return { family: "IPv4", address, internal };
}
function v6(address: string, internal = false) {
  return { family: "IPv6", address, internal };
}

describe("selectMdnsInterface", () => {
  it("picks the single LAN interface on a HA OS add-on host (Sandspit87)", () => {
    const choice = selectMdnsInterface({
      lo: [v4("127.0.0.1", true), v6("::1", true)],
      end0: [v4("10.0.0.209"), v6("fe80::847:3c14:f0bf:afd6")],
      docker0: [v4("172.30.232.1")],
      hassio: [v4("172.30.32.1")],
      veth0: [v6("fe80::1")],
    });
    expect(choice.candidates.map((i) => i.name)).toEqual(["end0"]);
  });

  it("prefers the non-Docker-range NIC on a plain bridged container (mwdle)", () => {
    const choice = selectMdnsInterface({
      lo: [v4("127.0.0.1", true)],
      eth0: [v4("172.16.20.3")],
      eth1: [v4("192.168.0.4"), v6("fe80::1775:a8db:7db:e108")],
    });
    // eth0 sits on the Docker range, so eth1 is the only LAN candidate (#482)
    expect(choice.candidates.map((i) => i.name)).toEqual(["eth1"]);
  });

  it("picks the only NIC on a clean host", () => {
    const choice = selectMdnsInterface({
      lo: [v4("127.0.0.1", true)],
      eth0: [v4("192.168.1.5"), v6("fe80::5")],
    });
    expect(choice.candidates.map((i) => i.name)).toEqual(["eth0"]);
  });

  it("drops a compose bridge on a Docker range from the candidates (#482)", () => {
    const choice = selectMdnsInterface({
      lo: [v4("127.0.0.1", true)],
      eth0: [v4("192.168.5.161"), v6("fe80::780e:cd13:a01d:59b4")],
      "br-8fed16961e78": [v4("172.24.0.1"), v6("fe80::4c75:c6ff:fecb:63e4")],
      docker0: [v4("172.17.0.1"), v6("fe80::d0fb:edff:fe3d:3bac")],
      vethdda556c: [v6("fe80::8cda:6eff:feb0:d620")],
      veth78b8287: [v6("fe80::684d:46ff:fe46:664c")],
    });
    expect(choice.candidates.map((i) => i.name)).toEqual(["eth0"]);
  });

  it("lists the Docker interfaces when nothing else exists", () => {
    const choice = selectMdnsInterface({
      lo: [v4("127.0.0.1", true)],
      hassio: [v4("172.30.32.1")],
      docker0: [v4("172.17.0.1")],
    });
    expect(choice.candidates.map((i) => i.name)).toEqual(["hassio", "docker0"]);
  });

  it("does not auto-pick when two real LAN NICs are present", () => {
    const choice = selectMdnsInterface({
      lo: [v4("127.0.0.1", true)],
      eth0: [v4("192.168.1.5")],
      eth1: [v4("10.0.0.5")],
    });
    expect(choice.candidates.map((i) => i.name)).toEqual(["eth0", "eth1"]);
  });

  it("suggests a genuine 172.x single-NIC LAN", () => {
    const choice = selectMdnsInterface({
      lo: [v4("127.0.0.1", true)],
      eth0: [v4("172.20.5.5")],
    });
    expect(choice.candidates.map((i) => i.name)).toEqual(["eth0"]);
  });

  it("never suggests a VPN tunnel beside a 172.x LAN NIC", () => {
    const choice = selectMdnsInterface({
      lo: [v4("127.0.0.1", true)],
      eth0: [v4("172.16.3.10")],
      tailscale0: [v4("100.101.1.2")],
    });
    expect(choice.candidates.map((i) => i.name)).toEqual(["eth0"]);
  });

  it("ignores link-local-only interfaces when suggesting", () => {
    const choice = selectMdnsInterface({
      lo: [v4("127.0.0.1", true)],
      awdl0: [v6("fe80::aaaa")],
      eth0: [v4("192.168.1.5")],
    });
    expect(choice.candidates.map((i) => i.name)).toEqual(["eth0"]);
  });

  it("treats br-* as a real LAN bridge, not Docker", () => {
    const choice = selectMdnsInterface({
      lo: [v4("127.0.0.1", true)],
      "br-lan": [v4("192.168.1.5")],
    });
    expect(choice.candidates.map((i) => i.name)).toEqual(["br-lan"]);
  });

  it("flags a global IPv6 advertised on the LAN interface", () => {
    const choice = selectMdnsInterface({
      lo: [v4("127.0.0.1", true)],
      end0: [
        v4("10.0.0.209"),
        v6("2601:647:c000:d8e0::2190"),
        v6("fe80::fac5:cb1c:5a1:41a9"),
      ],
    });
    expect(choice.hasGlobalIpv6).toBe(true);
  });

  it("does not flag a host with only link-local and ULA IPv6", () => {
    const choice = selectMdnsInterface({
      lo: [v4("127.0.0.1", true)],
      eth0: [v4("192.168.1.5"), v6("fd00::5"), v6("fe80::5")],
    });
    expect(choice.hasGlobalIpv6).toBe(false);
  });

  it("never suggests an OTBR/Thread interface (#388)", () => {
    const choice = selectMdnsInterface({
      lo: [v4("127.0.0.1", true)],
      eth0: [v4("192.168.1.5"), v6("fd10::1"), v6("fe80::5")],
      wpan0: [v6("fd11::1"), v6("fe80::aaaa")],
    });
    // A Thread mesh-local ULA is not global, so the IPv6 gate misses it.
    expect(choice.hasGlobalIpv6).toBe(false);
    // wpan0 is never a LAN candidate.
    expect(choice.candidates.map((i) => i.name)).toEqual(["eth0"]);
  });

  it("does not flag a global IPv6 that only Docker, tunnel or Thread links carry", () => {
    const choice = selectMdnsInterface({
      lo: [v4("127.0.0.1", true)],
      eth0: [v4("192.168.1.5"), v6("fd10::1"), v6("fe80::5")],
      docker0: [v4("172.17.0.1"), v6("2001:db8:1::1")],
      tailscale0: [v4("100.101.1.2"), v6("2001:db8:2::1")],
      wpan0: [v6("fd11::1"), v6("2001:db8:3::1")],
    });
    expect(choice.hasGlobalIpv6).toBe(false);
  });
});

describe("hasOtbrUlaRoute", () => {
  const route = (dest: string, prefix: string, device: string) =>
    `${dest} ${prefix} 00000000000000000000000000000000 00 00000000000000000000000000000000 00000400 00000001 00000000 00000001 ${device.padStart(8)}`;
  const ula = "fc000000000000000000000000000000";
  const linkLocal = route("fe800000000000000000000000000000", "40", "eth0");

  it("finds fc00::/7 via wpan0", () => {
    expect(
      hasOtbrUlaRoute([linkLocal, route(ula, "07", "wpan0")].join("\n")),
    ).toBe(true);
  });

  it("ignores fc00::/7 on another device", () => {
    expect(hasOtbrUlaRoute(route(ula, "07", "eth0"))).toBe(false);
  });

  it("ignores a host without the route", () => {
    expect(hasOtbrUlaRoute(linkLocal)).toBe(false);
    expect(hasOtbrUlaRoute(route(ula, "08", "wpan0"))).toBe(false);
    expect(hasOtbrUlaRoute("")).toBe(false);
  });
});
