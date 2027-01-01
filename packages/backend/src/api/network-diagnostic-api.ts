import * as net from "node:net";
import * as os from "node:os";
import express from "express";
import { findAdvertisingIssues } from "../core/app/mdns.js";
import { DOCKER_NAME } from "../core/app/select-mdns-interface.js";

export interface NetworkInterfaceInfo {
  name: string;
  ipv4: string[];
  ipv6: string[];
  mac: string;
  internal: boolean;
}

export interface NetworkDiagnosticCheck {
  name: string;
  // info is worth knowing but no problem, it never counts as a warning
  status: "pass" | "info" | "warn" | "fail";
  message: string;
  detail?: string;
}

export interface NetworkDiagnosticResult {
  timestamp: string;
  interfaces: NetworkInterfaceInfo[];
  checks: NetworkDiagnosticCheck[];
  matterConfig: {
    boundInterface: string | null;
    ipv4Enabled: boolean;
  };
}

export function networkDiagnosticApi(
  mdnsInterface: string | undefined,
  mdnsIpv4: boolean,
  stripGlobalIpv6 = false,
): express.Router {
  const router = express.Router();

  router.get("/", async (_, res) => {
    res.json(await runDiagnostics(mdnsInterface, mdnsIpv4, stripGlobalIpv6));
  });

  return router;
}

function getNetworkInterfaces(): NetworkInterfaceInfo[] {
  const raw = os.networkInterfaces();
  const result: NetworkInterfaceInfo[] = [];

  for (const [name, addrs] of Object.entries(raw)) {
    if (!addrs) continue;
    const info: NetworkInterfaceInfo = {
      name,
      ipv4: [],
      ipv6: [],
      mac: addrs[0]?.mac ?? "00:00:00:00:00:00",
      internal: addrs[0]?.internal ?? false,
    };
    for (const addr of addrs) {
      if (addr.family === "IPv4") {
        info.ipv4.push(addr.address);
      } else if (addr.family === "IPv6") {
        info.ipv6.push(addr.address);
      }
    }
    result.push(info);
  }

  return result;
}

// Alexa would not pair while port 80 was taken (#449, #478).
async function isPort80Taken(host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port: 80 });
    const done = (taken: boolean) => {
      socket.destroy();
      resolve(taken);
    };
    socket.setTimeout(500);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}

