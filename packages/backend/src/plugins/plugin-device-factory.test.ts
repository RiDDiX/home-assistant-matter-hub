import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Environment, VariableService } from "@matter/general";
import { Endpoint, VendorId } from "@matter/main";
import { DoorLock, Thermostat } from "@matter/main/clusters";
import { LocalActorContext, ServerNode } from "@matter/main/node";
import { FabricIndex } from "@matter/main/types";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AggregatorEndpoint } from "../matter/endpoints/aggregator-endpoint.js";
import { BridgeDataProvider } from "../services/bridges/bridge-data-provider.js";
import { createPluginEndpointType } from "./plugin-device-factory.js";

// Mounts a plugin device type and pushes state the way the endpoint manager
// does for updateDeviceState.

let dir: string;
let server: ServerNode | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hamh-plugin-factory-"));
});

afterEach(async () => {
  await server?.close().catch(() => {});
  server = undefined;
  rmSync(dir, { recursive: true, force: true });
});

async function mount(deviceType: string, clusters: Record<string, object>) {
  const env = new Environment("test", Environment.default);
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
  server = await ServerNode.create({
    // biome-ignore lint/suspicious/noExplicitAny: env valid at runtime
    environment: env as any,
    id: "plugin-factory-node",
    network: { port: 0 },
    commissioning: { passcode: 20202021, discriminator: 3840 },
    basicInformation: { vendorId: VendorId(0xfff1), productId: 0x8000 },
  });
  const aggregator = new AggregatorEndpoint("aggregator");
  await server.add(aggregator);
  const endpoint = new Endpoint(
    createPluginEndpointType(deviceType)!.set({
      pluginDevice: {
        device: { id: "d", name: "d", deviceType, clusters: [] },
        pluginName: "p",
      },
      ...clusters,
    }),
    { id: "plugin_d" },
  );
  await aggregator.add(endpoint);
  return {
    // biome-ignore lint/suspicious/noExplicitAny: dynamic cluster access
    state: () => endpoint.state as any,
    // biome-ignore lint/suspicious/noExplicitAny: dynamic cluster access
    events: endpoint.events as any,
    push: (clusterId: string, attributes: object) =>
      endpoint.setStateOf(endpoint.type.behaviors[clusterId], attributes),
    // a command as a paired controller sends it
    command: (clusterId: string, name: string, request: object = {}) =>
      LocalActorContext.act(
        "command",
        (context) =>
          // biome-ignore lint/suspicious/noExplicitAny: dynamic cluster access
          (endpoint.agentFor(context) as any)[clusterId][name](request),
        { fabric: FabricIndex(1) } as never,
      ),
  };
}

describe("plugin device types", () => {
  it.each([
    "occupancy_sensor",
    "thermostat",
    "window_covering",
    "generic_switch",
  ])("%s still mounts without cluster config", async (type) => {
    await expect(mount(type, {})).resolves.toBeDefined();
  });

  it("occupancy_sensor reports the pushed occupancy", async () => {
    const { state, push } = await mount("occupancy_sensor", {
      occupancySensing: { occupancy: { occupied: true } },
    });
    expect(state().occupancySensing.occupancy).toEqual({ occupied: true });

    await push("occupancySensing", { occupancy: { occupied: false } });
    expect(state().occupancySensing.occupancy).toEqual({ occupied: false });
  });

  it("generic_switch turns pushed positions into press events", async () => {
    const { events, push } = await mount("generic_switch", {});
    const log: string[] = [];
    for (const name of ["initialPress", "shortRelease", "multiPressComplete"]) {
      events.switch[name].on(() => log.push(name));
    }

    await push("switch", { currentPosition: 1 });
    await push("switch", { currentPosition: 0 });
    await expect
      .poll(() => log, { timeout: 3000 })
      .toEqual(["initialPress", "shortRelease", "multiPressComplete"]);
  });

  it("thermostat reports its reading and takes setpoint and mode", async () => {
    const { state, push, command } = await mount("thermostat", {
      thermostat: { localTemperature: 2100, occupiedHeatingSetpoint: 2000 },
    });
    expect(state().thermostat.localTemperature).toBe(2100);
    await push("thermostat", { systemMode: Thermostat.SystemMode.Heat });
    await command("thermostat", "setpointRaiseLower", {
      mode: Thermostat.SetpointRaiseLowerMode.Heat,
      amount: 5,
    });
    expect(state().thermostat).toMatchObject({
      systemMode: Thermostat.SystemMode.Heat,
      occupiedHeatingSetpoint: 2050,
    });
  });

  it("window_covering reports its position and takes a target", async () => {
    const { state, push, command } = await mount("window_covering", {
      windowCovering: { currentPositionLiftPercent100ths: 10000 },
    });
    await command("windowCovering", "goToLiftPercentage", {
      liftPercent100thsValue: 2500,
    });
    expect(state().windowCovering.targetPositionLiftPercent100ths).toBe(2500);
    await push("windowCovering", { currentPositionLiftPercent100ths: 4000 });
    expect(state().windowCovering.currentPositionLiftPercent100ths).toBe(4000);
  });

  it("door_lock reports each pushed change and each command once", async () => {
    const { Locked, Unlocked, Unlatched, NotFullyLocked } = DoorLock.LockState;
    const { Lock, Unlock, Unlatch } = DoorLock.LockOperationType;
    const { Unspecified, Remote, Auto } = DoorLock.OperationSource;
    const { events, push, command, state } = await mount("door_lock", {
      doorLock: {
        lockType: DoorLock.LockType.DeadBolt,
        operatingMode: DoorLock.OperatingMode.Normal,
        actuatorEnabled: true,
      },
    });
    const log: unknown[] = [];
    events.doorLock.lockOperation.on((e: DoorLock.LockOperationEvent) => {
      log.push([e.lockOperationType, e.operationSource]);
    });
    const news = () => log.splice(0);

    await push("doorLock", { lockState: Locked });
    await push("doorLock", { lockState: NotFullyLocked });
    await push("doorLock", { lockState: Locked });
    expect(news()).toEqual([]);

    await push("doorLock", { lockState: NotFullyLocked });
    await push("doorLock", { lockState: Unlocked });
    await push("doorLock", { lockState: Unlatched });
    await push("doorLock", { lockState: Unlocked });
    expect(news()).toEqual([
      [Unlock, Unspecified],
      [Unlatch, Unspecified],
    ]);

    await command("doorLock", "lockDoor");
    // the plugin confirms what the command already set
    await push("doorLock", { lockState: Locked });
    expect(news()).toEqual([[Lock, Remote]]);
    await push("doorLock", { lockState: Unlocked });
    await command("doorLock", "lockDoor");
    expect(news()).toEqual([
      [Unlock, Unspecified],
      [Lock, Remote],
    ]);

    await command("doorLock", "unlockWithTimeout", { timeout: 1 });
    await expect
      .poll(() => state().doorLock.lockState, { timeout: 3000 })
      .toBe(Locked);
    expect(news()).toEqual([
      [Unlock, Remote],
      [Lock, Auto],
    ]);
  });
});
