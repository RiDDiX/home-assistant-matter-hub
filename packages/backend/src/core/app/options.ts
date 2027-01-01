import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { VendorId } from "@matter/main";
import type { ArgumentsCamelCase } from "yargs";
import type { WebApiProps } from "../../api/web-api.js";
import type { StartOptions } from "../../commands/start/start-options.js";
import type { BridgeServiceProps } from "../../services/bridges/bridge-service.js";
import type { HomeAssistantClientProps } from "../../services/home-assistant/home-assistant-client.js";
import { HA_MESSAGE_TIMEOUT_MS } from "../../utils/send-ha-message.js";
import type { LoggerServiceProps } from "./logger.js";
import type { MdnsOptions } from "./mdns.js";
import type { StorageOptions } from "./storage.js";

function resolveAppVersion(): string {
  const require = createRequire(import.meta.url);
  // The relative path is the package root next to dist/backend/cli.js, which
  // also works for the npm package published as @riddix/hamh.
  for (const id of [
    "../../package.json",
    "home-assistant-matter-hub/package.json",
  ]) {
    try {
      const pkg = require(id) as { version?: string };
      if (pkg.version && pkg.version !== "0.0.0") {
        return pkg.version;
      }
    } catch {
      // ignore, try the next one
    }
  }
  if (process.env.APP_VERSION) {
    return process.env.APP_VERSION;
  }
  return "0.0.0-dev";
}

export type OptionsProps = ArgumentsCamelCase<StartOptions> & {
  webUiDist: string | undefined;
};

export class Options {
  constructor(private readonly startOptions: OptionsProps) {
    // one of the two alone would start the web UI without any login
    if (!startOptions.httpAuthUsername !== !startOptions.httpAuthPassword) {
      throw new Error(
        "HTTP authentication needs both http-auth-username and http-auth-password (HAMH_HTTP_AUTH_USERNAME and HAMH_HTTP_AUTH_PASSWORD), but only one of them is set. Set both to require a login, or neither to run without one.",
      );
    }
    if (startOptions.httpAuthUsername?.includes(":")) {
      throw new Error(
        "The HTTP authentication username cannot contain a colon",
      );
    }
  }

  get mdns(): MdnsOptions {
    return {
      ipv4: !this.startOptions.mdnsDisableIpv4,
      networkInterface: notEmpty(this.startOptions.mdnsNetworkInterface),
      stripGlobalIpv6: this.startOptions.mdnsStripGlobalIpv6 ?? false,
    };
  }

  get logging(): LoggerServiceProps {
    return {
      level: this.startOptions.logLevel,
      protocolLevel: this.startOptions.protocolLogLevel,
      disableColors: this.startOptions.disableLogColors ?? false,
      jsonOutput: this.startOptions.jsonLogs ?? false,
    };
  }

  get storage(): StorageOptions {
    return {
      location: notEmpty(this.startOptions.storageLocation),
    };
  }

  get homeAssistant(): HomeAssistantClientProps {
    const timeout = this.startOptions.haMessageTimeout;
    return {
      url: this.startOptions.homeAssistantUrl,
      accessToken: this.startOptions.homeAssistantAccessToken,
      refreshInterval: this.startOptions.homeAssistantRefreshInterval,
      messageTimeoutMs:
        Number.isFinite(timeout) && timeout >= 1000
          ? timeout
          : HA_MESSAGE_TIMEOUT_MS,
    };
  }

  get webApi(): WebApiProps {
    const auth: WebApiProps["auth"] =
      this.startOptions.httpAuthUsername && this.startOptions.httpAuthPassword
        ? {
            username: this.startOptions.httpAuthUsername,
            password: this.startOptions.httpAuthPassword,
          }
        : undefined;
    return {
      port: this.startOptions.httpPort,
      whitelist: this.startOptions.httpIpWhitelist?.map((item) =>
        item.toString(),
      ),
      allowedHosts: (this.startOptions.httpAllowedHosts ?? []).map((item) =>
        item.toString(),
      ),
      webUiDist: this.startOptions.webUiDist,
      version: resolveAppVersion(),
      storageLocation: this.resolveStorageLocation(),
      basePath: normalizeBasePath(this.startOptions.httpBasePath),
      auth,
      mdnsInterface: notEmpty(this.startOptions.mdnsNetworkInterface),
      mdnsIpv4: !this.startOptions.mdnsDisableIpv4,
      mdnsStripGlobalIpv6: this.startOptions.mdnsStripGlobalIpv6 ?? false,
    };
  }

  private resolveStorageLocation(): string {
    const storageLocation = notEmpty(this.startOptions.storageLocation);
    const homedir = os.homedir();
    return storageLocation
      ? path.resolve(storageLocation.replace(/^~\//, `${homedir}/`))
      : path.join(homedir, ".home-assistant-matter-hub");
  }

  get bridgeService(): BridgeServiceProps {
    return {
      basicInformation: {
        vendorId: VendorId(0xfff1),
        vendorName: "riddix",
        productId: 0x8000,
        productName: "MatterHub",
        productLabel: "Home Assistant Matter Hub",
        hardwareVersion: new Date().getFullYear(),
        softwareVersion: new Date().getFullYear(),
        softwareVersionString: resolveAppVersion(),
      },
    };
  }
}

function normalizeBasePath(val: string | undefined): string {
  let p = val?.trim() ?? "/";
  if (!p.startsWith("/")) {
    p = `/${p}`;
  }
  if (p.length > 1 && p.endsWith("/")) {
    p = p.slice(0, -1);
  }
  return p;
}

function notEmpty(val: string | undefined | null): string | undefined {
  const value = val?.trim();
  if (value == null || value.length === 0) {
    return undefined;
  }
  return value;
}
