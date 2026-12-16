// Bringup / regression guard for issue #429 (SONOFF MINI-RBS via SonoffLAN ->
// Alexa Echo Show stuck on "Opening"). When a Matter controller starts a move
// but the HA integration never surfaces an opening/closing transitional state,
// the cover previously emitted ZERO operationalStatus reports, so the controller
// never got the moving->stopped edge that clears its optimistic label. This file
// pins the optimistic-movement fix: a command writes Opening/Closing immediately
// and the following HA event (or StopMotion, or a safety timeout) writes Stopped.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  BridgeFeatureFlags,
  EntityMappingConfig,
  HomeAssistantEntityInformation,
} from "@home-assistant-matter-hub/common";
import { Environment, Logger, VariableService } from "@matter/general";
import { Endpoint, VendorId } from "@matter/main";
import { WindowCovering } from "@matter/main/clusters";
import { ServerNode } from "@matter/main/node";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BridgeDataProvider } from "../../services/bridges/bridge-data-provider.js";
import {
  type HomeAssistantAction,
  HomeAssistantActions,
} from "../../services/home-assistant/home-assistant-actions.js";
import { AggregatorEndpoint } from "../endpoints/aggregator-endpoint.js";
import { CoverDevice } from "../endpoints/legacy/cover/index.js";
import { HomeAssistantEntityBehavior } from "./home-assistant-entity-behavior.js";
import {
  DEFAULT_OPTIMISTIC_MOVEMENT_TIMEOUT_MS,
  setOptimisticMovementTimeoutMsForTests,
} from "./window-covering-server.js";

const Stopped = WindowCovering.MovementStatus.Stopped;
const Opening = WindowCovering.MovementStatus.Opening;
const Closing = WindowCovering.MovementStatus.Closing;

let dir: string;
let env: Environment;
let calls: HomeAssistantAction[];
let counter = 0;
let server: ServerNode | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hamh-cover429b-"));
  env = new Environment("test", Environment.default);
  env.get(VariableService).set("storage.path", dir);
  calls = [];
  env.set(HomeAssistantActions, {
    call(action: HomeAssistantAction) {
      calls.push(action);
    },
    fireEvent() {},
    // biome-ignore lint/suspicious/noExplicitAny: test stub
  } as any);
  setFeatureFlags(undefined);
});

