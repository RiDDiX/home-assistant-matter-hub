import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Environment, VariableService } from "@matter/general";
import { Endpoint, VendorId } from "@matter/main";
import { ServerNode } from "@matter/main/node";
import { StatusCode } from "@matter/main/types";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BridgeDataProvider } from "../../services/bridges/bridge-data-provider.js";
import {
  type HomeAssistantAction,
  HomeAssistantActions,
} from "../../services/home-assistant/home-assistant-actions.js";
import { AggregatorEndpoint } from "../endpoints/aggregator-endpoint.js";
import { createLegacyEndpointType } from "../endpoints/legacy/create-legacy-endpoint-type.js";
import { HomeAssistantEntityBehavior } from "./home-assistant-entity-behavior.js";
import { buildSupportedModes, findCurrentMode } from "./mode-select-server.js";
import { clampCurrentMode } from "./utils/clamp-current-mode.js";

describe("buildSupportedModes", () => {
  it("keeps mode labels stable for runtime option updates", () => {
    expect(buildSupportedModes(["Home", "Night"])).toEqual([
      { label: "Home", mode: 0, semanticTags: [] },
      { label: "Night", mode: 1, semanticTags: [] },
    ]);
  });

  it("truncates labels to the Matter string limit", () => {
    expect(buildSupportedModes(["a".repeat(100)])[0].label).toBe(
      "a".repeat(64),
    );
  });

  it("cuts labels by UTF-8 bytes", () => {
    const label = buildSupportedModes(["\u5ba2".repeat(40)])[0].label;
    expect(label).toBe("\u5ba2".repeat(21));
  });

  it("keeps labels unique when the byte cut makes two options equal", () => {
    const long = "a".repeat(64);
    const cjk = "\u5ba2".repeat(21);
    const options = [`${long}x`, `${long}y`, `${cjk}\u5ba2A`, `${cjk}\u5ba2B`];
    const labels = buildSupportedModes(options).map((m) => m.label);
    expect(labels).toEqual([
      long,
      `${"a".repeat(62)} 2`,
      cjk,
      `${"\u5ba2".repeat(20)} 2`,
    ]);
    for (const label of labels) {
      expect(Buffer.byteLength(label)).toBeLessThanOrEqual(64);
    }
    expect(findCurrentMode(options, `${cjk}\u5ba2B`)).toBe(3);
  });

  it("caps the list at 255 modes and falls back for options beyond it", () => {
    const options = Array.from({ length: 300 }, (_, i) => `Option ${i}`);
    const modes = buildSupportedModes(options);
    expect(modes).toHaveLength(255);
    expect(modes[254]).toMatchObject({ label: "Option 254", mode: 254 });
    expect(findCurrentMode(options, "option 254")).toBe(254);
    expect(findCurrentMode(options, "Option 299")).toBe(0);
    expect(findCurrentMode(options, undefined)).toBe(0);
  });
});

describe("clampCurrentMode", () => {
  const supportedModes = [{ mode: 0 }, { mode: 1 }, { mode: 2 }];

  it("replaces a mode that left the list", () => {
    const state = { supportedModes, currentMode: 5 };
    clampCurrentMode(state, 0);
    expect(state.currentMode).toBe(0);
  });

  it("keeps a mode that is still listed", () => {
    const state = { supportedModes, currentMode: 2 };
    clampCurrentMode(state, 0);
    expect(state.currentMode).toBe(2);
  });
});

