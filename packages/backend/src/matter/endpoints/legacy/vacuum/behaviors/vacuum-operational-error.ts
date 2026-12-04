import { RvcOperationalState } from "@matter/main/clusters";
import { trimToLength } from "../../../../../utils/trim-to-length.js";

const { ErrorState } = RvcOperationalState;

// Use standard RVC fault codes and keep the precise cause in errorStateDetails
// (64 UTF-8 bytes). Labels are reserved for manufacturer-specific codes.
const ROBOROCK_ERRORS: Record<
  string,
  readonly [RvcOperationalState.ErrorState, string]
> = {
  lidar_blocked: [ErrorState.NavigationSensorObscured, "Lidar blocked"],
  bumper_stuck: [ErrorState.Stuck, "Bumper stuck"],
  wheels_suspended: [ErrorState.Stuck, "Wheels suspended"],
  cliff_sensor_error: [
    ErrorState.NavigationSensorObscured,
    "Cliff sensor error",
  ],
  main_brush_jammed: [ErrorState.BrushJammed, "Main brush jammed"],
  side_brush_jammed: [ErrorState.BrushJammed, "Side brush jammed"],
  wheels_jammed: [ErrorState.WheelsJammed, "Wheels jammed"],
  robot_trapped: [ErrorState.Stuck, "Robot trapped"],
  no_dustbin: [ErrorState.DustBinMissing, "Dust bin missing"],
  strainer_error: [ErrorState.UnableToCompleteOperation, "Filter error"],
  compass_error: [ErrorState.UnableToCompleteOperation, "Compass error"],
  low_battery: [ErrorState.LowBattery, "Battery too low"],
  charging_error: [ErrorState.UnableToCompleteOperation, "Charging error"],
  battery_error: [ErrorState.UnableToCompleteOperation, "Battery error"],
  wall_sensor_dirty: [ErrorState.NavigationSensorObscured, "Wall sensor dirty"],
  robot_tilted: [ErrorState.Stuck, "Robot tilted"],
  side_brush_error: [ErrorState.UnableToCompleteOperation, "Side brush error"],
  fan_error: [ErrorState.UnableToCompleteOperation, "Fan error"],
  dock: [ErrorState.UnableToCompleteOperation, "Dock error"],
  optical_flow_sensor_dirt: [
    ErrorState.NavigationSensorObscured,
    "Optical flow sensor dirty",
  ],
  vertical_bumper_pressed: [ErrorState.Stuck, "Vertical bumper pressed"],
  dock_locator_error: [
    ErrorState.UnableToCompleteOperation,
    "Dock locator error",
  ],
  return_to_dock_fail: [
    ErrorState.FailedToFindChargingDock,
    "Failed to find charging dock",
  ],
  nogo_zone_detected: [ErrorState.Stuck, "No-go zone detected"],
  visual_sensor: [ErrorState.NavigationSensorObscured, "Visual sensor error"],
  light_touch: [ErrorState.Stuck, "Touch sensor error"],
  vibrarise_jammed: [ErrorState.UnableToCompleteOperation, "Mop module jammed"],
  robot_on_carpet: [ErrorState.Stuck, "Robot on unsuitable carpet"],
  filter_blocked: [ErrorState.UnableToCompleteOperation, "Filter blocked"],
  invisible_wall_detected: [ErrorState.Stuck, "Invisible wall detected"],
  cannot_cross_carpet: [ErrorState.Stuck, "Cannot cross carpet"],
  internal_error: [
    ErrorState.UnableToCompleteOperation,
    "Internal robot error",
  ],
  collect_dust_error_3: [
    ErrorState.UnableToCompleteOperation,
    "Dock needs cleaning",
  ],
  collect_dust_error_4: [
    ErrorState.UnableToCompleteOperation,
    "Dock voltage error",
  ],
  mopping_roller_1: [
    ErrorState.UnableToCompleteOperation,
    "Dock wash roller jammed",
  ],
  mopping_roller_error_2: [
    ErrorState.UnableToCompleteOperation,
    "Dock wash roller not lowered",
  ],
  clear_water_box_hoare: [
    ErrorState.UnableToCompleteOperation,
    "Check clean water tank",
  ],
  dirty_water_box_hoare: [
    ErrorState.UnableToCompleteOperation,
    "Check dirty water tank",
  ],
  sink_strainer_hoare: [
    ErrorState.UnableToCompleteOperation,
    "Dock water filter missing",
  ],
  clear_water_box_exception: [
    ErrorState.WaterTankEmpty,
    "Clean water tank empty",
  ],
  clear_brush_exception: [
    ErrorState.UnableToCompleteOperation,
    "Check dock water filter",
  ],
  clear_brush_exception_2: [
    ErrorState.UnableToCompleteOperation,
    "Dock positioning button error",
  ],
  filter_screen_exception: [
    ErrorState.UnableToCompleteOperation,
    "Clean dock water filter",
  ],
  mopping_roller_2: [
    ErrorState.UnableToCompleteOperation,
    "Dock wash roller jammed",
  ],
  up_water_exception: [
    ErrorState.UnableToCompleteOperation,
    "Dock water filling error",
  ],
  drain_water_exception: [
    ErrorState.UnableToCompleteOperation,
    "Dock water draining error",
  ],
  temperature_protection: [
    ErrorState.UnableToCompleteOperation,
    "Temperature protection",
  ],
  clean_carousel_exception: [
    ErrorState.UnableToCompleteOperation,
    "Dock wash tray error",
  ],
  clean_carousel_water_full: [
    ErrorState.UnableToCompleteOperation,
    "Dock wash tray water full",
  ],
  water_carriage_drop: [
    ErrorState.UnableToCompleteOperation,
    "Water carriage dropped",
  ],
  check_clean_carouse: [
    ErrorState.UnableToCompleteOperation,
    "Check dock wash tray",
  ],
  audio_error: [ErrorState.UnableToCompleteOperation, "Audio error"],
};

