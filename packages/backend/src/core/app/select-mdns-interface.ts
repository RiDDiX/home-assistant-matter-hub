// Classifies the host interfaces so HAMH can warn about addresses controllers
// cannot reach; it never decides binding on its own. matter.js answers each
// interface with that interface's addresses only.

export interface MdnsInterfaceAddrs {
  readonly name: string;
  readonly ipv4: readonly string[];
  readonly ipv6: readonly string[];
}

export interface MdnsInterfaceChoice {
  // LAN candidates: external interfaces that are not Docker, Thread or a VPN
  // tunnel by name; with more than one, those on a Docker IPv4 range drop out
  // (#482). Falls back to every external interface when nothing else is left.
  readonly candidates: readonly MdnsInterfaceAddrs[];
  // True when a LAN candidate carries a global IPv6 that mDNS would advertise
  // but a controller may not reach on the LAN (#361). matter.js answers each
  // interface with its own addresses, so Docker, tunnel and Thread links do
  // not count.
  readonly hasGlobalIpv6: boolean;
}

type RawInterfaces = Record<
  string,
  | ReadonlyArray<{ family: string; address: string; internal: boolean }>
  | undefined
>;

// docker0/hassio/veth*/cni* are container-internal. br-* is intentionally NOT
// here: br-lan and friends are common real LAN bridge names.
export const DOCKER_NAME = /^(docker\d*|hassio|veth|cni)/;

// wpan0/otbr* are OpenThread border-router interfaces. Their mesh-local fd::
// ULA is not routable off the host, so mDNS must not advertise it (#388).
const THREAD_NAME = /^(wpan|otbr)/;

// VPN tunnels carry no LAN multicast, so they are never the LAN interface. Left
// in, a tunnel beside a 172.x LAN NIC would count as the LAN.
const TUNNEL_NAME = /^(tailscale|wg|tun|utun|zt)/;

// 172.16.0.0/12 is the default Docker bridge range.
export function inDockerRange(ipv4: string): boolean {
  const parts = ipv4.split(".");
  const second = Number(parts[1]);
  return parts[0] === "172" && second >= 16 && second <= 31;
}

function isLinkLocal(family: string, address: string): boolean {
  if (family === "IPv4") return address.startsWith("169.254.");
  return address.toLowerCase().startsWith("fe80");
}

// fe80::/10 link-local and fc00::/7 ULA IPv6 are reachable on the local link. A
// global IPv6 advertised over mDNS can point a controller at an address it
// cannot reach back on the LAN (#361).
export function isLinkLocalOrUla(address: string): boolean {
  const a = address.toLowerCase();
  return /^fe[89ab]/.test(a) || /^f[cd]/.test(a);
}

// "eth0 (192.168.5.161)", so the reader can match it with what they know
export function describeInterface(i: MdnsInterfaceAddrs): string {
  return `${i.name} (${i.ipv4[0] ?? i.ipv6[0] ?? "?"})`;
}

export function selectMdnsInterface(raw: RawInterfaces): MdnsInterfaceChoice {
  const external: MdnsInterfaceAddrs[] = [];
  for (const [name, addrs] of Object.entries(raw)) {
    if (!addrs) continue;
    const usable = addrs.filter((a) => !a.internal);
    if (usable.length === 0) continue;
    const ipv4 = usable
      .filter((a) => a.family === "IPv4")
      .map((a) => a.address);
    const ipv6 = usable
      .filter((a) => a.family === "IPv6")
      .map((a) => a.address);
    const routable = usable.some((a) => !isLinkLocal(a.family, a.address));
    if (!routable) continue;
    external.push({ name, ipv4, ipv6 });
  }
  const lan = external.filter(
    (i) =>
      !DOCKER_NAME.test(i.name) &&
      !THREAD_NAME.test(i.name) &&
      !TUNNEL_NAME.test(i.name),
  );
  // a compose bridge is named br-<hash> like a real LAN bridge, its 172.x
  // address gives it away once there is another candidate (#482)
  const offDockerRange = lan.filter((i) => !i.ipv4.some(inDockerRange));
  const candidates =
    lan.length > 1 && offDockerRange.length > 0
      ? offDockerRange
      : lan.length > 0
        ? lan
        : external;
  const hasGlobalIpv6 = candidates.some((i) =>
    i.ipv6.some((a) => !isLinkLocalOrUla(a)),
  );
  return { candidates, hasGlobalIpv6 };
}

// /proc/net/ipv6_route columns: dest, prefix length, src, src prefix length,
// next hop, metric, refcount, use, flags, device. OTBR can add fc00::/7 via
// wpan0, which pulls replies to other ULA VLANs into the mesh (#388).
export function hasOtbrUlaRoute(ipv6Route: string): boolean {
  return ipv6Route.split("\n").some((line) => {
    const col = line.trim().split(/\s+/);
    return (
      col[0] === "fc000000000000000000000000000000" &&
      col[1] === "07" &&
      THREAD_NAME.test(col[9] ?? "")
    );
  });
}
