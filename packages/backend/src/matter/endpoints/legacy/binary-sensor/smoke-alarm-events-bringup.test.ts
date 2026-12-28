import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  EntityMappingConfig,
  HomeAssistantEntityInformation,
} from "@home-assistant-matter-hub/common";
import { Environment, VariableService } from "@matter/general";
import { Endpoint, VendorId } from "@matter/main";
import { SmokeCoAlarm } from "@matter/main/clusters";
import { ServerNode } from "@matter/main/node";
import { OccurrenceManager } from "@matter/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BridgeDataProvider } from "../../../../services/bridges/bridge-data-provider.js";
import { EntityStateProvider } from "../../../../services/bridges/entity-state-provider.js";
import { HomeAssistantActions } from "../../../../services/home-assistant/home-assistant-actions.js";
import { HomeAssistantEntityBehavior } from "../../../behaviors/home-assistant-entity-behavior.js";
import { AggregatorEndpoint } from "../../aggregator-endpoint.js";
import {
  CoAlarmType,
  CoAlarmWithBatteryType,
  SmokeAlarmType,
  SmokeAlarmWithBatteryType,
} from "./smoke-co-alarm.js";

// #586: the alarm only patched its attributes, controllers that alert on the
// mandatory events stayed silent. Records what reaches the event store, an
// observer alone would not prove the delivery.

const ENTITY = "binary_sensor.smoke_alarm";
const BATTERY = "sensor.smoke_battery";
const LOW_BATTERY = "binary_sensor.smoke_battery_low";
const FAULT = "binary_sensor.smoke_problem";
const { Normal, Warning, Critical } = SmokeCoAlarm.AlarmState;
const EVENT_NAMES: Record<number, string> = {
  0: "smokeAlarm",
  1: "coAlarm",
  2: "lowBattery",
  3: "hardwareFault",
  10: "allClear",
};

let dir: string;
let server: ServerNode | undefined;
let states: Record<string, string>;
let updates = 0;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hamh-smoke-events-"));
  states = {};
});

afterEach(async () => {
  await server?.close().catch(() => {});
  server = undefined;
  rmSync(dir, { recursive: true, force: true });
});

function makeEnv(): Environment {
  const env = new Environment("test", Environment.default);
  env.get(VariableService).set("storage.path", dir);
  env.set(HomeAssistantActions, {
    call() {},
    // biome-ignore lint/suspicious/noExplicitAny: test stub
  } as any);
  env.set(
    BridgeDataProvider,
    new BridgeDataProvider({
      id: "b",
      name: "b",
      port: 0,
      filter: { include: [], exclude: [], includeMode: "any" },
      basicInformation: {
        vendorId: 0xfff1,
        vendorName: "t",
        productName: "t",
        productLabel: "t",
        hardwareVersion: 1,
        softwareVersion: 1,
        // biome-ignore lint/suspicious/noExplicitAny: test fixture
      } as any,
      // biome-ignore lint/suspicious/noExplicitAny: test fixture
    } as any),
  );
  env.set(EntityStateProvider, {
    getState: (id: string) =>
      id in states ? { state: states[id], attributes: {} } : undefined,
    getNumericState: () => null,
    getBatteryPercent: (id: string) => {
      const value = Number.parseFloat(states[id]);
      return Number.isNaN(value) ? null : value;
    },
    // biome-ignore lint/suspicious/noExplicitAny: test stub
  } as any);
  return env;
}

function entity(
  state: string,
  attributes = {},
): HomeAssistantEntityInformation {
  return {
    entity_id: ENTITY,
    state: {
      entity_id: ENTITY,
      state,
      attributes,
      context: { id: "ctx" },
      last_changed: "2026-01-01T00:00:00",
      // the companions change without the alarm itself
      last_updated: String(updates++),
      // biome-ignore lint/suspicious/noExplicitAny: test fixture
    } as any,
  };
}

