import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HomeAssistantEntityInformation } from "@home-assistant-matter-hub/common";
import { Environment, VariableService } from "@matter/general";
import { Endpoint, type EndpointType, VendorId } from "@matter/main";
import { WindowCovering } from "@matter/main/clusters";
import { WindowCoveringDevice } from "@matter/main/devices";
import { ServerNode } from "@matter/main/node";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BridgeDataProvider } from "../../../../services/bridges/bridge-data-provider.js";
import { BasicInformationServer } from "../../../behaviors/basic-information-server.js";
import { HomeAssistantEntityBehavior } from "../../../behaviors/home-assistant-entity-behavior.js";
import { WindowCoveringServer } from "../../../behaviors/window-covering-server.js";
import { AggregatorEndpoint } from "../../aggregator-endpoint.js";
import { CoverDevice } from "./index.js";

// Shelly Gen1 covers send current_position -1 until calibrated. Only a missing
// position fell back to the state, so an open cover at -1 was served as closed.

let dir: string;
let env: Environment;
let counter = 0;
let server: ServerNode | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hamh-cover-invalid-"));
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
});

afterEach(async () => {
  // Close from afterEach so a failing assertion still tears the server down.
  await server?.close().catch(() => {});
  server = undefined;
  rmSync(dir, { recursive: true, force: true });
});

function coverEntity(
  haState: string,
  attributes: Record<string, unknown>,
): HomeAssistantEntityInformation {
  const state = {
    entity_id: "cover.blind",
    state: haState,
    attributes: { friendly_name: "Blind", ...attributes },
    context: { id: "ctx" },
    last_changed: "2026-01-01T00:00:00",
    last_updated: "2026-01-01T00:00:00",
  };
  // biome-ignore lint/suspicious/noExplicitAny: test fixture
  return { entity_id: "cover.blind", state: state as any };
}

async function servedPositions(
  haState: string,
  attributes: Record<string, unknown>,
) {
  return serve(
    CoverDevice({ entity: coverEntity(haState, attributes) } as never),
  );
}

async function serve(type: EndpointType) {
  server = await ServerNode.create({
    // biome-ignore lint/suspicious/noExplicitAny: env valid at runtime
    environment: env as any,
    id: `cover-invalid-node-${counter++}`,
    network: { port: 0 },
    commissioning: { passcode: 20202021, discriminator: 3840 },
    basicInformation: { vendorId: VendorId(0xfff1), productId: 0x8000 },
  });
  const aggregator = new AggregatorEndpoint("aggregator");
  await server.add(aggregator);
  const endpoint = new Endpoint(type, { id: "blind" });
  await aggregator.add(endpoint);
  // biome-ignore lint/suspicious/noExplicitAny: inspect cluster state
  const wc = (endpoint.state as any).windowCovering;
  return {
    lift: wc.currentPositionLiftPercent100ths,
    tilt: wc.currentPositionTiltPercent100ths,
  };
}

// open + close + stop, no set_position: a Shelly Gen1 roller before calibration.
const LIFT_NO_POSITION = 1 + 2 + 8; // 11
// every cover feature bit, lift and tilt.
const FULL_TILT = 255;

// Default flags invert HA into Matter: HA open (100) is Matter 0, closed is 10000.
describe("cover position outside 0..100 falls back to the cover state", () => {
  it.each([
    { state: "open", position: -1, lift: 0 },
    { state: "closed", position: -1, lift: 10000 },
    { state: "open", position: 101, lift: 0 },
    { state: "closed", position: 101, lift: 10000 },
    { state: "open", position: null, lift: 0 },
    { state: "closed", position: null, lift: 10000 },
  ])("serves lift $lift for a $state cover at $position", async ({
    state,
    position,
    lift,
  }) => {
    const served = await servedPositions(state, {
      supported_features: LIFT_NO_POSITION,
      current_position: position,
    });
    expect(served.lift).toBe(lift);
  });

  it.each([
    { position: 0, lift: 10000 },
    { position: 30, lift: 7000 },
    { position: 100, lift: 0 },
  ])("keeps a valid position $position as lift $lift", async ({
    position,
    lift,
  }) => {
    const served = await servedPositions("open", {
      supported_features: LIFT_NO_POSITION,
      current_position: position,
    });
    expect(served.lift).toBe(lift);
  });

  it("falls back to the state for the tilt axis as well", async () => {
    const served = await servedPositions("open", {
      supported_features: FULL_TILT,
      current_position: 30,
      current_tilt_position: -1,
    });
    expect(served.lift).toBe(7000);
    expect(served.tilt).toBe(0);
  });
});

// Below the cover getters the base server is the last guard: NaN broke the
// uint16 encoding of every read, and Math.abs turned -5 into a position.
function rawLiftCover(lift: number) {
  const stub = () => ({ action: "cover.stop_cover" });
  return WindowCoveringDevice.with(
    BasicInformationServer,
    HomeAssistantEntityBehavior,
    WindowCoveringServer({
      getCurrentLiftPosition: () => lift,
      getCurrentTiltPosition: () => null,
      getMovementStatus: () => WindowCovering.MovementStatus.Stopped,
      stopCover: stub,
      openCoverLift: stub,
      closeCoverLift: stub,
      setLiftPosition: stub,
      openCoverTilt: stub,
      closeCoverTilt: stub,
      setTiltPosition: stub,
    }).with("Lift", "PositionAwareLift"),
  ).set({ homeAssistantEntity: { entity: coverEntity("open", {}) } });
}

describe("window covering server bounds a getter value", () => {
  it.each([
    { raw: Number.NaN, lift: null },
    { raw: 255, lift: 10000 },
    { raw: -5, lift: 0 },
  ])("serves lift $lift for a getter value of $raw", async ({ raw, lift }) => {
    const served = await serve(rawLiftCover(raw));
    expect(served.lift).toBe(lift);
  });
});
