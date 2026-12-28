import type {
  HomeAssistantEntityInformation,
  HomeAssistantEntityState,
} from "@home-assistant-matter-hub/common";
import type { Agent } from "@matter/main";
import { SmokeCoAlarmServer as Base } from "@matter/main/behaviors/smoke-co-alarm";
import { SmokeCoAlarm } from "@matter/main/clusters";
import { SmokeCoAlarmDevice } from "@matter/main/devices";
import { EntityStateProvider } from "../../../../services/bridges/entity-state-provider.js";
import { applyPatchState } from "../../../../utils/apply-patch-state.js";
import { numericState } from "../../../../utils/numeric-state.js";
import { BasicInformationServer } from "../../../behaviors/basic-information-server.js";
import { HomeAssistantEntityBehavior } from "../../../behaviors/home-assistant-entity-behavior.js";
import { IdentifyServer } from "../../../behaviors/identify-server.js";
import {
  PowerSourceServer,
  WiredPowerSourceServer,
} from "../../../behaviors/power-source-server.js";

// Battery source shared by the PowerSource and the batteryAlert, so both read
// the exact same value: a mapped battery entity, else the alarm's own attribute.
function getBatteryPercent(
  entity: HomeAssistantEntityState,
  agent: Agent,
): number | null {
  const homeAssistant = agent.get(HomeAssistantEntityBehavior);
  // disableBatteryMapping means no battery info for this entity, at init and on
  // every update. Runtime updates restore the alarm's own battery attribute, so
  // the reader itself has to honor the flag (#427).
  if (homeAssistant.state.mapping?.disableBatteryMapping) {
    return null;
  }
  const batteryEntity = homeAssistant.state.mapping?.batteryEntity;
  if (batteryEntity) {
    const stateProvider = agent.env.get(EntityStateProvider);
    const battery = stateProvider.getBatteryPercent(batteryEntity);
    if (battery != null) {
      return Math.max(0, Math.min(100, battery));
    }
  }

  const attrs = entity.attributes as {
    battery?: number;
    battery_level?: number;
  };
  const level = attrs.battery_level ?? attrs.battery;
  return numericState(level);
}

// batteryAlert reuses the PowerSource thresholds (<=10 Critical, <=20 Warning).
// A binary low-battery sensor only signals "low", so treat its "on" as Warning.
// undefined while the source has no reading, the last alert stays then.
function getBatteryAlert(
  entity: HomeAssistantEntityState,
  agent: Agent,
): SmokeCoAlarm.AlarmState | undefined {
  const { mapping } = agent.get(HomeAssistantEntityBehavior).state;
  const batteryEntity = mapping?.batteryEntity;
  if (batteryEntity?.startsWith("binary_sensor.")) {
    const low = getOnOff(batteryEntity, agent);
    if (low === undefined) return undefined;
    return low
      ? SmokeCoAlarm.AlarmState.Warning
      : SmokeCoAlarm.AlarmState.Normal;
  }

  const percent = getBatteryPercent(entity, agent);
  if (percent == null) {
    return mapping?.disableBatteryMapping
      ? SmokeCoAlarm.AlarmState.Normal
      : undefined;
  }
  if (percent <= 10) return SmokeCoAlarm.AlarmState.Critical;
  if (percent <= 20) return SmokeCoAlarm.AlarmState.Warning;
  return SmokeCoAlarm.AlarmState.Normal;
}

// hardwareFaultAlert comes from a same-device problem/safety sensor (#408).
function getHardwareFault(agent: Agent): boolean | undefined {
  const faultEntity = agent.get(HomeAssistantEntityBehavior).state.mapping
    ?.faultEntity;
  return faultEntity ? getOnOff(faultEntity, agent) : false;
}

function getOnOff(entityId: string, agent: Agent): boolean | undefined {
  const state = agent.env.get(EntityStateProvider).getState(entityId)?.state;
  return state === "on" ? true : state === "off" ? false : undefined;
}

// expressedState is the highest-priority active condition per Matter spec:
// an active smoke/CO alarm beats a battery alert beats a hardware fault.
function getExpressedState(
  primary: SmokeCoAlarm.AlarmState,
  active: SmokeCoAlarm.ExpressedState,
  battery: SmokeCoAlarm.AlarmState,
  fault: boolean,
): SmokeCoAlarm.ExpressedState {
  if (primary !== SmokeCoAlarm.AlarmState.Normal) return active;
  if (battery !== SmokeCoAlarm.AlarmState.Normal)
    return SmokeCoAlarm.ExpressedState.BatteryAlert;
  if (fault) return SmokeCoAlarm.ExpressedState.HardwareFault;
  return SmokeCoAlarm.ExpressedState.Normal;
}

