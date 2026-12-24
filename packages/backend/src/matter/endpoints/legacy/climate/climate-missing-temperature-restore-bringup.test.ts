import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HomeAssistantEntityInformation } from "@home-assistant-matter-hub/common";
import { Environment, VariableService } from "@matter/general";
import { Endpoint, VendorId } from "@matter/main";
import { ServerNode } from "@matter/main/node";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BridgeDataProvider } from "../../../../services/bridges/bridge-data-provider.js";
import { HomeAssistantConfig } from "../../../../services/home-assistant/home-assistant-config.js";
import { AggregatorEndpoint } from "../../aggregator-endpoint.js";
import { ClimateDevice } from "./index.js";

// Regression for the climate crash loop: a template climate without
// target_temperature/current_temperature/TARGET_TEMPERATURE and min_temp=7,
// max_temp=35 crashed Matter.js with ConstraintError 135 because
// minHeatSetpointLimit (700) exceeded minCoolSetpointLimit (700) minus the
// default minSetpointDeadBand (200). Persisted stale state must not bring the
// endpoint back into that crash either.

let dir: string;
let env: Environment;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hamh-climate-missing-temp-"));
  env = new Environment("test", Environment.default);
  env.get(VariableService).set("storage.path", dir);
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
  env.set(HomeAssistantConfig, {
    unitSystem: { temperature: "°C" },
    // biome-ignore lint/suspicious/noExplicitAny: test stub
  } as any);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function climateEntity(
  state: string,
  attributes: Record<string, unknown>,
): HomeAssistantEntityInformation {
  const full = {
    entity_id: "climate.sala_xion",
    state,
    attributes: { friendly_name: "Sala Xion", ...attributes },
    context: { id: "ctx" },
    last_changed: "2026-01-01T00:00:00",
    last_updated: "2026-01-01T00:00:00",
  };
  // biome-ignore lint/suspicious/noExplicitAny: test fixture
  return { entity_id: "climate.sala_xion", state: full as any };
}

async function bringOnline(
  state: string,
  attributes: Record<string, unknown>,
  thermostatSeed?: Record<string, unknown>,
) {
  const server = await ServerNode.create({
    // biome-ignore lint/suspicious/noExplicitAny: env valid at runtime
    environment: env as any,
    id: "climate-missing-temp-node",
    network: { port: 0 },
    commissioning: { passcode: 20202021, discriminator: 3840 },
    basicInformation: { vendorId: VendorId(0xfff1), productId: 0x8000 },
  });
  const aggregator = new AggregatorEndpoint("aggregator");
  await server.add(aggregator);
  let type = ClimateDevice({
    entity: climateEntity(state, attributes),
  } as never);
  if (thermostatSeed) {
    // biome-ignore lint/suspicious/noExplicitAny: seed persisted cluster state
    type = (type as any).set({ thermostat: thermostatSeed });
  }
  const endpoint = new Endpoint(type, { id: "climate_sala_xion" });
  await aggregator.add(endpoint);
  // biome-ignore lint/suspicious/noExplicitAny: inspect cluster state
  const t = (endpoint.state as any).thermostat;
  const snap = {
    minHeat: t.minHeatSetpointLimit as number,
    maxHeat: t.maxHeatSetpointLimit as number,
    minCool: t.minCoolSetpointLimit as number,
    maxCool: t.maxCoolSetpointLimit as number,
    occupiedHeat: t.occupiedHeatingSetpoint as number,
    occupiedCool: t.occupiedCoolingSetpoint as number,
    deadBand: t.minSetpointDeadBand as number | undefined,
    localTemperature: t.localTemperature as number | null,
  };
  await server.close().catch(() => {});
  return snap;
}

const templateClimate = {
  hvac_modes: ["off", "heat", "cool", "heat_cool"],
  min_temp: 7,
  max_temp: 35,
  // no target_temperature, no current_temperature, no TARGET_TEMPERATURE bit
  supported_features: 0,
};

describe("climate without complete temperatures mounts safely", () => {
  it("mounts the reported template climate with min 7 / max 35 and deadband 0", async () => {
    const t = await bringOnline("heat", templateClimate);
    expect(t.deadBand).toBe(0);
    expect(t.minHeat).toBe(700);
    expect(t.maxHeat).toBe(3500);
    expect(t.minCool).toBe(700);
    expect(t.maxCool).toBe(3500);
    expect(t.minHeat).toBeLessThanOrEqual(t.minCool - (t.deadBand ?? 0));
    expect(t.maxHeat).toBeLessThanOrEqual(t.maxCool - (t.deadBand ?? 0));
    expect(t.occupiedHeat).toBeGreaterThanOrEqual(t.minHeat);
    expect(t.occupiedHeat).toBeLessThanOrEqual(t.maxHeat);
    expect(t.occupiedCool).toBeGreaterThanOrEqual(t.minCool);
    expect(t.occupiedCool).toBeLessThanOrEqual(t.maxCool);
  });

  it("keeps fallback setpoints inside narrowed HA limits", async () => {
    const t = await bringOnline("heat", {
      ...templateClimate,
      min_temp: 25,
      max_temp: 35,
    });
    expect(t.occupiedHeat).toBe(2500);
    expect(t.occupiedCool).toBe(2500);
  });

  it("heals the stale deadband=200 / limits 700..700 state from the crash loop", async () => {
    const t = await bringOnline("heat", templateClimate, {
      minSetpointDeadBand: 200,
      minHeatSetpointLimit: 700,
      maxHeatSetpointLimit: 3500,
      minCoolSetpointLimit: 700,
      maxCoolSetpointLimit: 3500,
      occupiedHeatingSetpoint: 700,
      occupiedCoolingSetpoint: 700,
    });
    expect(t.deadBand).toBe(0);
    expect(t.minHeat).toBeLessThanOrEqual(t.minCool - (t.deadBand ?? 0));
    expect(t.maxHeat).toBeLessThanOrEqual(t.maxCool - (t.deadBand ?? 0));
  });

  it("heals cross-scope stale persisted limits and setpoints", async () => {
    const t = await bringOnline("heat", templateClimate, {
      minSetpointDeadBand: 0,
      minHeatSetpointLimit: 3500,
      maxHeatSetpointLimit: 3500,
      minCoolSetpointLimit: 700,
      maxCoolSetpointLimit: 700,
      occupiedHeatingSetpoint: 3500,
      occupiedCoolingSetpoint: 700,
    });
    expect(t.minHeat).toBeLessThanOrEqual(t.minCool - (t.deadBand ?? 0));
    expect(t.maxHeat).toBeLessThanOrEqual(t.maxCool - (t.deadBand ?? 0));
    expect(t.occupiedCool - t.occupiedHeat).toBeGreaterThanOrEqual(
      t.deadBand ?? 0,
    );
    expect(t.occupiedHeat).toBeGreaterThanOrEqual(t.minHeat);
    expect(t.occupiedCool).toBeLessThanOrEqual(t.maxCool);
  });

  it("keeps a valid heat_cool climate functional", async () => {
    const t = await bringOnline("heat_cool", {
      hvac_modes: ["off", "heat", "cool", "heat_cool"],
      min_temp: 7,
      max_temp: 35,
      current_temperature: 22,
      target_temp_low: 20,
      target_temp_high: 24,
      supported_features: 3,
    });
    expect(t.deadBand).toBe(0);
    expect(t.occupiedHeat).toBe(2000);
    expect(t.occupiedCool).toBe(2400);
    expect(t.localTemperature).toBe(2200);
  });
});
