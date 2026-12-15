import type { Endpoint } from "@matter/main";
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
});
