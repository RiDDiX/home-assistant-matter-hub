import type {
  HomeAssistantEntityRegistry,
  HomeAssistantEntityState,
} from "@home-assistant-matter-hub/common";
import type { Logger } from "@matter/general";
import { describe, expect, it, vi } from "vitest";
import type { HomeAssistantRegistry } from "../home-assistant/home-assistant-registry.js";
import type { BridgeDataProvider } from "./bridge-data-provider.js";
import { BridgeRegistry } from "./bridge-registry.js";
import { EntityMappingSync, fingerprintChange } from "./entity-mapping-sync.js";

const DEVICE = "device-1";
const T = "sensor.thermometer_temperature";
const Z2M = "sensor.thermometer_battery";
const PLUS = "sensor.thermometer_battery_plus";

function entity(entityId: string): HomeAssistantEntityRegistry {
  return {
    device_id: DEVICE,
    disabled_by: null,
    entity_category: null,
    entity_id: entityId,
    hidden_by: null,
    id: entityId,
    labels: [],
    platform: "test",
    unique_id: entityId,
  } as unknown as HomeAssistantEntityRegistry;
}

function state(entityId: string, value: string): HomeAssistantEntityState {
  return {
    entity_id: entityId,
    state: value,
    attributes:
      entityId === T
        ? { device_class: "temperature", unit_of_measurement: "°C" }
        : { device_class: "battery", unit_of_measurement: "%" },
    context: { id: "ctx" },
    last_changed: "2026-01-01T00:00:00",
    last_updated: "2026-01-01T00:00:00",
  };
}

// One registry for the whole bridge lifetime, like production.
function setup(order: string[]) {
  const ha = {
    areas: new Map(),
    devices: { [DEVICE]: { id: DEVICE, identifiers: [], labels: [] } },
    entities: Object.fromEntries(order.map((id) => [id, entity(id)])),
    labels: [],
    states: Object.fromEntries(
      order.map((id) => [id, state(id, id === T ? "21" : "90")]),
    ),
  };
  const registry = new BridgeRegistry(
    ha as unknown as HomeAssistantRegistry,
    {
      featureFlags: { autoBatteryMapping: true },
      filter: { include: [], exclude: [], includeMode: "any" },
    } as unknown as BridgeDataProvider,
  );
  registry.refresh();
  const log = { info: vi.fn(), warn: vi.fn() } as unknown as Logger;
  const sync = new EntityMappingSync(registry, () => undefined, log);
  // an HA reload swaps the entity map
  const reload = (ids: string[]) => {
    ha.entities = Object.fromEntries(
      ids.map((id) => [id, ha.entities[id] ?? entity(id)]),
    );
    registry.refresh();
  };
  return { ha, registry, sync, reload };
}

const batteryOf = (fingerprint: string) => JSON.parse(fingerprint)[1];

