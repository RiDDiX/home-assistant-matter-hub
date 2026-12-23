import type { SensorDeviceAttributes } from "@home-assistant-matter-hub/common";
import { FlowSensorDevice } from "@matter/main/devices";
import { convertFlowRateToCubicMetersPerHour } from "../../../../../utils/converters/flow-rate.js";
import { numericState } from "../../../../../utils/numeric-state.js";
import { BasicInformationServer } from "../../../../behaviors/basic-information-server.js";
import {
  type FlowMeasurementConfig,
  FlowMeasurementServer,
} from "../../../../behaviors/flow-measurement-server.js";
import { HomeAssistantEntityBehavior } from "../../../../behaviors/home-assistant-entity-behavior.js";
import { IdentifyServer } from "../../../../behaviors/identify-server.js";

const flowSensorConfig: FlowMeasurementConfig = {
  getValue(entity) {
    const attributes = entity.attributes as SensorDeviceAttributes;
    const flow = numericState(entity.state);
    if (flow == null) {
      return undefined;
    }
    return convertFlowRateToCubicMetersPerHour(
      flow,
      attributes.unit_of_measurement,
    );
  },
};

export const FlowSensorType = FlowSensorDevice.with(
  BasicInformationServer,
  IdentifyServer,
  HomeAssistantEntityBehavior,
  FlowMeasurementServer(flowSensorConfig),
);
