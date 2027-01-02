# Troubleshooting for Network and Hub Connectivity Issues

If you're experiencing connectivity issues with your Matter Hub and voice assistants like Apple Home, Google Home, or
Alexa, follow this guide to address common problems.

:::tip Start with the built-in diagnostics

Open **Health & Diagnostics** in the HAMH web UI. The **Network Diagnostics** card lists every network interface, shows which one mDNS is bound to, and runs automated checks that flag the most common problems (for example a configured mDNS interface that does not exist) with a direct hint on what to change. It is the fastest way to see what your bridge is actually advertising before you touch any settings.

HAMH also logs the main mDNS warnings at startup, so the add-on log is a good second place to look. The **Controller Health** card on the same page shows each connected controller and whether its link has gone stale.

:::

## 1. Network Configuration and Firewall Settings

### IPv6

- Ensure **IPv6** is properly configured across your router, host, docker, and (if used) virtual machines. Misconfigured
  IPv6 settings can lead to connectivity issues.

:::warning ULA IPv6 required for VLAN setups

Matter requires IPv6 for device discovery and communication. There are two types of IPv6 addresses relevant here:

- **Link-local** (`fe80::/64`), Auto-assigned on every interface. **Cannot be routed across VLANs or subnets.** Only works when all devices are on the same Layer 2 segment.
- **ULA (Unique Local Address)** (`fd00::/8`), Routable across VLANs within your local network. This is what you need if your Home Assistant and IoT devices are on different VLANs.

If you run a VLAN setup (e.g. Home Assistant in a "Server" VLAN and IoT devices in an "IoT" VLAN), **you must configure ULA IPv6 addresses** on your router. Link-local alone will not work across VLANs.

**How to set up ULA on common routers:**

- **UniFi**: Settings → Networks → (your network) → IPv6 → Enable IPv6 with a `fd00::/48` prefix (Prefix Delegation from WAN is optional and not required for local operation)
- **pfSense / OPNsense**: Interfaces → (your VLAN) → IPv6 Configuration Type → "Track Interface" or "Static IPv6" with a `fd00::/64` prefix
- **Generic routers**: Enable IPv6 with a ULA prefix in your LAN/VLAN settings. Consult your router's documentation.

**Quick verification:**

```bash
# On your Home Assistant host, check for a ULA address (starts with fd):
ip -6 addr show | grep "fd"

# Ping a device on another VLAN using its ULA address:
ping6 fd10::30:xxxx:xxxx:xxxx:xxxx
```

If you only see `fe80::` addresses and no `fd` prefixes, ULA is not configured.

**After changing IPv6 settings** on your router or Home Assistant host, **reboot HAOS** (not just the add-on). The mDNS service reads network addresses at startup and Docker containers may not see interface changes until the host restarts.

HAMH now watches the interface addresses and re-announces with the current set when it changes, so a dynamic ISP IPv6 prefix change no longer leaves controllers stuck on a dead global address. On link-local-only LANs `mdns_strip_global_ipv6` stays the robust choice, since a stripped set never moves when the ISP prefix rotates.

