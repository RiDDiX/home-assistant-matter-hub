import { describe, expect, it } from "vitest";
import type { OptionsProps } from "./options.js";
import { Options } from "./options.js";

function buildOptions(overrides: Partial<OptionsProps> = {}): Options {
  const base = {
    httpPort: 8482,
    homeAssistantUrl: "http://homeassistant:8123",
    homeAssistantAccessToken: "token",
    homeAssistantRefreshInterval: 0,
    haMessageTimeout: 10000,
    webUiDist: undefined,
    storageLocation: undefined,
    ...overrides,
  } as unknown as OptionsProps;
  return new Options(base);
}

describe("Options mDNS IPv4", () => {
  it("keeps IPv4 mDNS on by default", () => {
    expect(buildOptions().mdns.ipv4).toBe(true);
  });

  it("turns IPv4 mDNS off when mdnsDisableIpv4 is set", () => {
    expect(buildOptions({ mdnsDisableIpv4: true }).mdns.ipv4).toBe(false);
  });

  it("mirrors mdns.ipv4 in the web API props", () => {
    expect(buildOptions().webApi.mdnsIpv4).toBe(true);
    expect(buildOptions({ mdnsDisableIpv4: true }).webApi.mdnsIpv4).toBe(false);
  });
});

describe("Options mDNS global IPv6", () => {
  it("mirrors mdns.stripGlobalIpv6 in the web API props", () => {
    for (const mdnsStripGlobalIpv6 of [true, false]) {
      const options = buildOptions({ mdnsStripGlobalIpv6 });
      expect(options.mdns.stripGlobalIpv6).toBe(mdnsStripGlobalIpv6);
      expect(options.webApi.mdnsStripGlobalIpv6).toBe(mdnsStripGlobalIpv6);
    }
  });
});

describe("Options HA message timeout", () => {
  it("falls back to the default for a timeout below one second or not a number", () => {
    for (const haMessageTimeout of [0, -5, Number.NaN, 999]) {
      expect(
        buildOptions({ haMessageTimeout }).homeAssistant.messageTimeoutMs,
      ).toBe(60000);
    }
  });

  it("keeps a timeout of one second", () => {
    expect(
      buildOptions({ haMessageTimeout: 1000 }).homeAssistant.messageTimeoutMs,
    ).toBe(1000);
  });
});