// Both sensors for the typing, the variants below keep one each.
class AlarmServer extends Base.with(
  SmokeCoAlarm.Feature.SmokeAlarm,
  SmokeCoAlarm.Feature.CoAlarm,
) {
  override async initialize() {
    await super.initialize();
    const homeAssistant = await this.agent.load(HomeAssistantEntityBehavior);
    const { entity, isAvailable, state } = homeAssistant;
    // The alert is persisted, the battery can be gone since the last start.
    if (
      isAvailable &&
      !state.mapping?.batteryEntity &&
      getBatteryPercent(entity.state, this.agent) == null
    ) {
      this.state.batteryAlert = SmokeCoAlarm.AlarmState.Normal;
    }
    this.update(entity);
    this.reactTo(homeAssistant.onChange, this.update, {
      offline: true,
      lock: true,
    });
  }

  // An outage must not clear an alarm, so whatever HA cannot tell right now
  // keeps its last state.
  private update(entity: HomeAssistantEntityInformation) {
    const { state } = this;
    const { AlarmState, ExpressedState } = SmokeCoAlarm;
    const smoke = this.features.smokeAlarm;

    let primary = smoke ? state.smokeState : state.coState;
    if (this.agent.get(HomeAssistantEntityBehavior).isAvailable) {
      primary =
        entity.state.state === "on" ? AlarmState.Warning : AlarmState.Normal;
    }
    const batteryAlert =
      getBatteryAlert(entity.state, this.agent) ?? state.batteryAlert;
    const hardwareFaultAlert =
      getHardwareFault(this.agent) ?? state.hardwareFaultAlert;

    const changed = applyPatchState(state, {
      ...(smoke ? { smokeState: primary } : { coState: primary }),
      batteryAlert,
      hardwareFaultAlert,
      expressedState: getExpressedState(
        primary,
        smoke ? ExpressedState.SmokeAlarm : ExpressedState.CoAlarm,
        batteryAlert,
        hardwareFaultAlert,
      ),
    });
    this.emitEvents(changed);
  }

  // The attributes are persisted, so a restart changes nothing by itself.
  // AlarmState.Normal is 0.
  private emitEvents(changed: Partial<AlarmServer["state"]>) {
    const { events, context } = this;
    if (changed.smokeState) {
      events.smokeAlarm.emit(
        { alarmSeverityLevel: changed.smokeState },
        context,
      );
    }
    if (changed.coState) {
      events.coAlarm.emit({ alarmSeverityLevel: changed.coState }, context);
    }
    if (changed.batteryAlert) {
      events.lowBattery.emit(
        { alarmSeverityLevel: changed.batteryAlert },
        context,
      );
    }
    if (changed.hardwareFaultAlert) {
      events.hardwareFault.emit(undefined, context);
    }
    if (changed.expressedState === SmokeCoAlarm.ExpressedState.Normal) {
      events.allClear.emit(undefined, context);
    }
  }
}

const SmokeAlarmServerImpl = AlarmServer.with(SmokeCoAlarm.Feature.SmokeAlarm);
const CoAlarmServerImpl = AlarmServer.with(SmokeCoAlarm.Feature.CoAlarm);

// PowerSource configuration for battery-powered smoke/CO alarms
const AlarmPowerSourceServer = PowerSourceServer({ getBatteryPercent });

// SmokeCoAlarm mandates a PowerSource; without a battery it is the wired one.
export const SmokeAlarmType = SmokeCoAlarmDevice.with(
  BasicInformationServer,
  IdentifyServer,
  HomeAssistantEntityBehavior,
  SmokeAlarmServerImpl,
  WiredPowerSourceServer,
);

export const SmokeAlarmWithBatteryType = SmokeCoAlarmDevice.with(
  BasicInformationServer,
  IdentifyServer,
  HomeAssistantEntityBehavior,
  SmokeAlarmServerImpl,
  AlarmPowerSourceServer,
);

export const CoAlarmType = SmokeCoAlarmDevice.with(
  BasicInformationServer,
  IdentifyServer,
  HomeAssistantEntityBehavior,
  CoAlarmServerImpl,
  WiredPowerSourceServer,
);

export const CoAlarmWithBatteryType = SmokeCoAlarmDevice.with(
  BasicInformationServer,
  IdentifyServer,
  HomeAssistantEntityBehavior,
  CoAlarmServerImpl,
  AlarmPowerSourceServer,
);
