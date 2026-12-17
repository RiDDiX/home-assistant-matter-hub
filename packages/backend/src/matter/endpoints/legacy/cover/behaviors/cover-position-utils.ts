import {
  type BridgeFeatureFlags,
  CoverDeviceState,
  isCoverPositionInverted,
} from "@home-assistant-matter-hub/common";

/**
 * Converts a cover percent between HA and Matter. Inversion is its own inverse
 * (100 - (100 - x) === x), so reading and writing share this one function.
 */
export function adjustPosition(
  position: number,
  flags: BridgeFeatureFlags | undefined,
): number {
  return isCoverPositionInverted(flags) ? 100 - position : position;
}

const isPercent = (value: unknown): value is number =>
  typeof value === "number" &&
  Number.isFinite(value) &&
  value >= 0 &&
  value <= 100;

/**
 * HA percent of a cover: the first position within 0..100, else open/closed.
 * Out of range counts as missing: Shelly Gen1 sends -1 until calibrated.
 */
export function coverPercent(
  state: string,
  ...positions: unknown[]
): number | undefined {
  const position = positions.find(isPercent);
  if (position !== undefined) return position;
  if (state === CoverDeviceState.open) return 100;
  if (state === CoverDeviceState.closed) return 0;
  return undefined;
}