async function start(
  type:
    | typeof SmokeAlarmType
    | typeof SmokeAlarmWithBatteryType
    | typeof CoAlarmType
    | typeof CoAlarmWithBatteryType,
  initial: string,
  mapping?: Partial<EntityMappingConfig>,
  attributes = {},
) {
  await server?.close();
  server = await ServerNode.create({
    // biome-ignore lint/suspicious/noExplicitAny: env valid at runtime
    environment: makeEnv() as any,
    id: "smoke-events-node",
    network: { port: 0 },
    commissioning: { passcode: 20202021, discriminator: 3840 },
    basicInformation: { vendorId: VendorId(0xfff1), productId: 0x8000 },
  });
  const occurrences = server.env.get(OccurrenceManager);
  const stored: string[] = [];
  const add = occurrences.add.bind(occurrences);
  vi.spyOn(occurrences, "add").mockImplementation((occurrence) => {
    const { clusterId, eventId, payload } = occurrence;
    if (clusterId !== SmokeCoAlarm.id) return add(occurrence);
    const level = (payload as { alarmSeverityLevel?: number } | undefined)
      ?.alarmSeverityLevel;
    stored.push(
      `${EVENT_NAMES[eventId]}${level === undefined ? "" : ` ${level}`}`,
    );
    return add(occurrence);
  });
  const aggregator = new AggregatorEndpoint("aggregator");
  await server.add(aggregator);
  const endpoint = new Endpoint(
    (type as typeof SmokeAlarmType).set({
      homeAssistantEntity: {
        entity: entity(initial, attributes),
        mapping: { entityId: ENTITY, ...mapping },
      },
    }),
    { id: "alarm" },
  );
  await aggregator.add(endpoint);
  return {
    push: (state: string, attributes = {}) =>
      endpoint.setStateOf(HomeAssistantEntityBehavior, {
        entity: entity(state, attributes),
      }),
    // biome-ignore lint/suspicious/noExplicitAny: read cluster state off endpoint
    alarm: () => (endpoint.state as any).smokeCoAlarm,
    // the events since the last call
    events: () => stored.splice(0),
  };
}