See [Discussion #39](https://github.com/RiDDiX/home-assistant-matter-hub/discussions/39) for a detailed explanation of IPv6 behavior with Matter.

:::

### Firewall & VLAN

UDP, including mDNS, is typically not routed across segmented networks. To ensure proper functionality, UDP traffic must
flow freely between all network segments, and IPv6 must be fully operational across your network.

- Avoid VLAN configurations that may segment your network and isolate devices from each other. Ensure all devices,
  including your mobile device during the pairing process, are on the same network segment for seamless communication.
- If VLAN segmentation is unavoidable:
  - **Ports**: Verify that required ports (e.g., **5353, 5540, 5541** - TCP & UDP) are open and correctly routed.
  - **mDNS Forwarding**: Enable mDNS forwarding to allow communication between devices on different network segments.
  - **Firewall**: Ensure your firewall allows the necessary ports. Temporarily disable the firewall to determine if it
    is causing connectivity issues.

### IGMP Snooping

If not configured properly, IGMP Snooping may cause the suppression of mDNS messages. 
For this reason, it is recommended to disable it on networking devices such as switches and, if applicable, Hypervisors & Access Points.

## 2. Network Equipment Blocking mDNS/Multicast

Many routers, access points, and managed switches have features that **filter, throttle, or block multicast traffic by default**, which silently breaks Matter communication. This is one of the most common causes of intermittent "No Response" or connection drops.

> **💡 Community finding:** This was confirmed through systematic testing by [@omerfaruk-aran](https://github.com/omerfaruk-aran) in [#129](https://github.com/RiDDiX/home-assistant-matter-hub/issues/129). The issue was traced to a TP-Link Archer AX50 (in AP mode) blocking mDNS/Bonjour traffic over time, causing Apple Home to lose reachability while Alexa continued to work fine.

### Symptoms

- Devices show **"No Response"** in Apple Home after some time (minutes to hours)
- Other controllers (e.g., Alexa) **continue to work** during the failure
- The HAMH bridge UI remains online and shows "Running"
- Removing/rebooting a Home Hub (HomePod/Apple TV) temporarily fixes it
- Problem returns after idle periods

### What to Check

| Setting | Action | Why |
|---------|--------|-----|
| **IGMP Snooping** | Disable or allow mDNS groups (`224.0.0.251` / `ff02::fb`) | Can silently filter mDNS multicast |
| **Multicast Optimization** | Disable (also called "Airtime Fairness" or "Multicast to Unicast") | Converts multicast to unicast, breaking mDNS |
| **AP Isolation / Client Isolation** | Must be **disabled** | Prevents devices on the same network from communicating |
| **mDNS / Bonjour Forwarding** | Enable if available | Some enterprise APs require explicit mDNS forwarding |
| **DHCP Server on APs** | Disable on all devices except your main router | Multiple DHCP servers cause IP conflicts and routing issues |
| **Firmware** | Update to latest | Multicast handling is frequently improved in firmware updates |

### Known Affected Equipment

| Device | Issue | Fix |
|--------|-------|-----|
| **TP-Link Archer AX50** (AP mode) | mDNS traffic blocked/limited over time | Firmware update + disable DHCP on the AP ([#129](https://github.com/RiDDiX/home-assistant-matter-hub/issues/129)) |
| **Ubiquiti UniFi APs** | IGMP Snooping can filter mDNS | Disable IGMP Snooping or enable mDNS Reflector |
| **Managed Switches** (various) | Multicast filtering enabled by default | Allow mDNS multicast groups |
| **Mesh Wi-Fi systems** | Some implementations isolate multicast between nodes | Check for multicast/mDNS settings, consider wired backhaul |
| **Linksys Velop** (and other routers with "Express Forwarding") | Google Home on Android finds the bridge but never connects to port 5540 | Disable Express Forwarding ([#393](https://github.com/RiDDiX/home-assistant-matter-hub/issues/393), [#523](https://github.com/RiDDiX/home-assistant-matter-hub/issues/523)) |

### mDNS Network Interface Binding

On a host with several network interfaces, Matter advertises its operational records on **all** of them, and each interface answers with its own addresses only. A controller can still be handed an address on its own network that it cannot use and show devices as **"No Response"** (Apple Home) or **"Offline"** (Google Home), even though pairing succeeded. With Google Home this often looks like the device being found during setup but failing at "connecting to device". A power outage or reboot can trigger it by reshuffling interfaces or addresses.

The address that commonly causes this:

- A **global IPv6 address** (`2000::/3`) on your LAN NIC that a controller cannot reach back on the local network.

Docker bridges like `docker0`, `hassio`, or `veth*` and Thread interfaces like `wpan0` or `otbr*` do not cause this on their own: their addresses are only announced on those interfaces, so a controller on the LAN only sees them when an mDNS reflector or a bridged network repeats them. With the Thread Border Router the known problem is a kernel route instead, see [OTBR route trap across ULA VLANs](#otbr-route-trap-across-ula-vlans).

HAMH warns about the global IPv6 and OTBR cases in the startup log, and about a container that only has Docker addresses (no host networking). To limit which interfaces HAMH announces on, bind mDNS to your real LAN interface yourself (**not** a Docker or Thread one):

- **HA OS add-on:** set the `mdns_network_interface` option to the LAN NIC (e.g. `end0`, `eth0`, `enp0s3`), not `docker0`, `hassio`, `veth*`, or `wpan0`.
- **Plain container:** pass `--mdns-network-interface eth1` (your LAN NIC on `192.168.x`), not the Docker bridge (e.g. `eth0` on `172.16.x`), or run the container with `--network=host` (recommended for Matter).

If your LAN interface also carries a global IPv6 that controllers cannot reach, drop it from what mDNS advertises with `mdns_strip_global_ipv6` (add-on, both channels) or `--mdns-strip-global-ipv6` (container). This drops the global IPv6 addresses and keeps the link-local and ULA ones (when an interface has neither, nothing is dropped); the IPv4 address and the rest of the advertisement stay unchanged. It does **not** remove a Thread `fd::` address, since that is a ULA.

If the advertised IPv4 address is unroutable (for example podman without host networking behind an avahi reflector), force controllers onto IPv6 with `mdns_disable_ipv4` (add-on) or `--mdns-disable-ipv4` (container). This stops mDNS advertising IPv4 so only IPv6 is used. Only reach for it when IPv4 is the problem: an IPv6-only advertisement leaves controllers without IPv6 connectivity (some older Alexa or Google Home hubs) unable to discover the bridge.

Check names and addresses with `ip addr`, or read them straight from the Network Diagnostics card. After changing the interface on an add-on, **reboot HAOS** (not just the add-on) so mDNS re-reads addresses, then re-commission the bridge in your controller.

### OTBR route trap across ULA VLANs

Running the Thread Border Router (OTBR) add-on next to HAMH can need a fix that interface binding does not give. The bridge works until OTBR starts, then goes offline on any controller that sits on a different ULA VLAN. Pinning `mdns_network_interface` to the LAN NIC does not solve it: pairing still ends in `peer-unresponsive` and the request only travels one way.

The cause is a kernel route the OTBR agent injects on the host: an external route for `fc00::/7` via `wpan0` (visible in the OTBR log as it adds an external route `fc00::/7` in kernel). `fc00::/7` covers **every** `fd::` ULA network and is more specific than the `::/0` default, so return packets to a controller on another ULA VLAN (e.g. `fd30::/64`) get routed into the Thread mesh and dropped. The pairing request arrives, the reply never does, and the controller times out.

Add a more specific static route on the HA host so LAN-bound ULA traffic bypasses the `/7` trap, one route per remote ULA VLAN that hosts a controller:

```bash
# Adjust connection name, interface, VLAN prefix and gateway per setup.
# The gateway is your router's link-local address on the HA LAN interface:
nmcli connection modify "Supervisor enp0s18" +ipv6.routes "fd30::/64 fe80::1"
nmcli connection up "Supervisor enp0s18"
```

Verify the LAN route wins over `wpan0`:

```bash
# Must show the LAN interface, not wpan0:
ip -6 route get fd30::30:xxxx:xxxx:xxxx:xxxx
```

See [Discussion #388](https://github.com/RiDDiX/home-assistant-matter-hub/discussions/388) for the full trace.

### A controller reconnects but never confirms the answer

The voice assistant says that the devices do not respond, the Health Dashboard shows the bridge without a session, and every attempt of the controller ends like this in the log. The two lines in the middle only show with **Protocol Log Level** set to `debug` (`HAMH_PROTOCOL_LOG_LEVEL` in Docker):

```text
CaseServer      Pairing request « udp://192.168.1.50:5541
MessageChannel  Message » for: SC/Sigma2Resume ... retrans#: 1
MessageExchange Message « for: SC/Sigma1 ... dup
CaseServer      Error establishing CASE session: [peer-ack-missing] Peer did not acknowledge our message (timed out after 46.6s)
```

The request of the controller reaches HAMH. HAMH answers with `Sigma2Resume` (or `Sigma2`) and repeats the answer four times, but nothing comes back. The `Sigma1 ... dup` lines are the controller repeating its request, so it has not processed any of the answers. The log cannot tell whether they got lost on the way or inside the controller. A controller that gets the answer and refuses it looks different: the attempt ends right away and the log names a status, for example `InvalidParam`.

The port in the `Pairing request` line is the one of the controller, not the one of the bridge. **Fast Session Recovery**, **Wedge Watchdog** and **Auto Force Sync** do not help here, they only work on connected controllers.

Check this while it happens:

1. **Is the same controller connected to another bridge?** If you have more than one bridge, compare the IP address in the `Pairing request` line with the controllers on the Health Dashboard. If another bridge lists this address with subscriptions, answers from this host do reach the controller, and only the connection to this one bridge is stuck. If no bridge lists it, probably nothing from this host gets through to the controller. An Echo can use its IPv4 address for one bridge and its IPv6 address for another.
2. **Change the port of the bridge** in the bridge settings to a free one, for example `5550`. The pairing stays. If the controller is back a few minutes later and a plain restart did not help before, the traffic of the old port was blocked somewhere. This is for a bridge that is already paired. To pair with Alexa, use [port 5540](#alexa).
3. **Check what sits between the host and the controller**: the firewall of the host and the router, client isolation on the access point, and with a Thread Border Router on the same host the [OTBR route](#otbr-route-trap-across-ula-vlans). Restart the controller and the access point once.
4. **Capture on the access point or the router**, close to the controller. A capture on the HAMH host only shows that the answers leave the host.

Until it is solved, leave **Session Rotation Max Age** empty on this bridge. Every rotation makes the controller connect again. Pairing the bridge again can help for a while, but it does not remove the cause ([#609](https://github.com/RiDDiX/home-assistant-matter-hub/issues/609)).

### Network Topology Best Practices

- **Keep the path simple**: Avoid placing access points or managed switches between your Matter bridge (Home Assistant) and your Home Hub (HomePod/Apple TV)
- **Use wired connections** where possible for Home Hubs and the Home Assistant host
- **Same subnet**: All Matter devices, controllers, and the bridge **must** be on the same Layer 2 network / subnet
- **IPv6 enabled**: Matter requires IPv6, do not disable it. For VLAN setups, configure **ULA addresses** (`fd00::/8`), not just link-local (`fe80::`). See [IPv6 section](#ipv6) above.

## 3. Ecosystem and Device Compatibility / Requirements

### Apple Home

- **Home Hub Required**: Apple Home requires a **HomePod** (mini) or **Apple TV** as a Home Hub to maintain persistent Matter connections. Without a hub, the iPhone only maintains the connection while the Home app is active.
- **"No Response" after adding a Home Hub**: If devices become unresponsive after adding a HomePod or Apple TV, this is almost always a network issue, see [Section 2](#2-network-equipment-blocking-mdnsmulticast) above.
- **"Updating" status for Robot Vacuums**: Apple Home requires robot vacuums to be exposed as standalone devices, not bridged. Enable **Server Mode**, see [Robot Vacuum Documentation](../devices/robot-vacuum.md).
- **Phone reboot as a quick fix**: If Apple Home shows "No Response" but Alexa works fine, rebooting your iPhone/iPad can force Apple Home to re-establish subscriptions as a temporary workaround.
- **Apple TV vs. HomePod mini**: Apple TV (4K) generally handles larger bridges better than HomePod mini due to more CPU/RAM. If you have many devices, prefer Apple TV as your primary Home Hub.

### Alexa

- **Port 5540**: Alexa reliably completes pairing only with a bridge on port `5540`. On another port the pairing usually rolls back about 20 seconds after AddNOC, see [#401](https://github.com/RiDDiX/home-assistant-matter-hub/issues/401); a few setups paired on `5541` or `5542` anyway, so treat the port as the first thing to check, not a guarantee. Keep the bridge Alexa pairs with on `5540`.
- **Alexa finds the bridge but never connects**: the Alexa app sits at "Looking for your device" while the bridge log shows no pairing attempt at all. In [#478](https://github.com/RiDDiX/home-assistant-matter-hub/issues/478) one setup had a firewall rule blocking UDP `5540`. Check the firewall for UDP `5540` first, then try the 11-digit manual code shown on the bridge page. If the bridge log never shows `PaseServer Received pairing request` while the app is at "Looking for your device", the Echo did not reach the bridge. Accept the "not Matter certified" prompt when it appears. Some Echo models stop about 80 seconds after that prompt, see [Controllers that only pair with CSA certified products](#controllers-that-only-pair-with-csa-certified-products).
- **The bridge answers but the controller never connects**: the controller's mDNS queries for `_matterc._udp` arrive at the host and the bridge answers them, yet no pairing follows. The bridge sends its answers as multicast. A capture on the bridge host shows the queries coming in and the answers leaving, so it only proves the direction from the controller to the host, not that the answers arrive at the controller. To check the other direction, open the pairing window and run an mDNS browser on a phone or laptop on the same Wi-Fi network (SSID/VLAN) as the controller. The bridge's `_matterc._udp` entry must show up there. If it does not, look at what sits between the host and that Wi-Fi: client or guest isolation on the access point, multicast or broadcast filtering on the access point or switch, and the virtual bridge of the hypervisor when HAMH runs in a VM. If the entry shows up on Wi-Fi and the controller still never connects, the bridge side is done, and the `PaseServer Received pairing request` check above still applies.
- **Devices stop responding and the log shows `peer-ack-missing`**: the Echo connects to the bridge again but never confirms the answer, see [A controller reconnects but never confirms the answer](#a-controller-reconnects-but-never-confirms-the-answer).
- **Something else on port 80**: two users could only pair Alexa after freeing port 80 on the Home Assistant host, one had moved the HA UI to `80`, the other had Emulated Hue on it ([#449](https://github.com/RiDDiX/home-assistant-matter-hub/issues/449), [#478](https://github.com/RiDDiX/home-assistant-matter-hub/issues/478)). Nobody knows why yet, so it's something to try, not a rule. Check with `ss -tlnp | grep ':80 '`, the Health Dashboard's network check shows it too. Stop whatever holds port 80 while pairing, then turn it back on.
- **Stale device records**: Alexa keys its records on the Matter unique ID, so a device can keep an old name, room or type after you rebuilt the bridge. Delete it in the Alexa app, set **Unique ID Suffix** in the bridge settings (any short text), restart the whole app (add-on), a bridge restart is not enough, and run discovery again; every bridged device on that bridge then gets a fresh identity (standard bridge mode only, a standalone device in server mode keeps its id) ([#385](https://github.com/RiDDiX/home-assistant-matter-hub/issues/385)). For many stale entries use the [bulk delete guide](./alexa-bulk-delete-devices.md).
- **GS014 after switching off server mode**: in server mode Alexa knows the bridge node itself as the device, and the suffix never touches the bridge node's id. After a switch to standard bridge mode Alexa can refuse every re-pair with GS014 right after commissioning, the Echo never reads or subscribes. Delete the device in the Alexa app, factory-reset the bridge in HAMH and pair again; since v2.0.60 (v2.1.0-alpha.949) a factory reset gives the bridge node a new id. On older versions delete the bridge and create a new one ([#530](https://github.com/RiDDiX/home-assistant-matter-hub/issues/530)).
- **IPv6 Address Type (GUA vs ULA)**: Alexa requires a locally reachable IPv6 address. If your Home Assistant host has both a **GUA** (Global Unicast, `2000::/3`, starting with `2` or `3`) and a **ULA** (`fc00::/7`, starting with `fc` or `fd`) IPv6 address, mDNS advertises the GUA as well, which Alexa may not reach on the local network. Set `mdns_strip_global_ipv6` (add-on) or `--mdns-strip-global-ipv6` (container) so only the link-local and ULA addresses are advertised, then restart the add-on. See [#283](https://github.com/RiDDiX/home-assistant-matter-hub/issues/283).
- **One Echo keeps causing trouble**: older Echos struggle with bridges of more than about 10 to 20 devices, they drop their subscription about every 30 minutes and can make Alexa re-create every device ([#543](https://github.com/RiDDiX/home-assistant-matter-hub/issues/543)). If newer Echos are in the same home, you can let the bridges ignore the old one. This is a workaround on the bridge side, not a fix: the bridges simply stop serving that controller. On the Health Dashboard, each controller of a fabric is listed with its node id and IP address. The block button next to it asks for an optional name, warns when it is the last controller of its fabric that is not ignored, and then closes the controller's sessions on every bridge, so it can neither subscribe nor send commands. The bridge drops the sessions silently, like a firewall. The ignored Echo keeps retrying, and the Alexa app may show devices as offline while it goes through that Echo. The other Echos keep working and Alexa can send its commands through them. Ignoring an Echo does not stop Alexa from re-adding devices. The controller stays listed as "Ignored", and "Stop ignoring" lets it back in. One exception: while a bridge is being paired into a fabric and for 10 minutes after pairing completes, every ignored controller of that fabric is let through on that bridge, so the commissioner can read the devices ([#565](https://github.com/RiDDiX/home-assistant-matter-hub/issues/565)).
- **Device Limitations**: Alexa cannot pair with a bridge if too many devices (around 80-100) are already attached.
  Remove unused devices to resolve this limitation.
- **Amazon Device Requirement**: Ensure at least one Amazon device supporting Matter is connected. Third-party
  Alexa-enabled devices (e.g. like Sonos) are insufficient for pairing with Matter devices.

### Google Home

- **Matter Hub Requirements**: Google Home requires a dedicated Matter hub, such as a **Google Nest** or
  **Google Mini**, for Matter integration.
- **Offline Devices**: If Google Home displays devices as "offline":
  - Check that a compatible Google Home device (e.g., Google Home Mini) is connected to your local network.
  - Verify that **IPv6** is correctly set up; issues with IPv6 can lead to offline device indications.
- **Certified Matter Device**: Google Home may reject uncertified Matter devices.
  Follow [this guide](https://github.com/project-chip/matter.js/blob/main/docs/ECOSYSTEMS.md#google-home-ecosystem) to
  register your hub properly with Google Home.

### Controllers that only pair with CSA certified products

Some controllers verify the device attestation against the production Matter trust store and refuse anything else. HAMH cannot pass that check, and no bridge setting changes it.

Every Matter device presents three credentials during pairing: a Device Attestation Certificate (DAC), the Product Attestation Intermediate that signed it, and a Certification Declaration. On a certified product the DAC chains up to a Product Attestation Authority the vendor operates and that is listed in the Distributed Compliance Ledger, and the Certification Declaration is signed by the CSA once the product passes certification. HAMH is a software bridge, it has no CSA certification and no allocated vendor id, so matter.js generates development credentials instead: test vendor `0xFFF1`, product `0x8000`, a chain rooted in the public "Matter Test PAA", and a Certification Declaration of type "test". Apple Home, Google Home and SmartThings are known to accept those, and so do most Echo devices after a "not Matter certified" prompt. Some Echo models and firmware versions show the prompt and then stop about 80 seconds later with GS014 in the app ([#449](https://github.com/RiDDiX/home-assistant-matter-hub/issues/449), seen with other bridges too); nothing on the bridge side changes that. A controller with a certified-only policy does not accept them at all.

You can recognise it in the log. The controller reads the certificate chain, asks for the attestation, and then stops without ever sending `CSRRequest`:

```text
Invoke « 0.operationalCredentials.certificateChainRequest certificateType: 2
Invoke « 0.operationalCredentials.certificateChainRequest certificateType: 1
Invoke « 0.operationalCredentials.attestationRequest attestationNonce: ...
Invoke « 0.generalCommissioning.armFailSafe expiryLengthSeconds: 0 breadcrumb: 0
```

`armFailSafe` with `expiryLengthSeconds: 0` is the controller cancelling. Since v2.0.57 HAMH also writes a plain warning when this happens, so you do not have to read the protocol trace. Up to v2.1.0 the warning shows up 30 seconds after the attestation step. Since v2.1.1 HAMH writes it at once when the controller cancels with `armFailSafe` like this, and after 30 seconds if the controller just goes quiet. Search the log for `stopped after the attestation step`, or for `No CSRRequest arrived` up to v2.1.0.

Known cases: the **Philips Ambiscape** feature on Ambilight TVs ([#465](https://github.com/RiDDiX/home-assistant-matter-hub/issues/465), [#575](https://github.com/RiDDiX/home-assistant-matter-hub/issues/575) with a 55PQS8501/12), which only lists CSA certified bulbs and hubs as compatible. There is no workaround. Pair the TV with real Matter hardware, for example a Hue bridge, and control the rest through Home Assistant.

Suspected case: **UniFi Network** 11.1.61 on a UCG-Fiber ([#593](https://github.com/RiDDiX/home-assistant-matter-hub/issues/593)). The log shows the same sequence, while UniFi says "The device didn't accept the pairing code". That message is misleading: the log shows that the code was accepted and that setup stops at the attestation. This is one report, and the reason is not confirmed on the UniFi side. Google Home kept working on the same bridge.

### Duplicate / ghost mDNS records after re-pairing

If you see two `_matter._tcp` instances with the same fabric prefix and one of them fails to resolve, a controller or network cache is still holding a record from an earlier pairing. The bridge is not announcing it, so restarting HAMH will not clear it. Check the **Fabrics** card on the bridge page first: if it really shows 2 fabrics, factory-reset the bridge instead.

To clear a stale record: remove the bridge from the controller, factory-reset the bridge in HAMH, reboot the controller hub (Nest, Apple TV, Echo) and the HA host, then re-pair. An unclean shutdown (power loss, hard kill) skips the mDNS goodbye, so old records linger until their TTL expires.

## 4. Additional Troubleshooting Tips

- **Logs**: Review logs for specific error messages to identify and resolve configuration issues.
- **Consult Resources**: Refer to
  the [Troubleshooting Guide](https://github.com/project-chip/matter.js/blob/main/docs/TROUBLESHOOTING.md)
  and [Known Issues](https://github.com/project-chip/matter.js/blob/main/docs/KNOWN_ISSUES.md) of the matter.js project.

### Automatic recovery

HAMH restarts bridges that failed to start on its own. Only failed bridges are touched, running bridges are never interrupted. Recovery runs on a timer and again right after Home Assistant reconnects, so a short HA outage does not leave a bridge stuck. Turn it off or change the interval under **Settings → Auto recovery**; recent attempts are listed in the Health Dashboard.

### Clean shutdown

On stop or restart, HAMH closes its Matter sessions before exiting, so each controller drops the old session right away instead of holding a stale one. This avoids a controller showing the bridge as unresponsive for a while after a restart.
