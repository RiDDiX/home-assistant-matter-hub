import { describe, expect, it } from "vitest";
import { convertFlowRateToCubicMetersPerHour } from "./flow-rate.js";

describe("convertFlowRateToCubicMetersPerHour", () => {
  // expected values from Home Assistant's VolumeFlowRateConverter
  it.each([
    ["m³/h", 1],
    ["m³/min", 60],
    ["m³/s", 3600],
    ["ft³/h", 0.0283168],
    ["ft³/min", 1.6990108],
    ["L/h", 0.001],
    ["L/min", 0.06],
    ["L/s", 3.6],
    ["mL/s", 0.0036],
    ["gal/h", 0.0037854],
    ["gal/min", 0.2271247],
    ["gpm", 0.2271247],
    ["gal/d", 0.0001577],
    ["unknown", 1],
    [undefined, 1],
  ])("reads 1 %s as %d m³/h", (unit, expected) => {
    expect(convertFlowRateToCubicMetersPerHour(1, unit)).toBeCloseTo(
      expected,
      7,
    );
  });
});
