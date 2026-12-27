const M3_PER_LITER = 0.001;
const M3_PER_US_GALLON = 0.003785411784;
const M3_PER_CUBIC_FOOT = 0.028316846592;

// Every Home Assistant volume_flow_rate unit, as m³/h per unit.
const toCubicMetersPerHour: Record<string, number> = {
  "m³/h": 1,
  "m3/h": 1,
  "m³/min": 60,
  "m³/s": 3600,
  "ft³/h": M3_PER_CUBIC_FOOT,
  "ft³/min": M3_PER_CUBIC_FOOT * 60,
  "l/h": M3_PER_LITER,
  "l/min": M3_PER_LITER * 60,
  "l/s": M3_PER_LITER * 3600,
  "ml/s": (M3_PER_LITER / 1000) * 3600,
  "gal/h": M3_PER_US_GALLON,
  "gal/min": M3_PER_US_GALLON * 60,
  gpm: M3_PER_US_GALLON * 60,
  "gal/d": M3_PER_US_GALLON / 24,
};

// A missing or unknown unit is read as m³/h.
export function convertFlowRateToCubicMetersPerHour(
  flow: number,
  unit: string | undefined,
): number {
  return flow * (toCubicMetersPerHour[unit?.toLowerCase() ?? ""] ?? 1);
}