describe("smoke/CO alarm events (#586)", () => {
  it.each([
    ["smoke", SmokeAlarmType, "smokeAlarm", "smokeState"],
    [
      "smoke with battery",
      SmokeAlarmWithBatteryType,
      "smokeAlarm",
      "smokeState",
    ],
    ["CO", CoAlarmType, "coAlarm", "coState"],
    ["CO with battery", CoAlarmWithBatteryType, "coAlarm", "coState"],
  ])("reports an alarm and its end once (%s)", async (_name, type, event, attribute) => {
    const { push, alarm, events } = await start(type, "off");
    expect(events()).toEqual([]);

    await push("on");
    await push("on");
    expect(events()).toEqual([`${event} ${Warning}`]);
    expect(alarm()[attribute]).toBe(Warning);

    await push("off");
    await push("off");
    expect(events()).toEqual(["allClear"]);
    expect(alarm()[attribute]).toBe(Normal);
    // SmokeState is 1 and CoState 2, each variant serves only its own
    expect(
      alarm().attributeList.filter((id: number) => id === 1 || id === 2),
    ).toEqual([attribute === "smokeState" ? 1 : 2]);
  });

  it.each([
    "unavailable",
    "unknown",
  ])("holds a running alarm while the entity is %s", async (gone) => {
    const { push, alarm, events } = await start(SmokeAlarmType, "off");
    await push("on");
    expect(events()).toEqual([`smokeAlarm ${Warning}`]);

    await push(gone);
    expect(alarm().smokeState).toBe(Warning);
    expect(alarm().expressedState).toBe(SmokeCoAlarm.ExpressedState.SmokeAlarm);
    await push("on");
    expect(events()).toEqual([]);

    await push(gone);
    await push("off");
    expect(events()).toEqual(["allClear"]);
  });

  it("reports the battery per severity and the fault once", async () => {
    states = { [BATTERY]: "80", [FAULT]: "off" };
    const { push, events } = await start(SmokeAlarmWithBatteryType, "off", {
      batteryEntity: BATTERY,
      faultEntity: FAULT,
    });
    expect(events()).toEqual([]);

    for (const percent of ["15", "14", "9"]) {
      states[BATTERY] = percent;
      await push("off");
    }
    expect(events()).toEqual([
      `lowBattery ${Warning}`,
      `lowBattery ${Critical}`,
    ]);

    states[FAULT] = "on";
    await push("off");
    await push("off");
    expect(events()).toEqual(["hardwareFault"]);

    // the fault still stands, that is no all clear yet
    states[BATTERY] = "100";
    await push("off");
    expect(events()).toEqual([]);
    states[FAULT] = "off";
    await push("off");
    expect(events()).toEqual(["allClear"]);
  });

  it.each([
    BATTERY,
    LOW_BATTERY,
  ])("holds battery and fault while %s is unavailable", async (battery) => {
    const low = battery === BATTERY ? "5" : "on";
    states = { [battery]: low, [FAULT]: "on" };
    const { push, alarm, events } = await start(
      SmokeAlarmWithBatteryType,
      "off",
      { batteryEntity: battery, faultEntity: FAULT },
    );
    expect(events()).toHaveLength(2);
    const { batteryAlert } = alarm();
    expect(batteryAlert).not.toBe(Normal);

    states = { [battery]: "unavailable", [FAULT]: "unavailable" };
    await push("unavailable");
    await push("off");
    expect(alarm()).toMatchObject({ batteryAlert, hardwareFaultAlert: true });
    states = { [battery]: low, [FAULT]: "on" };
    await push("off");
    expect(events()).toEqual([]);
  });

  it("holds the battery alert while an update carries no battery level", async () => {
    const low = { battery_level: 5 };
    const { push, alarm, events } = await start(
      SmokeAlarmWithBatteryType,
      "off",
      undefined,
      low,
    );
    expect(events()).toEqual([`lowBattery ${Critical}`]);

    await push("off");
    expect(alarm().batteryAlert).toBe(Critical);
    await push("off", low);
    expect(events()).toEqual([]);

    // gone for good since the last start
    const restarted = await start(SmokeAlarmType, "off");
    expect(restarted.alarm().batteryAlert).toBe(Normal);
    expect(restarted.events()).toEqual(["allClear"]);
  });

  it("does not repeat a standing condition after a restart", async () => {
    states = { [BATTERY]: "15", [FAULT]: "on" };
    const mapping = { batteryEntity: BATTERY, faultEntity: FAULT };
    const first = await start(SmokeAlarmWithBatteryType, "off", mapping);
    await first.push("on");
    expect(first.events()).toHaveLength(3);

    // HA itself may still be loading at that moment
    states = {};
    const second = await start(
      SmokeAlarmWithBatteryType,
      "unavailable",
      mapping,
    );
    expect(second.alarm().smokeState).toBe(Warning);
    states = { [BATTERY]: "15", [FAULT]: "on" };
    await second.push("on");
    expect(second.events()).toEqual([]);
  });

  it("reports an alarm that started while the hub was down", async () => {
    await start(SmokeAlarmType, "off");
    const { events } = await start(SmokeAlarmType, "on");
    expect(events()).toEqual([`smokeAlarm ${Warning}`]);
  });

  it("clears the battery alert once battery mapping is switched off", async () => {
    states = { [BATTERY]: "5" };
    const mapping = { batteryEntity: BATTERY };
    await start(SmokeAlarmWithBatteryType, "off", mapping);
    const { alarm } = await start(SmokeAlarmWithBatteryType, "off", {
      ...mapping,
      disableBatteryMapping: true,
    });
    expect(alarm().batteryAlert).toBe(Normal);
  });
});
