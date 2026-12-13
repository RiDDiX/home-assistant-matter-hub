import { describe, expect, it } from "vitest";
import {
  describeSubscriptionScope,
  type FabricController,
  isLastWorkingController,
  summarizeFabricControllers,
  summarizeFabricHealth,
} from "./fabric-health.ts";

const GOOGLE = 24582;
const APPLE = 4937;

describe("summarizeFabricHealth", () => {
  it("tags the ecosystem and flags a stale fabric", () => {
    const [google] = summarizeFabricHealth(
      [{ fabricIndex: 1, rootVendorId: GOOGLE, label: "Home" }],
      [{ fabricIndex: 1, subscriptionCount: 6, lastActiveMsAgo: 200_000 }],
    );
    expect(google.ecosystem).toBe("google");
    expect(google.connected).toBe(true);
    expect(google.subscriptions).toBe(6);
    expect(google.stale).toBe(true);
  });

  it("does not flag a recently active fabric", () => {
    const [apple] = summarizeFabricHealth(
      [{ fabricIndex: 2, rootVendorId: APPLE, label: "Home" }],
      [{ fabricIndex: 2, subscriptionCount: 4, lastActiveMsAgo: 1_000 }],
    );
    expect(apple.ecosystem).toBe("apple");
    expect(apple.stale).toBe(false);
  });

  it("does not flag a fabric inside one keepalive gap", () => {
    const [apple] = summarizeFabricHealth(
      [{ fabricIndex: 2, rootVendorId: APPLE, label: "Home" }],
      [{ fabricIndex: 2, subscriptionCount: 4, lastActiveMsAgo: 60_000 }],
    );
    expect(apple.stale).toBe(false);
  });

  it("reports a fabric with no sessions as not connected", () => {
    const [fabric] = summarizeFabricHealth(
      [{ fabricIndex: 3, rootVendorId: GOOGLE, label: "Home" }],
      [],
    );
    expect(fabric.connected).toBe(false);
    expect(fabric.stale).toBe(false);
    expect(fabric.subscriptions).toBe(0);
    expect(fabric.subscriptionScope).toBeNull();
  });

  it("rolls a fabric's subscription scopes into a single descriptor", () => {
    const [google] = summarizeFabricHealth(
      [{ fabricIndex: 1, rootVendorId: GOOGLE, label: "Home" }],
      [
        {
          fabricIndex: 1,
          subscriptionCount: 2,
          subscriptions: [
            { scope: "endpoint-specific", endpointIds: [7] },
            { scope: "endpoint-specific", endpointIds: [3, 7] },
          ],
        },
      ],
    );
    expect(google.subscriptionScope).toEqual({
      kind: "endpoint-specific",
      endpointIds: [3, 7],
    });
  });
});

describe("describeSubscriptionScope", () => {
  it("returns null for no summaries", () => {
    expect(describeSubscriptionScope([])).toBeNull();
  });

  it("lets a wildcard win over endpoint-specific", () => {
    expect(
      describeSubscriptionScope([
        { scope: "endpoint-specific", endpointIds: [1] },
        { scope: "wildcard", endpointIds: [] },
      ]),
    ).toEqual({ kind: "wildcard" });
  });

  it("prefers unknown over endpoint-specific when no wildcard", () => {
    expect(
      describeSubscriptionScope([
        { scope: "endpoint-specific", endpointIds: [1] },
        { scope: "unknown", endpointIds: [] },
      ]),
    ).toEqual({ kind: "unknown" });
  });

  it("dedupes and sorts endpoint ids", () => {
    expect(
      describeSubscriptionScope([
        { scope: "endpoint-specific", endpointIds: [9, 2] },
        { scope: "endpoint-specific", endpointIds: [2] },
      ]),
    ).toEqual({ kind: "endpoint-specific", endpointIds: [2, 9] });
  });

  it("returns null for endpoint-specific with no concrete endpoints", () => {
    expect(
      describeSubscriptionScope([
        { scope: "endpoint-specific", endpointIds: [] },
      ]),
    ).toBeNull();
  });
});

