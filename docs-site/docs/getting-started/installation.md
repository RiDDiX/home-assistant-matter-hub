# Installation

This application can be installed in different ways:

1. Home-Assistant AddOn for Home Assistant OS (preferred)
2. Manual Deployment
   1. Ready to use Docker Image
   2. Manual installation using `npm`
   3. Configuration options

> [!WARNING]
> In order to successfully use this application, you need to ensure IPv6 is enabled properly.
> In addition, the matter protocol is relying on mDNS and UDP. If you are using VLANs you need
> to make sure that UDP (especially mDNS) packages are routed properly.
>
> If you are facing issues, make sure to look at the [troubleshooting guide](../guides/connectivity-issues.md).

## 1. Native Home-Assistant AddOn

> [!WARNING]
> Home Assistant AddOns can only be used with Home Assistant OS.

Simply add the following GitHub Repository URL to your Home Assistant AddOn Store.

> https://github.com/riddix/home-assistant-addons

1. Open the UI of your Home Assistant instance
2. Go to `Settings` -> `Add-Ons` -> `Add-On Store`
3. Click the three dots in the top-right corner and select `Repositories`
4. Paste the repository URL into the text-field and click "Add"
5. Refresh your Add-On Store and Install the Add-On
6. You can configure the log level in the AddOn configuration page
7. Click "Start" to start the addon
8. Follow the [Bridge configuration guide](./bridge-configuration.md)

## 2. Manual Deployment

### 2.1 Docker Image