describe("mode select endpoint", () => {
  let dir: string;
  let env: Environment;
  let calls: HomeAssistantAction[];
  let server: ServerNode | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "hamh-mode-select-"));
    env = new Environment("test", Environment.default);
    env.get(VariableService).set("storage.path", dir);
    calls = [];
    env.set(HomeAssistantActions, {
      call: (a: HomeAssistantAction) => calls.push(a),
      // biome-ignore lint/suspicious/noExplicitAny: test stub
    } as any);
    env.set(
      BridgeDataProvider,
      new BridgeDataProvider({
        id: "b",
        name: "b",
        port: 0,
        filter: { include: [], exclude: [], includeMode: "any" },
        featureFlags: {},
        basicInformation: {
          vendorId: 0xfff1,
          vendorName: "riddix",
          productName: "MatterHub",
          productLabel: "Home Assistant Matter Hub",
          hardwareVersion: 1,
          softwareVersion: 1,
          // biome-ignore lint/suspicious/noExplicitAny: test fixture
        } as any,
        // biome-ignore lint/suspicious/noExplicitAny: test fixture
      } as any),
    );
  });

  afterEach(async () => {
    await server?.close().catch(() => {});
    server = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  const entity = (options: string[], state: string) => ({
    entity_id: "select.mode",
    state: { entity_id: "select.mode", state, attributes: { options } },
  });

  async function start(options: string[], state: string) {
    const type = createLegacyEndpointType(entity(options, state) as never, {
      entityId: "select.mode",
    })!;
    server = await ServerNode.create({
      // biome-ignore lint/suspicious/noExplicitAny: env valid at runtime
      environment: env as any,
      id: "mode-select-node",
      network: { port: 0 },
      commissioning: { passcode: 20202021, discriminator: 3840 },
      basicInformation: { vendorId: VendorId(0xfff1), productId: 0x8000 },
    });
    const aggregator = new AggregatorEndpoint("aggregator");
    await server.add(aggregator);
    const endpoint = new Endpoint(type, { id: "s" });
    await aggregator.add(endpoint);
    return endpoint;
  }

  function changeToMode(endpoint: Endpoint, newMode: number) {
    return endpoint.act(async (agent) => {
      // biome-ignore lint/suspicious/noExplicitAny: drive the controller command
      await (agent as any).modeSelect.changeToMode({ newMode });
    });
  }

  it("restarts with the stored mode gone instead of failing the endpoint", async () => {
    const first = await start(["a", "b", "c", "d", "e", "f"], "a");
    // A seeded value is not stored, a runtime change is
    await first.set({ modeSelect: { currentMode: 5 } });
    await server?.close();

    const second = await start(["a", "b", "c"], "b");
    // biome-ignore lint/suspicious/noExplicitAny: read cluster state
    expect((second.state as any).modeSelect.currentMode).toBe(1);
  });

  it.each([
    "unavailable",
    "Unknown",
  ])("keeps the last mode and sends nothing while %s", async (sentinel) => {
    const endpoint = await start(["a", "b", "c"], "c");
    await endpoint.setStateOf(HomeAssistantEntityBehavior, {
      entity: entity([sentinel], sentinel) as never,
    });
    // biome-ignore lint/suspicious/noExplicitAny: read cluster state
    const modeSelect = (endpoint.state as any).modeSelect;
    expect(modeSelect.currentMode).toBe(2);
    expect(modeSelect.supportedModes).toHaveLength(3);

    await expect(changeToMode(endpoint, 0)).rejects.toMatchObject({
      code: StatusCode.InvalidCommand,
    });
    expect(calls).toEqual([]);
    expect(modeSelect.currentMode).toBe(2);
  });

  it("rejects an unknown mode and sends nothing", async () => {
    const endpoint = await start(["a", "b", "c"], "a");
    await expect(changeToMode(endpoint, 3)).rejects.toMatchObject({
      code: StatusCode.InvalidCommand,
    });
    expect(calls).toEqual([]);
    // biome-ignore lint/suspicious/noExplicitAny: read cluster state
    expect((endpoint.state as any).modeSelect.currentMode).toBe(0);
  });

  it("sends the option and sets the mode", async () => {
    const endpoint = await start(["a", "b", "c"], "a");
    await changeToMode(endpoint, 2);
    expect(calls).toEqual([
      {
        action: "select.select_option",
        data: { option: "c" },
      },
    ]);
    // biome-ignore lint/suspicious/noExplicitAny: read cluster state
    expect((endpoint.state as any).modeSelect.currentMode).toBe(2);
  });

  it("keeps the mode when the call throws", async () => {
    const endpoint = await start(["a", "b", "c"], "a");
    env.set(HomeAssistantActions, {
      call: () => {
        throw new Error("down");
      },
      // biome-ignore lint/suspicious/noExplicitAny: test stub
    } as any);
    // Caught inside so the transaction commits instead of rolling back
    await endpoint.act((agent) => {
      expect(() =>
        // biome-ignore lint/suspicious/noExplicitAny: drive the controller command
        (agent as any).modeSelect.changeToMode({ newMode: 1 }),
      ).toThrow("down");
    });
    // biome-ignore lint/suspicious/noExplicitAny: read cluster state
    expect((endpoint.state as any).modeSelect.currentMode).toBe(0);
  });

  it("follows changed options while the state is unknown", async () => {
    const endpoint = await start(["a", "b", "c"], "c");
    await endpoint.setStateOf(HomeAssistantEntityBehavior, {
      entity: entity(["x", "y"], "unknown") as never,
    });
    // biome-ignore lint/suspicious/noExplicitAny: read cluster state
    const modeSelect = (endpoint.state as any).modeSelect;
    expect(modeSelect.supportedModes).toHaveLength(2);
    expect(modeSelect.currentMode).toBe(0);
  });

  it("keeps the last mode while the state is unknown", async () => {
    const endpoint = await start(["a", "b", "c"], "c");
    await endpoint.setStateOf(HomeAssistantEntityBehavior, {
      entity: entity(["a", "b", "c"], "unknown") as never,
    });
    // biome-ignore lint/suspicious/noExplicitAny: read cluster state
    expect((endpoint.state as any).modeSelect.currentMode).toBe(2);
  });
});