describe("summarizeFabricControllers (#565)", () => {
  const FABRIC = "a5304e53616f4273";

  it("lists each controller of the fabric once, with its address", () => {
    const rows = summarizeFabricControllers(
      1,
      [
        {
          fabricIndex: 1,
          peerNodeId: "16",
          compressedFabricId: FABRIC,
          peerAddress: "192.168.1.50",
          subscriptionCount: 2,
          lastActiveMsAgo: 5_000,
        },
        {
          fabricIndex: 1,
          peerNodeId: "16",
          compressedFabricId: FABRIC,
          peerAddress: "192.168.1.50",
          subscriptionCount: 0,
          lastActiveMsAgo: 1_000,
        },
        {
          fabricIndex: 2,
          peerNodeId: "99",
          compressedFabricId: "0b0b0b0b0b0b0b0b",
          subscriptionCount: 1,
        },
      ],
      [],
      [],
    );
    expect(rows).toEqual([
      {
        nodeId: "16",
        compressedFabricId: FABRIC,
        peerAddress: "192.168.1.50",
        label: undefined,
        ignored: false,
        sessions: 2,
        subscriptions: 2,
        lastSeenMsAgo: 1_000,
      },
    ]);
  });

  it("shows a turned-away controller as ignored, after the connected ones", () => {
    const rows = summarizeFabricControllers(
      1,
      [
        {
          fabricIndex: 1,
          peerNodeId: "17",
          compressedFabricId: FABRIC,
          subscriptionCount: 1,
        },
      ],
      [
        {
          peerNodeId: "16",
          fabricIndex: 1,
          compressedFabricId: FABRIC,
          peerAddress: "192.168.1.46",
          lastSeenMsAgo: 30_000,
        },
      ],
      [{ compressedFabricId: FABRIC, nodeId: "16", label: "Old Echo" }],
    );
    expect(rows.map((r) => [r.nodeId, r.ignored, r.label])).toEqual([
      ["17", false, undefined],
      ["16", true, "Old Echo"],
    ]);
    expect(rows[1].peerAddress).toBe("192.168.1.46");
  });

  it("offers no row for the PASE session of a pairing", () => {
    expect(
      summarizeFabricControllers(
        1,
        [
          {
            fabricIndex: 1,
            peerNodeId: "0",
            compressedFabricId: FABRIC,
            subscriptionCount: 0,
          },
        ],
        [],
        [],
      ),
    ).toEqual([]);
  });

  it("marks a listed controller whose session is still closing as ignored", () => {
    const [row] = summarizeFabricControllers(
      1,
      [
        {
          fabricIndex: 1,
          peerNodeId: "16",
          compressedFabricId: FABRIC,
          subscriptionCount: 0,
        },
      ],
      [],
      [{ compressedFabricId: FABRIC, nodeId: "16" }],
    );
    expect(row.ignored).toBe(true);
  });
});

describe("isLastWorkingController (#565)", () => {
  const controller = (
    nodeId: string,
    compressedFabricId: string,
    ignored = false,
  ): FabricController => ({
    nodeId,
    compressedFabricId,
    peerAddress: null,
    ignored,
    sessions: 1,
    subscriptions: 1,
    lastSeenMsAgo: 0,
  });

  it("warns when no other controller of the fabric is left", () => {
    const old = controller("16", "a5304e53616f4273");
    expect(
      isLastWorkingController(old, [
        old,
        controller("17", "a5304e53616f4273", true),
        controller("18", "0b0b0b0b0b0b0b0b"),
      ]),
    ).toBe(true);
  });

  it("does not warn for a controller without a fabric id", () => {
    const unknown = { ...controller("16", ""), compressedFabricId: null };
    expect(
      isLastWorkingController(unknown, [
        unknown,
        { ...controller("17", ""), compressedFabricId: null, ignored: true },
      ]),
    ).toBe(false);
  });

  it("does not warn while another controller of the fabric works", () => {
    const old = controller("16", "a5304e53616f4273");
    // the same controller seen on a second bridge counts once
    expect(
      isLastWorkingController(old, [
        old,
        { ...old },
        controller("17", "a5304e53616f4273"),
      ]),
    ).toBe(false);
  });
});
