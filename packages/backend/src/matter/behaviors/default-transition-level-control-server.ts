import { LevelControlServer } from "@matter/main/behaviors";
import type { LevelControl } from "@matter/main/clusters/level-control";
import { allowOmittedField } from "./utils/allow-omitted-field.js";

/**
 * Google Home sends moveToLevel, step and their WithOnOff variants with
 * transitionTime null or omitted (#41). matter.js would turn an omitted one
 * into Millis(NaN), so both default to 0 (instant) here.
 */
export class DefaultTransitionLevelControlServer extends LevelControlServer {
  override moveToLevel(request: LevelControl.MoveToLevelRequest) {
    request.transitionTime ??= 0;
    return super.moveToLevel(request);
  }

  override moveToLevelWithOnOff(request: LevelControl.MoveToLevelRequest) {
    request.transitionTime ??= 0;
    return super.moveToLevelWithOnOff(request);
  }

  override step(request: LevelControl.StepRequest) {
    request.transitionTime ??= 0;
    return super.step(request);
  }

  override stepWithOnOff(request: LevelControl.StepRequest) {
    request.transitionTime ??= 0;
    return super.stepWithOnOff(request);
  }
}

for (const command of [
  "moveToLevel",
  "moveToLevelWithOnOff",
  "step",
  "stepWithOnOff",
]) {
  allowOmittedField(
    DefaultTransitionLevelControlServer,
    command,
    "transitionTime",
  );
}