describe("two battery sensors on one device (#564)", () => {
  it("keeps the battery when the registry order of the two swaps", () => {
    const { sync, reload } = setup([T, Z2M, PLUS]);
    const stored = sync.computeFingerprint(undefined, T);
    expect(batteryOf(stored)).toBe(Z2M);

    reload([T, PLUS, Z2M]);
    expect(sync.compareFingerprint(undefined, T, stored)).toBe(stored);
  });

  it("keeps the battery while it is unavailable and after it comes back", () => {
    const { ha, registry, sync } = setup([T, Z2M, PLUS]);
    const stored = sync.computeFingerprint(undefined, T);

    ha.states[Z2M] = state(Z2M, "unavailable");
    registry.refresh();
    expect(sync.compareFingerprint(undefined, T, stored)).toBe(stored);
    // the claim follows the battery the endpoint keeps
    expect(registry.isBatteryEntityUsed(Z2M)).toBe(true);
    expect(registry.isBatteryEntityUsed(PLUS)).toBe(false);

    ha.states[Z2M] = state(Z2M, "88");
    registry.refresh();
    expect(sync.compareFingerprint(undefined, T, stored)).toBe(stored);
  });

  it("moves to the other battery once the mapped one leaves the device", () => {
    const { ha, sync, reload } = setup([T, Z2M, PLUS]);
    const stored = sync.computeFingerprint(undefined, T);

    delete ha.states[Z2M];
    reload([T, PLUS]);
    const live = sync.compareFingerprint(undefined, T, stored);
    expect(batteryOf(live)).toBe(PLUS);
    expect(live).not.toBe(stored);
  });

  it("moves to the other battery once the mapped one is disabled", () => {
    const { ha, registry, sync } = setup([T, Z2M, PLUS]);
    const stored = sync.computeFingerprint(undefined, T);

    ha.entities[Z2M] = {
      ...ha.entities[Z2M],
      disabled_by: "user",
    } as HomeAssistantEntityRegistry;
    // HA drops the state of a disabled entity
    delete ha.states[Z2M];
    registry.refresh();
    expect(batteryOf(sync.compareFingerprint(undefined, T, stored))).toBe(PLUS);
    expect(registry.isBatteryEntityUsed(PLUS)).toBe(true);
  });

  it("still picks up a battery that appears later", () => {
    const { ha, sync, reload } = setup([T]);
    const stored = sync.computeFingerprint(undefined, T);
    expect(batteryOf(stored)).toBeNull();

    ha.states[Z2M] = state(Z2M, "90");
    reload([T, Z2M]);
    expect(batteryOf(sync.compareFingerprint(undefined, T, stored))).toBe(Z2M);
  });
  it("moves to the other battery once the mapped one moves to another device", () => {
    const { ha, registry, sync } = setup([T, Z2M, PLUS]);
    const stored = sync.computeFingerprint(undefined, T);

    ha.entities[Z2M] = {
      ...ha.entities[Z2M],
      device_id: "device-2",
    } as HomeAssistantEntityRegistry;
    registry.refresh();
    expect(batteryOf(sync.compareFingerprint(undefined, T, stored))).toBe(PLUS);
  });

  it("honours a battery set in the mapping over the remembered one", () => {
    const { registry, sync } = setup([T, Z2M, PLUS]);
    expect(batteryOf(sync.computeFingerprint(undefined, T))).toBe(Z2M);

    const mapping = { entityId: T, batteryEntity: PLUS };
    registry.refresh();
    expect(registry.batteryFingerprintFor(T, mapping)).toBe("");
    const [mapped, battery] = JSON.parse(sync.computeFingerprint(mapping, T));
    expect(mapped.batteryEntity).toBe(PLUS);
    expect(battery).toBeNull();
  });
});

describe("fingerprintChange", () => {
  it("shows what changed without the mapping", () => {
    const mapping = { entityId: T, meterSerialNumber: "SECRET" };
    const text = fingerprintChange(
      JSON.stringify([mapping, Z2M]),
      JSON.stringify([mapping, PLUS]),
    );
    expect(text).toBe(`stored ["${Z2M}"], now ["${PLUS}"]`);
    expect(text).not.toContain("SECRET");
  });

  it("flags an edited mapping without printing it", () => {
    const text = fingerprintChange(
      JSON.stringify([{ entityId: T }, Z2M]),
      JSON.stringify([{ entityId: T, meterSerialNumber: "SECRET" }, Z2M]),
    );
    expect(text).toBe(`stored ["${Z2M}"], now ["${Z2M}"], mapping edited`);
    expect(text).not.toContain("SECRET");
  });

  it("gives no detail for a legacy or missing fingerprint", () => {
    expect(fingerprintChange("", JSON.stringify([null, Z2M]))).toBe("");
    expect(fingerprintChange("legacy-text", undefined)).toBe("");
    expect(fingerprintChange('{"meterSerialNumber":"SECRET"}', "[]")).toBe("");
  });
});