// Dreame `faults` codes (#568).
const DREAME_ERRORS: Record<
  string,
  readonly [RvcOperationalState.ErrorState, string]
> = Object.fromEntries(
  (
    [
      [[8], ErrorState.DustBinMissing, "Dust bin missing"],
      [[11, 101, 104], ErrorState.DustBinFull, "Dust bin full"],
      [[69, 126, 215], ErrorState.MopCleaningPadMissing, "Mop pad missing"],
      [[76], ErrorState.DirtyWaterTankMissing, "Dirty water tank missing"],
      [[86, 118], ErrorState.DirtyWaterTankFull, "Dirty water tank full"],
      [[116], ErrorState.WaterTankEmpty, "Clean water tank empty"],
      [
        [80, 81, 90, 91, 92, 93, 94, 95, 96, 97, 98, 99, 200],
        ErrorState.Stuck,
        "Stuck",
      ],
      [
        [1000],
        ErrorState.FailedToFindChargingDock,
        "Failed to find charging dock",
      ],
    ] as const
  ).flatMap(([codes, state, label]) =>
    codes.map((code) => [code, [state, label]] as const),
  ),
);

// From dreame-vacuum WARNING_ERROR_CODE.
const DREAME_WARNINGS = new Set(
  [
    9, 10, 20, 47, 51, 56, 68, 70, 71, 72, 75, 82, 85, 107, 114, 117, 121, 122,
    123, 129, 213, 214,
  ].map(String),
);

export function mapVacuumOperationalError(
  state: string,
  fault?: string,
  hasFaultSource = false,
): RvcOperationalState.ErrorStateStruct {
  // A returning vacuum with a low battery, expired consumables, optional mop
  // hardware, or an offline vacuum must not become a fabricated Stuck error.
  if (state !== "error") return { errorStateId: ErrorState.NoError };
  if (!hasFaultSource) {
    return { errorStateId: ErrorState.Stuck, errorStateDetails: "Stuck" };
  }
  const entry =
    fault && Object.hasOwn(ROBOROCK_ERRORS, fault)
      ? ROBOROCK_ERRORS[fault]
      : undefined;
  return entry
    ? {
        errorStateId: entry[0],
        errorStateDetails: `${entry[1]} [${fault}]`,
      }
    : {
        errorStateId: ErrorState.UnableToCompleteOperation,
        errorStateDetails: "Vacuum operational error",
      };
}

// Dreame lists every active fault as {code: text} with the triggering one
// first, but integer keys arrive sorted, so with several non-warning faults the
// lowest mapped code wins.
export function mapDreameOperationalError(
  state: string,
  faults: unknown,
): RvcOperationalState.ErrorStateStruct {
  if (state !== "error") return { errorStateId: ErrorState.NoError };
  const entries = (
    faults && typeof faults === "object" && !Array.isArray(faults)
      ? Object.entries(faults)
      : []
  ).filter(([code]) => !DREAME_WARNINGS.has(code));
  if (!entries.length) return mapVacuumOperationalError(state, undefined, true);
  const known = entries.find(([code]) => Object.hasOwn(DREAME_ERRORS, code));
  const [code, text] = known ?? entries[0];
  const details =
    typeof text === "string" ? trimToLength(text, 64, "...") : undefined;
  return known
    ? {
        errorStateId: DREAME_ERRORS[code][0],
        errorStateDetails: details ?? DREAME_ERRORS[code][1],
      }
    : {
        errorStateId: ErrorState.UnableToCompleteOperation,
        errorStateDetails: details ?? "Vacuum operational error",
      };
}