// Re-set the provider so a test can pick a controller profile's flags before
// mounting (the Alexa profile ships coverUseHomeAssistantPercentage).
function setFeatureFlags(
  featureFlags: Partial<BridgeFeatureFlags> | undefined,
) {
  env.set(
    BridgeDataProvider,
    new BridgeDataProvider({
      id: "b",
      name: "b",
      port: 0,
      filter: { include: [], exclude: [], includeMode: "any" },
      featureFlags,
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
}

let restoreLog: (() => void) | undefined;

afterEach(async () => {
  restoreLog?.();
  restoreLog = undefined;
  await server?.close().catch(() => {});
  server = undefined;
  setOptimisticMovementTimeoutMsForTests(
    DEFAULT_OPTIMISTIC_MOVEMENT_TIMEOUT_MS,
  );
  rmSync(dir, { recursive: true, force: true });
});

// Tap the default destination the same way the vacuum #428 harness does. Only
// the tests that assert on log content install it; afterEach restores.
function captureLogs(): string[] {
  const captured: string[] = [];
  const dest = Logger.destinations.default;
  const orig = dest.write;
  dest.write = (text: string, message: unknown) => {
    captured.push(text);
    orig?.(text, message as never);
  };
  restoreLog = () => {
    dest.write = orig;
  };
  return captured;
}

// open + close + set_position => Lift + PositionAwareLift, no tilt (SONOFF MINI-RBS).
const LIFT_WITH_POSITION = 1 + 2 + 4; // 7
// ... plus open_tilt + close_tilt + set_tilt_position => Tilt + PositionAwareTilt
// with the discrete open_cover_tilt / close_cover_tilt services.
const LIFT_AND_TILT_WITH_POSITION = LIFT_WITH_POSITION + 16 + 32 + 128; // 183
// open + close + stop, no set_position: a percentage lands on open/close instead.
const BINARY_COVER = 1 + 2 + 8; // 11

// Entity shape beyond the default lift-with-position blind.
interface Fixture {
  supportedFeatures?: number;
  haTiltPosition?: number;
  // assumed_state covers report no position at all
  noPosition?: boolean;
}

let seq = 0;

function coverEntity(
  stateStr: string,
  haPosition: number,
  fixture: Fixture = {},
): HomeAssistantEntityInformation {
  seq += 1;
  const state = {
    entity_id: "cover.blind",
    state: stateStr,
    attributes: {
      friendly_name: "Blind",
      supported_features: fixture.supportedFeatures ?? LIFT_WITH_POSITION,
      // HA drops the position attributes of an unavailable entity
      ...(stateStr === "unavailable" || fixture.noPosition
        ? {}
        : { current_position: haPosition }),
      ...(fixture.haTiltPosition != null && stateStr !== "unavailable"
        ? { current_tilt_position: fixture.haTiltPosition }
        : {}),
    },
    context: { id: `ctx-${seq}` },
    last_changed: `2026-01-01T00:00:${String(seq).padStart(2, "0")}`,
    last_updated: `2026-01-01T00:00:${String(seq).padStart(2, "0")}`,
  };
  // biome-ignore lint/suspicious/noExplicitAny: test fixture
  return { entity_id: "cover.blind", state: state as any };
}

async function mount(
  stateStr: string,
  haPosition: number,
  mapping?: EntityMappingConfig,
  fixture?: Fixture,
) {
  server = await ServerNode.create({
    // biome-ignore lint/suspicious/noExplicitAny: env valid at runtime
    environment: env as any,
    id: `cover429b-node-${counter++}`,
    network: { port: 0 },
    commissioning: { passcode: 20202021, discriminator: 3840 },
    basicInformation: { vendorId: VendorId(0xfff1), productId: 0x8000 },
  });
  const aggregator = new AggregatorEndpoint("aggregator");
  await server.add(aggregator);
  const endpoint = new Endpoint(
    CoverDevice({
      entity: coverEntity(stateStr, haPosition, fixture),
      ...(mapping ? { mapping } : {}),
    } as never),
    { id: "blind" },
  );
  await aggregator.add(endpoint);
  return endpoint;
}

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Capture {
  ops: (number | undefined)[];
  currents: (number | null)[];
  targets: (number | null)[];
}

// Subscribe AFTER mount so the initial mount-time Stopped write is not counted.
// currents/targets follow one axis; the tilt attrs exist on tilt covers only.
function subscribe(
  endpoint: Endpoint,
  axis: "lift" | "tilt" = "lift",
): Capture {
  const cap: Capture = { ops: [], currents: [], targets: [] };
  // biome-ignore lint/suspicious/noExplicitAny: read events proxy off endpoint
  const wc = (endpoint.events as any).windowCovering;
  wc.operationalStatus$Changed.on((v: { global?: number }) => {
    cap.ops.push(v?.global);
  });
  const current$ =
    axis === "lift"
      ? wc.currentPositionLiftPercent100ths$Changed
      : wc.currentPositionTiltPercent100ths$Changed;
  const target$ =
    axis === "lift"
      ? wc.targetPositionLiftPercent100ths$Changed
      : wc.targetPositionTiltPercent100ths$Changed;
  current$.on((v: number | null) => {
    cap.currents.push(v);
  });
  target$.on((v: number | null) => {
    cap.targets.push(v);
  });
  return cap;
}

async function drive(
  endpoint: Endpoint,
  stateStr: string,
  haPosition: number,
  fixture?: Fixture,
) {
  await endpoint.setStateOf(HomeAssistantEntityBehavior, {
    entity: coverEntity(stateStr, haPosition, fixture),
  });
  await delay(30);
}

async function goToLift(endpoint: Endpoint, liftPercent100thsValue: number) {
  await endpoint.act(async (agent) => {
    // biome-ignore lint/suspicious/noExplicitAny: drive controller command
    const a = agent as any;
    await a.windowCovering.goToLiftPercentage({ liftPercent100thsValue });
  });
  await delay(30);
}

async function goToTilt(endpoint: Endpoint, tiltPercent100thsValue: number) {
  await endpoint.act(async (agent) => {
    // biome-ignore lint/suspicious/noExplicitAny: drive controller command
    const a = agent as any;
    await a.windowCovering.goToTiltPercentage({ tiltPercent100thsValue });
  });
  await delay(30);
}

async function upOrOpen(endpoint: Endpoint) {
  await endpoint.act(async (agent) => {
    // biome-ignore lint/suspicious/noExplicitAny: drive controller command
    const a = agent as any;
    await a.windowCovering.upOrOpen({});
  });
  await delay(30);
}

async function downOrClose(endpoint: Endpoint) {
  await endpoint.act(async (agent) => {
    // biome-ignore lint/suspicious/noExplicitAny: drive controller command
    const a = agent as any;
    await a.windowCovering.downOrClose({});
  });
  await delay(30);
}

async function stopMotion(endpoint: Endpoint) {
  await endpoint.act(async (agent) => {
    // biome-ignore lint/suspicious/noExplicitAny: drive controller command
    const a = agent as any;
    await a.windowCovering.stopMotion({});
  });
  await delay(30);
}

// biome-ignore lint/suspicious/noExplicitAny: read cluster state off endpoint
function state(endpoint: Endpoint): any {
  // biome-ignore lint/suspicious/noExplicitAny: read cluster state off endpoint
  return (endpoint.state as any).windowCovering;
}

describe("#429 optimistic movement bringup", () => {
  it("a: goToLiftPercentage(0) then a single HA 'open' emits Opening then Stopped", async () => {
    const endpoint = await mount("closed", 0); // HA 0 = Matter 10000 (closed)
    const cap = subscribe(endpoint);

    await goToLift(endpoint, 0); // Alexa open
    await drive(endpoint, "open", 100); // HA completes, never says "opening"

    expect(cap.ops).toEqual([Opening, Stopped]);
    expect(state(endpoint).currentPositionLiftPercent100ths).toBe(0);
    expect(state(endpoint).targetPositionLiftPercent100ths).toBe(0);
  });

  it("b: boundary UpOrOpen command (target 0) emits Opening then Stopped", async () => {
    const endpoint = await mount("closed", 0);
    const cap = subscribe(endpoint);

    await upOrOpen(endpoint);
    await drive(endpoint, "open", 100);

    expect(cap.ops).toEqual([Opening, Stopped]);
    expect(state(endpoint).currentPositionLiftPercent100ths).toBe(0);
    expect(state(endpoint).targetPositionLiftPercent100ths).toBe(0);
  });

  it("c: StopMotion after a command emits Stopped and clears the optimistic entry", async () => {
    const endpoint = await mount("closed", 0);
    const cap = subscribe(endpoint);

    await goToLift(endpoint, 0);
    await stopMotion(endpoint);

    expect(cap.ops).toEqual([Opening, Stopped]);
    // Optimistic cleared: a later HA 'open' at target must NOT re-open the move.
    cap.ops.length = 0;
    await drive(endpoint, "open", 100);
    expect(cap.ops).not.toContain(Opening);
  });

  it("d: HA transitional states still win (closed -> closing -> closed)", async () => {
    const endpoint = await mount("closed", 0);
    const cap = subscribe(endpoint);

    await drive(endpoint, "closing", 50);
    await drive(endpoint, "closed", 0);

    // Closing then Stopped, exactly two emissions, no optimistic double-fire.
    expect(cap.ops).toEqual([Closing, Stopped]);
  });

  it(
    "e: optimistic move that never completes flips to Stopped after the timeout",
    { retry: 2, timeout: 20_000 },
    async () => {
      setOptimisticMovementTimeoutMsForTests(800);
      const endpoint = await mount("closed", 0);
      const cap = subscribe(endpoint);

      await goToLift(endpoint, 0); // target Matter 0 (open)
      // HA reports a stopped state ('open') but a position that never reaches the
      // target, so completion can't be inferred from current == target.
      await drive(endpoint, "open", 50); // Matter current 5000, still != 0
      expect(cap.ops).toEqual([Opening]); // still optimistically Opening, not expired

      // Poll generously: parallel suite load can starve this worker for seconds.
      await vi.waitFor(() => expect(cap.ops).toContain(Stopped), {
        timeout: 15_000,
      });
      await drive(endpoint, "open", 50); // next HA tick evaluates the timeout

      expect(cap.ops).toEqual([Opening, Stopped]);
    },
  );

  it(
    "f: HA lands off-target then goes quiet -> the safety timer emits Stopped with no further HA tick",
    { retry: 2, timeout: 20_000 },
    async () => {
      // Finding 1: the passive expiry only runs inside update() on the next HA
      // onChange. If HA falls silent after parking off the exact target, the
      // moving label must still clear on its own via the active timer.
      setOptimisticMovementTimeoutMsForTests(800);
      const endpoint = await mount("closed", 0); // Matter current/target 10000
      const cap = subscribe(endpoint);

      await goToLift(endpoint, 5000); // mid-range target
      // HA finishes but reports a position 1000 100ths off the target and then
      // never ticks again. Not reached, not yet expired -> still Opening.
      await drive(endpoint, "open", 40); // HA 40 => Matter 6000, state 'open'
      expect(cap.ops).toEqual([Opening]);

      // Poll generously: parallel suite load can starve this worker for seconds.
      await vi.waitFor(() => expect(cap.ops).toContain(Stopped), {
        timeout: 15_000,
      });
      expect(cap.ops).toEqual([Opening, Stopped]);
      // Stopped requires target = current, so the timer snaps the stale target.
      // biome-ignore lint/suspicious/noExplicitAny: read cluster state
      const wc = (endpoint.state as any).windowCovering;
      expect(wc.targetPositionLiftPercent100ths).toBe(6000);
      expect(wc.currentPositionLiftPercent100ths).toBe(6000);
    },
  );

  it("g: HA lands within 1% of a non-round target -> completion clears via tolerance", async () => {
    // Finding 2: resolveAxisStatus completion used exact ==, so a landing a
    // fraction of a percent off the commanded target never cleared the move.
    // Default timeout so only the tolerance (not the timer) can clear it.
    const endpoint = await mount("closed", 0);
    const cap = subscribe(endpoint);

    await goToLift(endpoint, 5050); // target not a multiple of an HA percent
    await drive(endpoint, "open", 50); // HA 50 => Matter 5000, 50 100ths shy

    expect(cap.ops).toEqual([Opening, Stopped]);
  });
});

// FrancYescO's #429 follow-up: the completion check compared current against the
// Matter target that matter.js pre-writes (WindowCoveringServer.ts:522/:546), but
// the stored current is not always in Matter space. Under the Alexa profile flag
// coverUseHomeAssistantPercentage the read path skips inversion
// (isCoverPositionInverted), and a per-entity coverSwapOpenClose sends the
// cover to the opposite end without un-inverting the reads
// (cover-window-covering-server.ts:146-152). Both park the axis nowhere near the
// target, so the optimistic status stuck until the 120s timer.
describe("#429 completion in non-Matter position spaces", () => {
  it("h: HA-percentage flag, close completes and target matches current", async () => {
    setFeatureFlags({ coverUseHomeAssistantPercentage: true });
    const endpoint = await mount("open", 100); // no inversion: stored 10000
    const cap = subscribe(endpoint);

    await downOrClose(endpoint); // matter.js pre-writes target 10000
    await drive(endpoint, "closed", 0); // HA 0 => stored 0, not 10000

    expect(cap.ops).toEqual([Closing, Stopped]);
    expect(state(endpoint).currentPositionLiftPercent100ths).toBe(0);
    expect(state(endpoint).targetPositionLiftPercent100ths).toBe(0);
  });

  it("i: HA-percentage flag, open completes and target matches current", async () => {
    setFeatureFlags({ coverUseHomeAssistantPercentage: true });
    const endpoint = await mount("closed", 0); // no inversion: stored 0
    const cap = subscribe(endpoint);

    await upOrOpen(endpoint); // matter.js pre-writes target 0
    await drive(endpoint, "open", 100); // HA 100 => stored 10000, not 0

    expect(cap.ops).toEqual([Opening, Stopped]);
    expect(state(endpoint).currentPositionLiftPercent100ths).toBe(10000);
    expect(state(endpoint).targetPositionLiftPercent100ths).toBe(10000);
  });

  it("j: per-entity swap, a Matter close parks the cover open and still completes", async () => {
    const endpoint = await mount("closed", 0, {
      entityId: "cover.blind",
      coverSwapOpenClose: true,
    });
    const cap = subscribe(endpoint);
    calls.length = 0;

    await downOrClose(endpoint); // target 10000
    expect(calls.map((c) => c.action)).toEqual(["cover.open_cover"]);
    await drive(endpoint, "open", 100); // default inversion: stored 0

    expect(cap.ops).toEqual([Closing, Stopped]);
    expect(state(endpoint).currentPositionLiftPercent100ths).toBe(0);
    expect(state(endpoint).targetPositionLiftPercent100ths).toBe(0);
  });

  it("k: HA-percentage flag, a mid-range percentage move still completes on target", async () => {
    setFeatureFlags({ coverUseHomeAssistantPercentage: true });
    const endpoint = await mount("closed", 0); // stored 0
    const cap = subscribe(endpoint);

    await goToLift(endpoint, 3000);
    await drive(endpoint, "open", 30); // write and read share one involution

    expect(cap.ops).toEqual([Closing, Stopped]);
    expect(state(endpoint).currentPositionLiftPercent100ths).toBe(3000);
    expect(state(endpoint).targetPositionLiftPercent100ths).toBe(3000);
  });
});

// getMovementStatus resolved the swap from the bridge flag alone while the
// dispatch side (shouldSwapOpenClose) prefers the per-entity mapping. Under a
// per-entity swap a Matter close fires cover.open_cover, HA answers "opening",
// and that transitional state reported Opening on top of the optimistic Closing:
// the controller saw the direction flip mid-move.
describe("#429 swap direction stays consistent through HA transitionals", () => {
  it("p: a mid-move flag edit cannot complete the move across spaces", async () => {
    // The entry stores the HA end, so the goal re-resolves through the live
    // conversion each tick: flipping coverUseHomeAssistantPercentage mid-move
    // must neither stop early nor strand the axis.
    const endpoint = await mount("open", 100);
    const cap = subscribe(endpoint);

    await downOrClose(endpoint);
    expect(cap.ops).toEqual([Closing]);

    // Bridge edit mid-move: same env, new flags.
    setFeatureFlags({ coverUseHomeAssistantPercentage: true });
    // Still fully open; in the new space current stores 10000, which equals the
    // pre-written Matter target and would false-complete a frozen number.
    await drive(endpoint, "open", 100);
    expect(cap.ops).toEqual([Closing]);

    // HA lands closed: position 0 stores 0 in the new space, close end matches.
    await drive(endpoint, "closed", 0);
    expect(cap.ops).toEqual([Closing, Stopped]);
    expect(state(endpoint).targetPositionLiftPercent100ths).toBe(
      state(endpoint).currentPositionLiftPercent100ths,
    );
  });

  it("l: per-entity swap, an HA transitional keeps the Matter close direction", async () => {
    const endpoint = await mount("closed", 0, {
      entityId: "cover.blind",
      coverSwapOpenClose: true,
    });
    const cap = subscribe(endpoint);
    calls.length = 0;

    await downOrClose(endpoint); // Matter close, swapped to the open service
    expect(calls.map((c) => c.action)).toEqual(["cover.open_cover"]);
    await drive(endpoint, "opening", 50); // HA reports the un-swapped direction
    await drive(endpoint, "open", 100);

    // The transitional confirms the same Matter direction, so nothing is
    // re-emitted between the optimistic Closing and the landing.
    expect(cap.ops).toEqual([Closing, Stopped]);
    expect(state(endpoint).currentPositionLiftPercent100ths).toBe(0);
    expect(state(endpoint).targetPositionLiftPercent100ths).toBe(0);
  });
});

// Same two spaces as h-k, driven on the tilt axis. Lift and tilt share
// adjustPositionForReading and expectedRestPosition, and these pin that.
describe("#429 tilt axis in non-Matter position spaces", () => {
  it("m: HA-percentage flag, a boundary tilt close completes on the HA end", async () => {
    setFeatureFlags({ coverUseHomeAssistantPercentage: true });
    const endpoint = await mount("open", 100, undefined, {
      supportedFeatures: LIFT_AND_TILT_WITH_POSITION,
      haTiltPosition: 100, // no inversion: stored 10000
    });
    const cap = subscribe(endpoint, "tilt");
    calls.length = 0;

    await goToTilt(endpoint, 10000); // boundary, matter.js pre-writes target 10000
    expect(calls.map((c) => c.action)).toEqual(["cover.close_cover_tilt"]);
    await drive(endpoint, "closed", 0, {
      supportedFeatures: LIFT_AND_TILT_WITH_POSITION,
      haTiltPosition: 0, // HA 0 => stored 0, not the pre-written 10000
    });

    expect(cap.ops).toEqual([Closing, Stopped]);
    expect(state(endpoint).currentPositionTiltPercent100ths).toBe(0);
    expect(state(endpoint).targetPositionTiltPercent100ths).toBe(0);
  });

  it("n: per-entity swap, a Matter tilt close fires open_cover_tilt and completes", async () => {
    const endpoint = await mount(
      "closed",
      0,
      { entityId: "cover.blind", coverSwapOpenClose: true },
      {
        supportedFeatures: LIFT_AND_TILT_WITH_POSITION,
        haTiltPosition: 0, // default inversion: stored 10000
      },
    );
    const cap = subscribe(endpoint, "tilt");
    calls.length = 0;

    await goToTilt(endpoint, 10000);
    expect(calls.map((c) => c.action)).toEqual(["cover.open_cover_tilt"]);
    await drive(endpoint, "open", 100, {
      supportedFeatures: LIFT_AND_TILT_WITH_POSITION,
      haTiltPosition: 100, // the swapped service parks tilt open: stored 0
    });

    expect(cap.ops).toEqual([Closing, Stopped]);
    expect(state(endpoint).currentPositionTiltPercent100ths).toBe(0);
    expect(state(endpoint).targetPositionTiltPercent100ths).toBe(0);
  });
});

describe("#429 binary cover percentage moves", () => {
  it("o: mid-range percentage on a binary cover resolves on the HA landing", async () => {
    // Pins an intentional improvement: a cover without set_position turns a
    // percentage into open/close, so it parks at an end and never at the
    // commanded target. Before the rest-position expectation that mismatch held
    // the optimistic status for the full 120s timeout.
    const endpoint = await mount("closed", 0, undefined, {
      supportedFeatures: BINARY_COVER,
    });
    const cap = subscribe(endpoint);
    calls.length = 0;

    await goToLift(endpoint, 3000); // Matter 3000 => HA 70 => open
    await delay(500); // past the slider debounce
    expect(calls.map((c) => c.action)).toEqual(["cover.open_cover"]);
    await drive(endpoint, "open", 100, { supportedFeatures: BINARY_COVER });

    expect(cap.ops).toEqual([Opening, Stopped]);
    // At rest the axis snaps to where HA actually parked, target following.
    expect(state(endpoint).currentPositionLiftPercent100ths).toBe(0);
    expect(state(endpoint).targetPositionLiftPercent100ths).toBe(0);
  });

  // The swap already lives in the position space, the end follows from there.
  it("bridge swap: mid-range percentage goes to the end a position cover would", async () => {
    setFeatureFlags({ coverSwapOpenClose: true });
    const endpoint = await mount("open", 100, undefined, {
      supportedFeatures: BINARY_COVER,
    });
    calls.length = 0;

    await goToLift(endpoint, 3000); // no inversion: HA 30 => close
    await delay(500);
    expect(calls.map((c) => c.action)).toEqual(["cover.close_cover"]);
  });

  it("per-entity swap: mid-range percentage goes to the end a position cover would", async () => {
    const endpoint = await mount(
      "closed",
      0,
      { entityId: "cover.blind", coverSwapOpenClose: true },
      { supportedFeatures: BINARY_COVER },
    );
    calls.length = 0;

    await goToLift(endpoint, 3500); // default inversion: HA 65 => open
    await delay(500);
    expect(calls.map((c) => c.action)).toEqual(["cover.open_cover"]);
  });
});

// A discrete open/close aimed at the end the cover already sits at moves
// nothing, so HA reports no state change and nothing could clear an optimistic
// status before the 120s safety timer. The command must still reach HA (a
// harmless refresh) but must not claim movement.
describe("#429 discrete command on a cover already at that end", () => {
  it("q: UpOrOpen on a fully open cover dispatches without reporting movement", async () => {
    const endpoint = await mount("open", 100); // default inversion: stored 0 = open
    const cap = subscribe(endpoint);
    calls.length = 0;

    await upOrOpen(endpoint);

    expect(calls.map((c) => c.action)).toEqual(["cover.open_cover"]);
    expect(cap.ops).toEqual([]);
    expect(state(endpoint).targetPositionLiftPercent100ths).toBe(
      state(endpoint).currentPositionLiftPercent100ths,
    );
  });

  it("r: DownOrClose on a fully closed cover dispatches without reporting movement", async () => {
    const endpoint = await mount("closed", 0); // stored 10000 = closed
    const cap = subscribe(endpoint);
    calls.length = 0;

    await downOrClose(endpoint);

    expect(calls.map((c) => c.action)).toEqual(["cover.close_cover"]);
    expect(cap.ops).toEqual([]);
    expect(state(endpoint).targetPositionLiftPercent100ths).toBe(
      state(endpoint).currentPositionLiftPercent100ths,
    );
  });

  it("q2: UpOrOpen one percent short of open still reports the move", async () => {
    // The guard is a tolerance, not "is the state string open": a cover parked
    // just off the end must keep the optimistic edge.
    const endpoint = await mount("open", 98); // stored 2 => 200 100ths
    const cap = subscribe(endpoint);

    await upOrOpen(endpoint);

    expect(cap.ops).toEqual([Opening]);
  });

  it("q3: UpOrOpen exactly one percent short of open still reports the move", async () => {
    // HA percents are integers, so one percent IS the completion tolerance
    // value. The at-rest guard has to be strict or the smallest real move a
    // cover can make emits nothing at all.
    const endpoint = await mount("open", 99); // stored 1 => 100 100ths
    const cap = subscribe(endpoint);

    await upOrOpen(endpoint);
    expect(cap.ops).toEqual([Opening]);

    await drive(endpoint, "open", 100); // lands on the open end
    expect(cap.ops).toEqual([Opening, Stopped]);
  });
});

// HA percents are integers, so every stored position is a multiple of 100 in
// Matter 100ths and a one percent slider step sits exactly on the completion
// tolerance. The command-skip guards must stay strict, otherwise the smallest
// move a controller can send is dropped before it ever reaches HA.
describe("#429 one percent steps still reach HA", () => {
  it("v: a one percent lift step dispatches set_cover_position and writes the target", async () => {
    const endpoint = await mount("open", 50); // default inversion: stored 5000
    calls.length = 0;

    await goToLift(endpoint, 5100); // exactly one HA percent away
    await delay(500); // past the slider debounce

    expect(calls.map((c) => c.action)).toEqual(["cover.set_cover_position"]);
    expect(calls[0]?.data).toEqual({ position: 49 });
    expect(state(endpoint).targetPositionLiftPercent100ths).toBe(5100);
  });

  it("w: a one percent tilt step dispatches set_cover_tilt_position and writes the target", async () => {
    const endpoint = await mount("open", 50, undefined, {
      supportedFeatures: LIFT_AND_TILT_WITH_POSITION,
      haTiltPosition: 50, // default inversion: stored 5000
    });
    calls.length = 0;

    await goToTilt(endpoint, 5100);
    await delay(500);

    expect(calls.map((c) => c.action)).toEqual([
      "cover.set_cover_tilt_position",
    ]);
    expect(calls[0]?.data).toEqual({ tilt_position: 49 });
    expect(state(endpoint).targetPositionTiltPercent100ths).toBe(5100);
  });
});

// The completion check and the command-skip guards share one tolerance, and it
// has to include the boundary: a cover parking exactly one HA percent short
// missed by a single unit and held the moving label for the full 120s.
describe("#429 completion tolerance at the boundary", () => {
  it("s: close landing exactly one percent short still completes", async () => {
    const endpoint = await mount("open", 100); // stored 0
    const cap = subscribe(endpoint);

    await downOrClose(endpoint); // close end expects stored 100 => 10000
    await drive(endpoint, "closed", 1); // stored 99 => 9900, exactly 100 off

    expect(cap.ops).toEqual([Closing, Stopped]);
  });
});

// matter.js pre-writes target 0/10000 for the command it is about to run and
// its own stop snap is disabled (#328), so a StopMotion left target far from
// current: controllers deriving direction from target-vs-current see Stopped
// pointing somewhere else until the next HA tick.
describe("#429 StopMotion leaves a consistent target", () => {
  it("t: StopMotion mid-move snaps target back to current", async () => {
    const endpoint = await mount("closed", 0); // stored current 10000
    const cap = subscribe(endpoint);
    calls.length = 0;

    await goToLift(endpoint, 5000); // target 5000, nothing confirmed by HA yet
    await stopMotion(endpoint);

    expect(cap.ops).toEqual([Opening, Stopped]);
    expect(state(endpoint).targetPositionLiftPercent100ths).toBe(
      state(endpoint).currentPositionLiftPercent100ths,
    );
    expect(state(endpoint).targetPositionLiftPercent100ths).toBe(10000);

    // The stop also drops the debounced position, so nothing moves afterwards.
    await delay(500);
    expect(calls.map((c) => c.action)).toEqual(["cover.stop_cover"]);
  });
});

// Three diagnosis rounds on #429 were guesswork because the command logs named
// neither the entity nor the flags that decide which HA service fires and which
// space positions are stored in.
describe("#429 command logs identify the entity and the resolved flags", () => {
  it("u: handleMovement and the discrete handler name the entity and flags", async () => {
    setFeatureFlags({ coverUseHomeAssistantPercentage: true });
    const endpoint = await mount("closed", 0, {
      entityId: "cover.blind",
      coverSwapOpenClose: true,
    });
    const captured = captureLogs();

    await downOrClose(endpoint); // swapped: dispatches cover.open_cover

    const movement = captured.find((t) => t.includes("handleMovement"));
    expect(movement).toBeDefined();
    expect(movement).toContain("cover.blind");
    expect(movement).toContain("useHaPercentage=true");
    expect(movement).toContain("doNotInvert=false");
    expect(movement).toContain("swapDispatch=true");
    // The HA-percentage flag skips inversion, so the stored space is NOT
    // inverted even though the dispatch is swapped. Two separate facts, two
    // separate fields.
    expect(movement).toContain("spaceInverted=false");

    const close = captured.find((t) => t.includes("handleLiftClose"));
    expect(close).toBeDefined();
    expect(close).toContain("cover.blind");
    expect(close).toContain("cover.open_cover");
  });

  it("u2: a per-entity swap moves the dispatch but not the position space", async () => {
    // Only the bridge-level swap flag turns inversion off
    // (isCoverPositionInverted), so a per-entity swap has to log
    // swapDispatch=true together with spaceInverted=true.
    const endpoint = await mount("closed", 0, {
      entityId: "cover.blind",
      coverSwapOpenClose: true,
    });
    const captured = captureLogs();

    await downOrClose(endpoint);

    const movement = captured.find((t) => t.includes("handleMovement"));
    expect(movement).toBeDefined();
    expect(movement).toContain("cover.blind");
    expect(movement).toContain("swapDispatch=true");
    expect(movement).toContain("spaceInverted=true");
  });

  it("u3: the tilt handlers name the entity and the dispatched action", async () => {
    const endpoint = await mount("closed", 0, undefined, {
      supportedFeatures: LIFT_AND_TILT_WITH_POSITION,
      haTiltPosition: 0, // default inversion: stored 10000 = closed
    });
    const captured = captureLogs();

    await goToTilt(endpoint, 0); // boundary open

    const open = captured.find((t) => t.includes("handleTiltOpen"));
    expect(open).toBeDefined();
    expect(open).toContain("cover.blind");
    expect(open).toContain("cover.open_cover_tilt");
    // The discrete lines carry the same hook-backed flags as handleMovement.
    expect(open).toContain("spaceInverted=");
  });

  it("u4: the lift discrete handlers carry the diagnostic flags too", async () => {
    const endpoint = await mount("closed", 0);
    const captured = captureLogs();

    await upOrOpen(endpoint);

    const open = captured.find((t) => t.includes("handleLiftOpen"));
    expect(open).toBeDefined();
    expect(open).toContain("swapDispatch=");
    expect(open).toContain("spaceInverted=");
  });
});

// #328: Apple reads the first report of a movement and infers the direction
// from current vs target. Sending the new current in that same report made it
// briefly draw the cover moving the wrong way, so the tick that starts a
// movement carries status and target only.
describe("#328 the tick that starts a movement withholds current", () => {
  it("emits no current position on the tick that starts moving", async () => {
    const endpoint = await mount("open", 100);
    const cap = subscribe(endpoint);

    // HA starts closing and already reports a lower position in the same tick.
    await drive(endpoint, "closing", 80);

    expect(cap.ops).toEqual([Closing]);
    expect(cap.currents).toEqual([]);
    expect(cap.targets.length).toBeGreaterThan(0);

    // The next tick carries the position on its own.
    await drive(endpoint, "closing", 60);
    expect(cap.currents.length).toBeGreaterThan(0);
  });
});

// The attribute list a controller reads at commissioning has to stay the list
// it sees later. matter.js counts every movement in numberOfActuationsLift, a
// persisted attribute that starts undefined, so a cover that has moved comes
// back after a restart advertising attribute 0x0005 that it did not have when
// the controller paired it (#456).
describe("#456 attribute list stays stable across a restart", () => {
  const attributeList = (endpoint: Endpoint) =>
    (
      (endpoint.state as Record<string, Record<string, unknown>>).windowCovering
        .attributeList as number[]
    )
      .slice()
      .sort((a, b) => a - b);

  async function bootNode(nodeId: string) {
    server = await ServerNode.create({
      // biome-ignore lint/suspicious/noExplicitAny: env valid at runtime
      environment: env as any,
      id: nodeId,
      network: { port: 0 },
      commissioning: { passcode: 20202021, discriminator: 3840 },
      basicInformation: { vendorId: VendorId(0xfff1), productId: 0x8000 },
    });
    const aggregator = new AggregatorEndpoint("aggregator");
    await server.add(aggregator);
    const endpoint = new Endpoint(
      CoverDevice({ entity: coverEntity("open", 100) } as never),
      { id: "blind" },
    );
    await aggregator.add(endpoint);
    return endpoint;
  }

  it("keeps the lift attribute list identical after a move and a restart", async () => {
    const nodeId = `cover456-node-${counter++}`;
    const first = await bootNode(nodeId);
    const before = attributeList(first);

    await goToLift(first, 5000);
    await drive(first, "open", 50);
    await downOrClose(first);
    await drive(first, "closed", 0);

    await server?.close();
    server = undefined;
    const second = await bootNode(nodeId);

    expect(attributeList(second)).toEqual(before);
  });
});

// #512: Cover Time Based stops on open/close while moving but reverses on a
// position, and Alexa sends open/close as the 0/10000 lift ends. The per-entity
// coverOpenCloseAsPosition sends those ends as set_cover_position 100/0.
describe("#512 open/close as position", () => {
  const asPosition: EntityMappingConfig = {
    entityId: "cover.blind",
    coverOpenCloseAsPosition: true,
  };
  const sent = () =>
    calls.map((c) => [c.action, (c.data as { position?: number })?.position]);

  it("sends the lift ends as set_cover_position 100/0", async () => {
    const endpoint = await mount("open", 50, asPosition);
    calls.length = 0;
    await goToLift(endpoint, 0);
    await goToLift(endpoint, 10000);
    expect(sent()).toEqual([
      ["cover.set_cover_position", 100],
      ["cover.set_cover_position", 0],
    ]);
  });

  it("keeps open/close without the flag", async () => {
    const endpoint = await mount("open", 50);
    calls.length = 0;
    await goToLift(endpoint, 0);
    await goToLift(endpoint, 10000);
    expect(calls.map((c) => c.action)).toEqual([
      "cover.open_cover",
      "cover.close_cover",
    ]);
  });

  it("keeps open/close on a cover without set_position", async () => {
    const endpoint = await mount("open", 100, asPosition, {
      supportedFeatures: BINARY_COVER,
    });
    calls.length = 0;
    await downOrClose(endpoint);
    await drive(endpoint, "closed", 0, { supportedFeatures: BINARY_COVER });
    await upOrOpen(endpoint);
    expect(calls.map((c) => c.action)).toEqual([
      "cover.close_cover",
      "cover.open_cover",
    ]);
  });

  it("follows the per-entity swap", async () => {
    const endpoint = await mount("open", 50, {
      ...asPosition,
      coverSwapOpenClose: true,
    });
    calls.length = 0;
    await goToLift(endpoint, 10000);
    expect(sent()).toEqual([["cover.set_cover_position", 100]]);
  });

  it("HA-percentage flag, the open completes on the HA end", async () => {
    setFeatureFlags({ coverUseHomeAssistantPercentage: true });
    const endpoint = await mount("closed", 0, asPosition); // stored 0
    const cap = subscribe(endpoint);
    calls.length = 0;

    await goToLift(endpoint, 0);
    expect(sent()).toEqual([["cover.set_cover_position", 100]]);
    await drive(endpoint, "open", 100); // stored 10000, not the target 0

    expect(cap.ops).toEqual([Opening, Stopped]);
    expect(state(endpoint).targetPositionLiftPercent100ths).toBe(10000);
  });
});

// A slider dragged away and back to where the cover still sits ends on a
// target the skip guard drops. That command has to cancel the earlier pending
// target, or the cover still drives to the abandoned position.
describe("slider moved back to the current position", () => {
  it("x: lift back to current cancels the pending set_cover_position", async () => {
    const endpoint = await mount("open", 50); // default inversion: stored 5000
    const cap = subscribe(endpoint);
    calls.length = 0;

    await goToLift(endpoint, 6000);
    await goToLift(endpoint, 5000);
    await delay(500); // past the slider debounce

    expect(calls).toEqual([]);
    expect(cap.ops).toEqual([Closing, Stopped]);
    expect(state(endpoint).targetPositionLiftPercent100ths).toBe(5000);
  });

  it("y: tilt back to current cancels the pending set_cover_tilt_position", async () => {
    const endpoint = await mount("open", 50, undefined, {
      supportedFeatures: LIFT_AND_TILT_WITH_POSITION,
      haTiltPosition: 50,
    });
    const cap = subscribe(endpoint, "tilt");
    calls.length = 0;

    await goToTilt(endpoint, 6000);
    await goToTilt(endpoint, 5000);
    await delay(500);

    expect(calls).toEqual([]);
    expect(cap.ops).toEqual([Closing, Stopped]);
    expect(state(endpoint).targetPositionTiltPercent100ths).toBe(5000);
  });

  it("x2: lift back to current after dispatch keeps the optimistic movement", async () => {
    const endpoint = await mount("open", 50);
    const cap = subscribe(endpoint);
    calls.length = 0;

    await goToLift(endpoint, 6000);
    await delay(500); // dispatched, the cover is moving
    expect(calls.length).toBe(1);
    await goToLift(endpoint, 5000);

    expect(cap.ops).toEqual([Closing]);
    await delay(500);
    // the moving cover has to be told to stop there
    expect(calls.map((c) => c.data)).toEqual([
      { position: 40 },
      { position: 50 },
    ]);
  });

  it("x3: lift back to current while HA reports the move dispatches it", async () => {
    const endpoint = await mount("open", 100); // stored 0
    await goToLift(endpoint, 8000);
    await delay(500);
    await drive(endpoint, "closing", 60); // stored 4000, heading for 8000
    calls.length = 0;

    await goToLift(endpoint, 4000);
    await delay(500);

    expect(calls.map((c) => c.data)).toEqual([{ position: 60 }]);
  });

  it("x4: lift back to current with a newer target still pending dispatches it", async () => {
    const endpoint = await mount("open", 50);
    calls.length = 0;

    await goToLift(endpoint, 6000);
    await delay(500); // dispatched, the cover is moving
    await goToLift(endpoint, 7000); // pending only
    await goToLift(endpoint, 5000);
    await delay(500);

    expect(calls.map((c) => c.data)).toEqual([
      { position: 40 },
      { position: 50 },
    ]);
  });

  it("x5: a target equal to the position at rest sends nothing", async () => {
    const endpoint = await mount("open", 50);
    const cap = subscribe(endpoint);
    calls.length = 0;

    await goToLift(endpoint, 5000);
    await delay(500);

    expect(calls).toEqual([]);
    expect(cap.ops).toEqual([]);
  });

  it("y2: tilt back to current after dispatch dispatches it", async () => {
    const endpoint = await mount("open", 50, undefined, {
      supportedFeatures: LIFT_AND_TILT_WITH_POSITION,
      haTiltPosition: 50,
    });
    calls.length = 0;

    await goToTilt(endpoint, 6000);
    await delay(500);
    await goToTilt(endpoint, 5000);
    await delay(500);

    expect(calls.map((c) => c.data)).toEqual([
      { tilt_position: 40 },
      { tilt_position: 50 },
    ]);
  });
});

// A tilt-only cover routes the lift leg of UpOrOpen / DownOrClose to the tilt
// services (#350), so the tilt leg sent the same service again. KNX style
// actuators read the second one as a stop (#246).
describe("tilt-only cover open and close", () => {
  const TILT_ONLY = 16 + 32 + 64 + 128; // 240, SwitchBot Blind Tilt
  const SET_TILT_POSITION_ONLY = 128;

  it("sends one tilt service per command", async () => {
    const endpoint = await mount("open", 0, undefined, {
      supportedFeatures: TILT_ONLY,
      haTiltPosition: 50,
    });
    calls.length = 0;

    await upOrOpen(endpoint);
    expect(state(endpoint).targetPositionTiltPercent100ths).toBe(
      state(endpoint).currentPositionTiltPercent100ths,
    );
    await downOrClose(endpoint);

    expect(calls.map((c) => c.action)).toEqual([
      "cover.open_cover_tilt",
      "cover.close_cover_tilt",
    ]);
  });

  it("sends one tilt position per command without the tilt services", async () => {
    const endpoint = await mount("open", 0, undefined, {
      supportedFeatures: SET_TILT_POSITION_ONLY,
      haTiltPosition: 50,
    });
    calls.length = 0;

    await upOrOpen(endpoint);
    await downOrClose(endpoint);

    expect(calls.map((c) => c.data)).toEqual([
      { tilt_position: 100 },
      { tilt_position: 0 },
    ]);
  });

  it("keeps both services on a cover with lift and tilt", async () => {
    const endpoint = await mount("open", 50, undefined, {
      supportedFeatures: LIFT_AND_TILT_WITH_POSITION,
      haTiltPosition: 50,
    });
    calls.length = 0;

    await upOrOpen(endpoint);

    expect(calls.map((c) => c.action)).toEqual([
      "cover.open_cover",
      "cover.open_cover_tilt",
    ]);
  });
});

// HA drops the position attributes of an unavailable entity. Reporting null
// lost the position, and a move in progress kept its Opening/Closing with
// nothing left to clear it.
describe("unavailable cover", () => {
  it("keeps the last positions and reports Stopped", async () => {
    const endpoint = await mount("open", 50); // stored 5000
    await goToLift(endpoint, 8000); // optimistic Closing
    await delay(500);

    await drive(endpoint, "unavailable", 0);

    expect(state(endpoint).currentPositionLiftPercent100ths).toBe(5000);
    expect(state(endpoint).targetPositionLiftPercent100ths).toBe(5000);
    expect(state(endpoint).operationalStatus).toEqual({
      global: Stopped,
      lift: Stopped,
    });
    // the move is gone, it does not come back with the entity
    await drive(endpoint, "open", 50);
    expect(state(endpoint).operationalStatus.global).toBe(Stopped);
  });

  it("starts without a position when unavailable at startup", async () => {
    const endpoint = await mount("unavailable", 0);

    expect(state(endpoint).currentPositionLiftPercent100ths).toBeNull();
    expect(state(endpoint).operationalStatus.global).toBe(Stopped);
    await drive(endpoint, "open", 100);
    expect(state(endpoint).currentPositionLiftPercent100ths).toBe(0);
  });

  it("keeps the move of an assumed-state cover that stays unknown", async () => {
    // some assumed_state covers never leave "unknown" and report no position
    const fixture = { supportedFeatures: BINARY_COVER, noPosition: true };
    const endpoint = await mount("unknown", 0, undefined, fixture);

    await downOrClose(endpoint);
    await drive(endpoint, "unknown", 0, fixture);

    expect(state(endpoint).operationalStatus).toEqual({
      global: Closing,
      lift: Closing,
    });
  });
});

// #446 rollback: the failed action belongs to one axis, the other one may
// still be moving on its own call.
describe("failed HA call drops only its axis", () => {
  async function failAction(endpoint: Endpoint, action: string) {
    await endpoint.act((agent) =>
      agent
        .get(HomeAssistantEntityBehavior)
        .events.actionFailed.emit(action, "cover.blind"),
    );
  }

  it("keeps the tilt move when the lift call fails", async () => {
    const fixture = {
      supportedFeatures: LIFT_AND_TILT_WITH_POSITION,
      haTiltPosition: 50,
    };
    const endpoint = await mount("open", 50, undefined, fixture);
    await goToTilt(endpoint, 8000); // tilt Closing
    await goToLift(endpoint, 2000); // lift Opening
    await delay(500);

    await failAction(endpoint, "cover.set_cover_position");
    await drive(endpoint, "open", 50, fixture);

    expect(state(endpoint).operationalStatus).toEqual({
      global: Closing,
      lift: Stopped,
      tilt: Closing,
    });
  });

  it("drops a tilt-only lift move when its tilt call fails", async () => {
    const fixture = {
      supportedFeatures: 16 + 32 + 64 + 128,
      haTiltPosition: 50,
    };
    const endpoint = await mount("open", 0, undefined, fixture);
    await goToLift(endpoint, 8000); // sent as set_cover_tilt_position
    await delay(500);

    await failAction(endpoint, "cover.set_cover_tilt_position");
    await drive(endpoint, "open", 0, fixture);

    expect(state(endpoint).operationalStatus.global).toBe(Stopped);
  });
});

// #448: the three bridge cover flags and the tilt fallback, pinned end to end.
describe("#448 cover percentage flags", () => {
  // open + close + set_position + set_tilt_position, no open/close tilt
  const SET_TILT_ONLY = LIFT_WITH_POSITION + 128; // 135
  const tiltFixture = { supportedFeatures: SET_TILT_ONLY, haTiltPosition: 50 };
  const sent = () =>
    calls.map((c) => {
      const data = c.data as { position?: number; tilt_position?: number };
      return [c.action, data?.position ?? data?.tilt_position];
    });

  async function tiltEnds(mapping?: EntityMappingConfig) {
    const endpoint = await mount("open", 50, mapping, tiltFixture);
    calls.length = 0;
    await goToTilt(endpoint, 0);
    await goToTilt(endpoint, 10000);
    return sent();
  }

  it("tilt fallback sends the HA end with default flags", async () => {
    expect(await tiltEnds()).toEqual([
      ["cover.set_cover_tilt_position", 100],
      ["cover.set_cover_tilt_position", 0],
    ]);
  });

  it("tilt fallback sends the HA end with the HA-percentage flag", async () => {
    setFeatureFlags({ coverUseHomeAssistantPercentage: true });
    expect(await tiltEnds()).toEqual([
      ["cover.set_cover_tilt_position", 100],
      ["cover.set_cover_tilt_position", 0],
    ]);
  });

  it("HA-percentage flag, a tilt fallback open completes on the HA end", async () => {
    setFeatureFlags({ coverUseHomeAssistantPercentage: true });
    const endpoint = await mount("open", 50, undefined, tiltFixture);
    const cap = subscribe(endpoint, "tilt");
    calls.length = 0;

    await goToTilt(endpoint, 0); // matter.js pre-writes target 0
    expect(sent()).toEqual([["cover.set_cover_tilt_position", 100]]);
    await drive(endpoint, "open", 50, { ...tiltFixture, haTiltPosition: 100 });

    expect(cap.ops).toEqual([Opening, Stopped]);
    expect(state(endpoint).currentPositionTiltPercent100ths).toBe(10000);
    expect(state(endpoint).targetPositionTiltPercent100ths).toBe(10000);
  });

  it("tilt fallback follows the per-entity swap", async () => {
    const swapped = await tiltEnds({
      entityId: "cover.blind",
      coverSwapOpenClose: true,
    });
    expect(swapped[0]).toEqual(["cover.set_cover_tilt_position", 0]);
  });

  it("tilt fallback follows the bridge swap", async () => {
    setFeatureFlags({ coverSwapOpenClose: true });
    expect((await tiltEnds())[0]).toEqual(["cover.set_cover_tilt_position", 0]);
  });

  it("a fractional HA position stores whole 100ths", async () => {
    const endpoint = await mount("open", 66.7);
    expect(state(endpoint).currentPositionLiftPercent100ths).toBe(3330);
    expect(state(endpoint).targetPositionLiftPercent100ths).toBe(3330);
  });

  it("a fractional Matter target goes out as a whole percent", async () => {
    const endpoint = await mount("open", 50, undefined, {
      supportedFeatures: LIFT_AND_TILT_WITH_POSITION,
      haTiltPosition: 50,
    });
    calls.length = 0;
    await goToLift(endpoint, 3333);
    await goToTilt(endpoint, 3333);
    await delay(500); // past the slider debounce
    expect(sent()).toEqual([
      ["cover.set_cover_position", 67],
      ["cover.set_cover_tilt_position", 67],
    ]);
  });

  it("HA-percentage flag, the 0/10000 ends still open and close", async () => {
    setFeatureFlags({ coverUseHomeAssistantPercentage: true });
    const endpoint = await mount("open", 50, undefined, {
      supportedFeatures: LIFT_AND_TILT_WITH_POSITION,
      haTiltPosition: 50,
    });
    calls.length = 0;
    await goToLift(endpoint, 0);
    await goToLift(endpoint, 10000);
    await goToTilt(endpoint, 0);
    await goToTilt(endpoint, 10000);
    expect(calls.map((c) => c.action)).toEqual([
      "cover.open_cover",
      "cover.close_cover",
      "cover.open_cover_tilt",
      "cover.close_cover_tilt",
    ]);
  });

  it("do-not-invert flag reports and sends HA numbers", async () => {
    setFeatureFlags({ coverDoNotInvertPercentage: true });
    const endpoint = await mount("open", 80);
    expect(state(endpoint).currentPositionLiftPercent100ths).toBe(8000);
    calls.length = 0;
    await goToLift(endpoint, 2500);
    await delay(500); // past the slider debounce
    expect(sent()).toEqual([["cover.set_cover_position", 25]]);
  });

  it("bridge swap reports HA numbers and swaps open and close", async () => {
    setFeatureFlags({ coverSwapOpenClose: true });
    const endpoint = await mount("open", 80);
    expect(state(endpoint).currentPositionLiftPercent100ths).toBe(8000);
    calls.length = 0;
    await upOrOpen(endpoint);
    await downOrClose(endpoint);
    expect(calls.map((c) => c.action)).toEqual([
      "cover.close_cover",
      "cover.open_cover",
    ]);
  });
});
