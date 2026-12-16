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
 * The HA percent of a cover (0 = closed, 100 = open): the first of the given
 * positions that is a number within 0..100, else the end its open/closed state
 * names, else undefined. Anything else counts as missing, because some
 * integrations send a sentinel instead of leaving out a position they do not
 * know: Shelly Gen1 covers report current_position -1 until calibrated.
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