export async function runDiagnostics(
  mdnsInterface: string | undefined,
  mdnsIpv4: boolean,
  stripGlobalIpv6 = false,
): Promise<NetworkDiagnosticResult> {
  const interfaces = getNetworkInterfaces();
  const checks: NetworkDiagnosticCheck[] = [];

  // Check 1: External (non-loopback) interfaces exist
  const external = interfaces.filter((i) => !i.internal);
  if (external.length === 0) {
    checks.push({
      name: "external_interface",
      status: "fail",
      message: "No external network interfaces found",
      detail:
        "Matter requires a network interface for mDNS discovery. Check Docker network mode (host networking recommended).",
    });
  } else {
    checks.push({
      name: "external_interface",
      status: "pass",
      message: `${external.length} external interface(s) available`,
      detail: external.map((i) => i.name).join(", "),
    });
  }

  // Check 2: IPv6 on the interfaces mDNS really advertises; container links
  // with only fe80 do not help a controller on the LAN
  const advertised = mdnsInterface
    ? interfaces.filter((i) => i.name === mdnsInterface)
    : external.filter((i) => !DOCKER_NAME.test(i.name));
  const ipv6Interfaces = advertised.filter((i) => i.ipv6.length > 0);
  if (ipv6Interfaces.length === 0) {
    checks.push({
      name: "ipv6_available",
      status: "warn",
      message: "No IPv6 address is advertised",
      detail:
        "Matter primarily uses IPv6 for communication. Some controllers may require it. Ensure IPv6 is enabled on your network.",
    });
  } else {
    const linkLocal = ipv6Interfaces.filter((i) =>
      i.ipv6.some((addr) => addr.startsWith("fe80")),
    );
    const ula = ipv6Interfaces.filter((i) =>
      i.ipv6.some((addr) => addr.startsWith("fd")),
    );
    checks.push({
      name: "ipv6_available",
      status: "pass",
      message: `IPv6 available on ${ipv6Interfaces.length} interface(s)`,
      detail:
        `Link-local: ${linkLocal.length > 0 ? "yes" : "no"}, ` +
        `ULA (fd::): ${ula.length > 0 ? "yes" : "no"}`,
    });
  }

  // Check 3: IPv4 on the same advertised interfaces
  const ipv4Interfaces = advertised.filter((i) => i.ipv4.length > 0);
  if (ipv4Interfaces.length === 0) {
    checks.push({
      name: "ipv4_available",
      status: "warn",
      message: "No IPv4 address is advertised",
      detail: "Some controllers use IPv4 for mDNS discovery.",
    });
  } else {
    checks.push({
      name: "ipv4_available",
      status: "pass",
      message: `IPv4 available on ${ipv4Interfaces.length} interface(s)`,
      detail: ipv4Interfaces
        .flatMap((i) => i.ipv4.map((addr) => `${i.name}: ${addr}`))
        .join(", "),
    });
  }

  // Check 4: Bound interface validation
  if (mdnsInterface) {
    const bound = interfaces.find((i) => i.name === mdnsInterface);
    if (!bound) {
      checks.push({
        name: "mdns_interface_binding",
        status: "fail",
        message: `Configured interface "${mdnsInterface}" not found`,
        detail: `Available interfaces: ${interfaces.map((i) => i.name).join(", ")}. Check the --mdns-network-interface option.`,
      });
    } else if (bound.internal) {
      checks.push({
        name: "mdns_interface_binding",
        status: "warn",
        message: `mDNS bound to internal/loopback interface "${mdnsInterface}"`,
        detail:
          "Controllers on the network cannot discover the bridge via loopback. Bind to an external interface.",
      });
    } else {
      checks.push({
        name: "mdns_interface_binding",
        status: "pass",
        message: `mDNS bound to "${mdnsInterface}"`,
        detail: `IPv4: ${bound.ipv4.join(", ") || "none"}, IPv6: ${bound.ipv6.join(", ") || "none"}`,
      });
    }
  } else {
    checks.push({
      name: "mdns_interface_binding",
      status: "pass",
      message: "mDNS bound to all interfaces (default)",
    });
  }

  // Check 5: IPv4 mDNS setting
  if (mdnsIpv4) {
    checks.push({
      name: "mdns_ipv4",
      status: "pass",
      message: "IPv4 mDNS enabled",
    });
  } else {
    checks.push({
      name: "mdns_ipv4",
      status: "warn",
      message: "IPv4 mDNS disabled (IPv6-only mode)",
      detail:
        "Some controllers (older Alexa, Google Home) may need IPv4 mDNS for discovery. Remove --mdns-disable-ipv4 (or the mdns_disable_ipv4 add-on option) to re-enable it.",
    });
  }

  // Check 6: port 80, on loopback and on the LAN address for containers
  const probeHosts = [
    "127.0.0.1",
    ...(mdnsInterface
      ? (interfaces.find((i) => i.name === mdnsInterface)?.ipv4 ?? [])
      : (external.find((i) => i.ipv4.length > 0)?.ipv4 ?? [])
    ).slice(0, 1),
  ].filter((h, i, all) => all.indexOf(h) === i);
  const taken = await Promise.all(probeHosts.map(isPort80Taken));
  const busy = probeHosts.filter((_, i) => taken[i]);
  if (busy.length > 0) {
    checks.push({
      name: "port_80_in_use",
      status: "warn",
      message: "Port 80 is in use on this host",
      detail:
        `Answering on ${busy.join(", ")}. That is fine on its own. Two users could only pair Alexa after freeing port 80 (#449, #478), nobody knows why yet. ` +
        "If Alexa won't pair, stop whatever holds it while pairing, then turn it back on.",
    });
  }

  // Check 7: the addresses and routes the startup log warns about
  const issues = findAdvertisingIssues({
    networkInterface: mdnsInterface,
    stripGlobalIpv6,
  });
  if (issues.dockerOnly) {
    checks.push({
      name: "host_networking",
      status: "warn",
      message: "HAMH seems to run without host networking",
      detail: `Only Docker network addresses are announced (${issues.dockerOnly}), controllers on the LAN cannot find those. Run the container with host networking (--network=host) or give it a macvlan address. If your LAN really uses 172.16.0.0/12, ignore this.`,
    });
  }
  if (issues.otbrRoute) {
    checks.push({
      name: "otbr_route",
      status: "info",
      message:
        "An OpenThread border router (OTBR) route for fc00::/7 is active on this host",
      detail:
        "It can send replies to controllers on another ULA VLAN into the Thread mesh, so devices show offline (#388). If your controllers are on another VLAN, add a more specific route on the host. The connectivity guide has the commands.",
    });
  }
  if (issues.globalIpv6) {
    checks.push({
      name: "global_ipv6",
      status: "info",
      message: "A global IPv6 address is announced",
      detail:
        "That is normal in many homes, if your devices work there is nothing to do. If they show No Response, turn on mdns_strip_global_ipv6 (add-on) or --mdns-strip-global-ipv6 (container).",
    });
  }

  return {
    timestamp: new Date().toISOString(),
    interfaces,
    checks,
    matterConfig: {
      boundInterface: mdnsInterface ?? null,
      ipv4Enabled: mdnsIpv4,
    },
  };
}