> [!WARNING]
> Make sure your docker installation has IPv6 enabled, too.
> See [this guide](https://fariszr.com/docker-ipv6-setup-with-propagation/) for more information.

This repository builds a docker image for every release. You can simply run it by using `docker-compose`:

```yaml
services:
  matter-hub:
    image: ghcr.io/riddix/home-assistant-matter-hub:latest
    restart: unless-stopped
    network_mode: host
    environment: # more options can be found in the configuration section
      - HAMH_HOME_ASSISTANT_URL=http://192.168.178.123:8123/
      - HAMH_HOME_ASSISTANT_ACCESS_TOKEN=ey...ZI
      - HAMH_LOG_LEVEL=info
      - HAMH_HTTP_PORT=8482
    volumes:
      - $PWD/home-assistant-matter-hub:/data
```

Having that you can simply run `docker compose up -d` to start the container.

For the docker image, data is stored in `/data`, so you can mount a volume there for persistence.

Alternatively, you can also run the container as follows:

```bash
docker run -d \
  -e HAMH_HOME_ASSISTANT_URL="http://192.168.178.123:8123/" \
  -e HAMH_HOME_ASSISTANT_ACCESS_TOKEN="eyJ.....dlc" \
  -e HAMH_LOG_LEVEL="info" \
  -e HAMH_HTTP_PORT=8482 \
  -e HAMH_HTTP_AUTH_USERNAME="admin" \
  -e HAMH_HTTP_AUTH_PASSWORD="change-me" \
  -v "$PWD/home-assistant-matter-hub:/data" \
  --network=host \
  ghcr.io/riddix/home-assistant-matter-hub:latest
```

See 2.3 for more configuration options.

Now you can go ahead and follow the [bridge configuration guide](./bridge-configuration.md).

### 2.2 Manual installation using `npm`

If you want to install this application by hand, you simply need to run

```bash
npm install -g @riddix/hamh
```

To start the application, run

```bash
home-assistant-matter-hub start \
  --home-assistant-url="http://192.168.178.123:8123/" \
  --home-assistant-access-token="eyJ.....dlc" \
  --log-level=info \
  --http-port=8482
```

The application will store its data in `$HOME/.home-assistant-matter-hub`. You can configure the storage path by
using the `--storage-location=/path/to/storage` option or `HAMH_STORAGE_LOCATION` environment variable.

See 2.3 for more configuration options.

Now you can go ahead and follow the [bridge configuration guide](./bridge-configuration.md).

### 2.3 Configuration options

General app configuration is done using the command line interface or environment variables. The following parameters
are available:

```
home-assistant-matter-hub start

start the application

Options:
  --help                         Show help                                                                                         [boolean]
  --config                       Provide the path to a configuration JSON file, which can include all the other command options. You can use
                                  kebabcase ("log-level") or camelcase ("logLevel").
  --log-level                             [string] [choices: "silly", "debug", "info", "notice", "warn", "error", "fatal"] [default: "info"]
  --protocol-log-level           Log level for matter.js MessageChannel/MessageExchange facilities. These emit per-packet payloads at debug.
                                 Only lower it if you're debugging matter.js.
                                          [string] [choices: "silly", "debug", "info", "notice", "warn", "error", "fatal"] [default: "info"]
  --disable-log-colors                                                                                            [boolean] [default: false]
  --json-logs                    Output logs in JSON format for structured logging (useful for log aggregation systems)
                                                                                                                  [boolean] [default: false]
  --storage-location             Path to a directory where the application should store its data. Defaults to $HOME/.home-assistant-matter-h
                                 ub                                                                                                 [string]
  --http-port, --web-port        Port used by the web application. 'http-port' is recommended, 'web-port' is deprecated and will be removed
                                 in the future.                                                                     [number] [default: 8482]
  --http-auth-username           Username for HTTP basic authentication                                                             [string]
  --http-auth-password           Password for HTTP basic authentication                                                             [string]
  --http-ip-whitelist            Only allow the specified IPv4, IPv6 or CIDR. You can specify this option multiple times. An ENV variable
                                 takes a comma-separated list. Defaults to allow every IP address.                                   [array]
  --http-allowed-hosts           Extra host names the web UI may be reached by, '*.example.com' matches subdomains. IP addresses, localhost,
                                 single-label names and .local, .localhost, .home.arpa, .lan, .internal and .fritz.box names are always
                                 allowed. You can specify this option multiple times. An ENV variable takes a comma-separated list.  [array]
  --http-base-path               Base path for the web interface and API when served behind a reverse proxy under a subfolder (e.g.
                                 /matter). Defaults to /                                                                            [string]
  --mdns-disable-ipv4            Disable IPv4 for mDNS, so only IPv6 will be used                                 [boolean] [default: false]
  --mdns-network-interface       Limit mDNS to this network interface                                                               [string]
  --mdns-strip-global-ipv6       Drop global IPv6 (GUA) from mDNS so controllers use a locally reachable address (#361)
                                                                                                                  [boolean] [default: false]
  --home-assistant-url           The HTTP-URL of your Home Assistant URL                                                 [string] [required]
  --home-assistant-access-token  A long-lived access token for your Home Assistant Instance                              [string] [required]
  --home-assistant-refresh-interval
                                 The refresh rate (in seconds, 10 to 86400) to detect new devices & entities or their configurations
                                                                                                                      [number] [default: 60]
  --ha-message-timeout           Timeout in milliseconds for individual Home Assistant WebSocket requests (registry fetches, action calls).
                                 Raise this if you see 'HA message ... timed out' warnings on a large or slow HA instance.
                                                                                                                   [number] [default: 60000]
```

`--http-auth-username` and `--http-auth-password` go together. Since v2.1.0 the app stops at start with an error if only one of them is set. Older versions start without a login in that case.

Since v2.1.0-alpha.1002, remote web access to standalone and Docker installs requires a login. Set `HAMH_HTTP_AUTH_USERNAME` and `HAMH_HTTP_AUTH_PASSWORD` before starting the app, or set a login in Settings by opening `http://localhost:8482` on the machine running HAMH. Usernames cannot contain a colon. Home Assistant ingress uses your Home Assistant login and skips the HAMH login, since v2.1.2 and v2.2.0-alpha.1037 also one set in Settings.

Without a login, other devices get a `403` and the log shows a warning at start. Addresses listed in `--http-ip-whitelist` get in without a login, see [Login handled by the proxy](../guides/reverse-proxy.md#login-handled-by-the-proxy). A login can only be removed in Settings from a device that still gets in afterwards.

If a login set in Settings locks you out: with the Home Assistant add-on, update to v2.1.2 (Stable) or v2.2.0-alpha.1037 (Alpha) or later, open HAMH from the Home Assistant sidebar and change or remove the login in Settings. With Docker or standalone, set `HAMH_HTTP_AUTH_USERNAME` and `HAMH_HTTP_AUTH_PASSWORD`, which replace the stored login, or stop HAMH, delete `app/settings.data` in the storage directory (`/data` in Docker) and start it again. That file also holds the backup, auto recovery and ignored controller settings, which go back to their defaults.

Each of those configuration options can be configured via environment variables, too. Simply prefix them with `HAMH_`
and write them in capslock with underscores (e.g. `HAMH_MDNS_NETWORK_INTERFACE`).

`HAMH_CONFIG` points at the JSON configuration file. Its keys are the option names in camelcase or kebabcase, lists are
JSON arrays, e.g. `{"httpIpWhitelist": ["192.168.1.0/24"]}`.

Recreating a container on `:latest` pulls a new version. Since v2.1.0 remote access without a login needs
`HAMH_HTTP_AUTH_*` or a whitelist, otherwise the log shows `Configure HTTP authentication to access HAMH remotely` and
remote clients get a `403`. Pin a version tag to update on your own schedule.

**Those configuration options are not needed for the Home Assistant Addon Installation type.**
