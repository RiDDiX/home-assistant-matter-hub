import { Logger } from "@matter/general";
import type { Endpoint } from "@matter/main";
import { FanControl } from "@matter/main/clusters/fan-control";
import { Thermostat } from "@matter/main/clusters/thermostat";
import { Node } from "@matter/main/node";
import { afterEach, describe, expect, it, vi } from "vitest";
import { trackRepeatedRemoteWrite } from "./repeated-remote-write.js";

const clusterId = Thermostat.Cluster.id;
const attributeId = Thermostat.Cluster.attributes.systemMode.id;

function stub(isReady: boolean) {
  const once = vi.fn();
  const endpoint = { number: 1, lifecycle: { isReady, ready: { once } } };
  return { endpoint: endpoint as unknown as Endpoint, once };
}

describe("trackRepeatedRemoteWrite without matter.js internals (#572)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("does not throw when the node lookup fails", () => {
    expect(() =>
      trackRepeatedRemoteWrite(stub(true).endpoint, clusterId, attributeId),
    ).not.toThrow();
  });

  it("does not throw when the node has no cluster protocol", () => {
    vi.spyOn(Node, "forEndpoint").mockReturnValue({} as Node);
    expect(() =>
      trackRepeatedRemoteWrite(stub(true).endpoint, clusterId, attributeId),
    ).not.toThrow();
  });

  it("returns undefined when nothing was recorded", () => {
    const take = trackRepeatedRemoteWrite(
      stub(true).endpoint,
      clusterId,
      attributeId,
    );
    expect(take(undefined)).toBeUndefined();
    expect(take({})).toBeUndefined();
    expect(take({ exchange: {} })).toBeUndefined();
  });

  it("defers install until the endpoint is ready", () => {
    const { endpoint, once } = stub(false);
    trackRepeatedRemoteWrite(endpoint, clusterId, attributeId);
    expect(once).toHaveBeenCalledTimes(1);
    expect(once).toHaveBeenCalledWith(expect.any(Function));
    expect(() => once.mock.calls[0][0]()).not.toThrow();
  });

  it("warns once per endpoint and cluster", () => {
    const warn = vi
      .spyOn(Logger.prototype, "warn")
      .mockImplementation(() => {});
    const { endpoint } = stub(true);
    trackRepeatedRemoteWrite(endpoint, clusterId, attributeId);
    trackRepeatedRemoteWrite(
      endpoint,
      clusterId,
      Thermostat.Cluster.attributes.occupiedHeatingSetpoint.id,
    );
    expect(warn).toHaveBeenCalledTimes(1);
    trackRepeatedRemoteWrite(
      endpoint,
      FanControl.Cluster.id,
      FanControl.Cluster.attributes.fanMode.id,
    );
    trackRepeatedRemoteWrite(stub(true).endpoint, clusterId, attributeId);
    expect(warn).toHaveBeenCalledTimes(3);
  });
});
