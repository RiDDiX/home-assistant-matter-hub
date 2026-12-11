import { IllegalFeatureCombinations, MatterModel } from "@matter/main/model";
import { describe, expect, it } from "vitest";

// Keep camera feature combinations valid across matter.js upgrades.
function illegalFor(clusterName: string) {
  const cluster = [...MatterModel.standard.clusters].find(
    (c) => c.name === clusterName,
  );
  if (!cluster) {
    throw new Error(`cluster ${clusterName} missing from the standard model`);
  }
  return IllegalFeatureCombinations(cluster).illegal;
}

describe("@matter/model feature conformance", () => {
  it("allows ImageControl next to Video and Snapshot", () => {
    const illegal = illegalFor("CameraAvStreamManagement");
    expect(illegal).not.toContainEqual({
      ICTL: true,
      VDO: true,
      SNP: true,
    });
    expect(illegal).toContainEqual({
      ICTL: true,
      VDO: false,
      SNP: false,
    });
  });

  it("flattens a three way disjunct instead of dropping it", () => {
    const illegal = illegalFor("CameraAvSettingsUserLevelManagement");
    expect(illegal).toContainEqual({
      MPRESETS: true,
      MPAN: false,
      MTILT: false,
      MZOOM: false,
    });
  });
});
