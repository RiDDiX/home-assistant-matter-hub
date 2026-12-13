import type {
  CustomServiceArea,
  EntityMappingConfig,
  HomeAssistantEntityState,
  VacuumDeviceAttributes,
} from "@home-assistant-matter-hub/common";
import { Logger } from "@matter/general";
import type { Agent } from "@matter/main";
import { ServiceAreaBehavior } from "@matter/main/behaviors";
import { describe, expect, it, vi } from "vitest";
import type { HomeAssistantAction } from "../../../../../services/home-assistant/home-assistant-actions.js";
import {
  type CleaningSession,
  ROOM_MODE_BASE,
} from "../../../../behaviors/rvc-run-mode-server.js";
import { toAreaId } from "../utils/parse-vacuum-rooms.js";
import {
  buildSupportedModes,
  createVacuumRvcRunModeServer,
  customAreaModeLabels,
  customAreaModes,
  dispatchRoomClean,
  handleCustomServiceAreas,
} from "./vacuum-rvc-run-mode-server.js";

function session(): CleaningSession {
  return {
    activeAreas: [],
    completedAreas: new Set(),
    lastCurrentArea: null,
    loggedShortCircuits: new Set(),
    observedCleaning: false,
    pendingDispatches: [],
    cleanedAreaBaseline: null,
    parkedAreas: [],
    haCleaning: false,
  };
}

const areas: CustomServiceArea[] = [
  {
    name: "Kitchen",
    service: "xiaomi_home.vacuum_clean_room_ids",
    target: "vacuum.xiaomi_robot",
    batchDispatch: true,
    data: { room_ids: [1] },
  },
  {
    name: "Living Room",
    service: "xiaomi_home.vacuum_clean_room_ids",
    target: "vacuum.xiaomi_robot",
    batchDispatch: true,
    data: { room_ids: [2] },
  },
  {
    name: "Bedroom",
    service: "xiaomi_home.vacuum_clean_room_ids",
    target: "vacuum.xiaomi_robot",
    batchDispatch: true,
    data: { room_ids: [3] },
  },
];

describe("handleCustomServiceAreas", () => {
  it("sends nothing when no selected id is a custom area", () => {
    const s = session();
    expect(handleCustomServiceAreas([9], areas, s)).toBeUndefined();
    expect(s.pendingDispatches).toEqual([]);
  });

  it("keeps sequential dispatch as the default", () => {
    const s = session();
    const sequentialAreas: CustomServiceArea[] = areas.map(
      ({ batchDispatch: _batchDispatch, ...area }) => area,
    );

    const action = handleCustomServiceAreas([1, 2], sequentialAreas, s);

    expect(action).toEqual({
      action: "xiaomi_home.vacuum_clean_room_ids",
      target: "vacuum.xiaomi_robot",
      data: { room_ids: [1] },
    });
    expect(s.pendingDispatches).toEqual([
      {
        areaId: 2,
        action: {
          action: "xiaomi_home.vacuum_clean_room_ids",
          target: "vacuum.xiaomi_robot",
          data: { room_ids: [2] },
        },
      },
    ]);
  });

  it("combines batch area data into one call", () => {
    const s = session();

    const action = handleCustomServiceAreas([1, 2], areas, s);

    expect(action).toEqual({
      action: "xiaomi_home.vacuum_clean_room_ids",
      target: "vacuum.xiaomi_robot",
      data: {
        room_ids: [1, 2],
        selected_area_ids: [1, 2],
        selected_area_ids_csv: "1,2",
        selected_area_names: ["Kitchen", "Living Room"],
        selected_area_names_csv: "Kitchen,Living Room",
        selected_area_data: [{ room_ids: [1] }, { room_ids: [2] }],
      },
    });
    expect(s.pendingDispatches).toEqual([]);
  });

  it("concatenates nested room lists into one batch call (#367)", () => {
    const s = session();
    const nestedAreas: CustomServiceArea[] = [
      {
        name: "Kitchen",
        service: "vacuum.send_command",
        target: "vacuum.robot",
        batchDispatch: true,
        data: { params: { segments: [16] } },
      },
      {
        name: "Living Room",
        service: "vacuum.send_command",
        target: "vacuum.robot",
        batchDispatch: true,
        data: { params: { segments: [17] } },
      },
      {
        name: "Bedroom",
        service: "vacuum.send_command",
        target: "vacuum.robot",
        batchDispatch: true,
        data: { params: { segments: [18] } },
      },
    ];

    const action = handleCustomServiceAreas([1, 2, 3], nestedAreas, s);

    expect(action?.data).toMatchObject({
      params: { segments: [16, 17, 18] },
      selected_area_ids: [1, 2, 3],
    });
    expect(s.pendingDispatches).toEqual([]);
  });

  it("flattens mixed array/scalar room data without dropping rooms (#367)", () => {
    const s = session();
    const mixedAreas: CustomServiceArea[] = [
      {
        name: "Kitchen",
        service: "vacuum.send_command",
        target: "vacuum.robot",
        batchDispatch: true,
        data: { rooms: [16] },
      },
      {
        name: "Living Room",
        service: "vacuum.send_command",
        target: "vacuum.robot",
        batchDispatch: true,
        data: { rooms: 17 },
      },
    ];

    const action = handleCustomServiceAreas([1, 2], mixedAreas, s);

    expect(action?.data).toMatchObject({ rooms: [16, 17] });
    expect(s.pendingDispatches).toEqual([]);
  });

  it("combines primitive batch data as comma-separated values", () => {
    const s = session();
    const notifyAreas: CustomServiceArea[] = [
      {
        name: "Kitchen",
        service: "notify.send_message",
        target: "notify.xiaomi_vacuum",
        batchDispatch: true,
        data: { message: "6" },
      },
      {
        name: "Bedroom",
        service: "notify.send_message",
        target: "notify.xiaomi_vacuum",
        batchDispatch: true,
        data: { message: "3" },
      },
    ];

    const action = handleCustomServiceAreas([1, 2], notifyAreas, s);

    expect(action?.data).toMatchObject({
      message: "6,3",
      selected_area_ids_csv: "1,2",
      selected_area_names_csv: "Kitchen,Bedroom",
    });
  });
});

describe("buildSupportedModes disableCustomAreaRoomModes", () => {
  // biome-ignore lint/suspicious/noExplicitAny: custom-area branch never reads attributes
  const attributes = {} as any;

  it("registers one mode per custom area by default", () => {
    const modes = buildSupportedModes(attributes, false, areas, false);
    const labels = modes.map((m) => m.label);
    // Idle + Cleaning + one mode per area (sorted alphabetically)
    expect(labels).toEqual([
      "Idle",
      "Cleaning",
      "Bedroom",
      "Kitchen",
      "Living Room",
    ]);
  });

  it("drops the room modes when disableCustomAreaRoomModes is set", () => {
    const modes = buildSupportedModes(attributes, false, areas, true);
    expect(modes.map((m) => m.label)).toEqual(["Idle", "Cleaning"]);
    for (const area of areas) {
      expect(modes.some((m) => m.label === area.name)).toBe(false);
    }
  });
});

describe("custom area mode labels (#506)", () => {
  const area = (name: string, mapName?: string): CustomServiceArea => ({
    name,
    service: "script.x",
    mapName,
  });

  it("leaves unique names alone", () => {
    expect(customAreaModeLabels([area("Bath"), area("Hall")])).toEqual([
      "Bath",
      "Hall",
    ]);
  });

  it("appends the map to a name that repeats on another map", () => {
    expect(
      customAreaModeLabels([area("Bath", "Ground"), area("Bath", "Upstairs")]),
    ).toEqual(["Bath", "Bath (Upstairs)"]);
  });

  it("numbers a repeat that has no map, a reserved name and a long one", () => {
    const long = "x".repeat(70);
    const labels = customAreaModeLabels([
      area("Lawn"),
      area("Lawn"),
      area("Cleaning"),
      area(long),
    ]);
    expect(labels).toEqual([
      "Lawn",
      "Lawn 2",
      "Cleaning 3",
      `${"x".repeat(58)} 4`,
    ]);
    expect(new Set(labels).size).toBe(labels.length);
    expect(labels.every((l) => l.length <= 64)).toBe(true);
  });

  it("never hands out a label that is another area's real name", () => {
    expect(
      customAreaModeLabels([area("Lawn"), area("Lawn"), area("Lawn 2")]),
    ).toEqual(["Lawn", "Lawn 3", "Lawn 2"]);
    expect(
      customAreaModeLabels([
        area("Lawn", "A"),
        area("Lawn", "B"),
        area("Lawn (B)", "A"),
      ]),
    ).toEqual(["Lawn", "Lawn 2", "Lawn (B)"]);
  });

  it("survives a map name that is not a string", () => {
    // biome-ignore lint/suspicious/noExplicitAny: a hand edited config
    const broken = { name: "Lawn", service: "script.x", mapName: 2 } as any;
    expect(customAreaModeLabels([area("Lawn"), broken])).toEqual([
      "Lawn",
      "Lawn 2",
    ]);
  });

  it("orders the modes by label and keeps each label on its own area", () => {
    const modes = customAreaModes([
      { name: "Lawn - North", service: "script.north" },
      { name: "Lawn", service: "script.a", mapName: "A" },
      { name: "Lawn", service: "script.b", mapName: "B" },
    ]);
    const labels = modes.map((m) => m.label);
    expect(labels).toEqual([...labels].sort((a, b) => a.localeCompare(b)));
    expect(
      Object.fromEntries(modes.map((m) => [m.label, m.area.service])),
    ).toEqual({
      Lawn: "script.a",
      "Lawn (B)": "script.b",
      "Lawn - North": "script.north",
    });
  });

  it("keeps mode values, only labels change", () => {
    // biome-ignore lint/suspicious/noExplicitAny: custom-area branch never reads attributes
    const modes = buildSupportedModes({} as any, false, [
      area("Bath", "Ground"),
      area("Bath", "Upstairs"),
    ]);
    expect(modes.slice(2).map((m) => [m.mode, m.label])).toEqual([
      [101, "Bath"],
      [102, "Bath (Upstairs)"],
    ]);
  });
});

describe("buildSupportedModes room ids", () => {
  it("skips negative and repeated room ids instead of duplicating a mode", () => {
    const modes = buildSupportedModes({
      rooms: [
        { id: 16, name: "Kitchen" },
        { id: -100, name: "Hall" },
        { id: 16, name: "Pantry" },
        { id: 17, name: "Bedroom" },
      ],
    } as VacuumDeviceAttributes);
    expect(modes.map((m) => [m.mode, m.label])).toEqual([
      [0, "Idle"],
      [1, "Cleaning"],
      [117, "Bedroom"],
      [116, "Kitchen"],
    ]);
  });

  it("keeps every mode that fits and gives high and string ids a free one", () => {
    const modes = buildSupportedModes({
      rooms: { "0": "Den", "16": "Kitchen", "155": "Attic", "156": "Loft" },
    } as VacuumDeviceAttributes);
    expect(modes.map((m) => [m.mode, m.label])).toEqual([
      [0, "Idle"],
      [1, "Cleaning"],
      [255, "Attic"],
      [100, "Den"],
      [116, "Kitchen"],
      [254, "Loft"],
    ]);
    const named = buildSupportedModes({
      rooms: [
        { id: 16, name: "Kitchen" },
        { id: "studio", name: "Studio" },
      ],
    } as VacuumDeviceAttributes);
    expect(named.map((m) => [m.mode, m.label])).toEqual([
      [0, "Idle"],
      [1, "Cleaning"],
      [116, "Kitchen"],
      [238, "Studio"],
    ]);
  });

  it("warns once per skip list when vacuums are built alternately", () => {
    const warn = vi
      .spyOn(Logger.prototype, "warn")
      .mockImplementation(() => {});
    // The warn-once memory is module level, unique names keep reruns independent
    const tag = Math.random().toString(36).slice(2, 8);
    const vacuums = [
      [{ id: -5, name: `Den ${tag}` }],
      [
        { id: 20, name: `Attic ${tag}` },
        { id: 20, name: `Loft ${tag}` },
      ],
      [{ id: 21, name: `Office ${tag}` }],
    ];
    for (let i = 0; i < 3; i++) {
      for (const rooms of vacuums) {
        buildSupportedModes({ rooms } as VacuumDeviceAttributes);
      }
    }
    const skips = warn.mock.calls
      .map((c) => String(c[0]))
      .filter((m) => m.startsWith("Rooms dropped"));
    warn.mockRestore();
    expect(skips).toEqual([
      `Rooms dropped, room id negative or repeated: Den ${tag} (id -5)`,
      `Rooms dropped, room id negative or repeated: Loft ${tag} (id 20)`,
    ]);
  });
});

// Behaviour-parity guard: dispatchRoomClean is the pure helper extracted from
// the RvcRunMode start handler. Both the start path and the #355 room switches
// route through it, so these lock the exact HA action produced per integration.
describe("dispatchRoomClean", () => {
  const mapSelect = (state: string, options?: string[]) => ({
    state,
    attributes: options ? { options } : {},
  });

  function seam(states: Record<string, object>) {
    const calls: HomeAssistantAction[] = [];
    return {
      calls,
      callAction: (a: HomeAssistantAction) => {
        calls.push(a);
      },
      getState: (id: string) =>
        states[id] as HomeAssistantEntityState | undefined,
    };
  }

  function run(
    attributes: Record<string, unknown>,
    mapping: EntityMappingConfig | undefined,
    entityId: string,
    selectedAreas: number[],
    states: Record<string, object> = {
      "select.dreame_l10_selected_map": mapSelect("Other"),
    },
  ) {
    const s = seam(states);
    const result = dispatchRoomClean(
      attributes as VacuumDeviceAttributes,
      mapping,
      entityId,
      selectedAreas,
      s,
    );
    return { ...result, seamCalls: s.calls };
  }

  it("custom service areas: first action returned, rest queued as pending", () => {
    const customServiceAreas: CustomServiceArea[] = [
      { name: "Zone1", service: "script.zone1", target: "script.zone1" },
      { name: "Zone2", service: "script.zone2", target: "script.zone2" },
    ];
    const { action, pending } = run(
      {},
      { entityId: "vacuum.mow", customServiceAreas },
      "vacuum.mow",
      [1, 2],
    );
    expect(action).toEqual({
      action: "script.zone1",
      target: "script.zone1",
      data: undefined,
    });
    expect(pending).toEqual([
      {
        areaId: 2,
        action: {
          action: "script.zone2",
          target: "script.zone2",
          data: undefined,
        },
      },
    ]);
  });

  it("CLEAN_AREA: resolves selected ids to HA area ids", () => {
    const mapping: EntityMappingConfig = {
      entityId: "vacuum.x",
      cleanAreaRooms: [{ areaId: 10, name: "Office", haAreaId: "office" }],
    };
    const { action, pending } = run({}, mapping, "vacuum.x", [10]);
    expect(action).toEqual({
      action: "vacuum.clean_area",
      data: { cleaning_area_id: ["office"] },
    });
    expect(pending).toEqual([]);
  });

  it("roomEntities: button.press per segment, first fired, rest pending", () => {
    const roomEntities = ["button.seg_16", "button.seg_17"];
    const mapping: EntityMappingConfig = { entityId: "vacuum.x", roomEntities };
    const selected = roomEntities.map(toAreaId);
    const { action, pending } = run({}, mapping, "vacuum.roborock", selected);
    expect(action).toEqual({
      action: "button.press",
      target: "button.seg_16",
    });
    expect(pending).toEqual([
      {
        areaId: selected[1],
        action: { action: "button.press", target: "button.seg_17" },
      },
    ]);
  });

  it("valetudo: mqtt.publish segment action", () => {
    const { action, pending } = run(
      {},
      undefined,
      "vacuum.valetudo_robot",
      [3],
    );
    expect(action?.action).toBe("mqtt.publish");
    expect(action?.target).toBe(false);
    const data = action?.data as { topic: string; payload: string };
    expect(data.topic).toBe(
      "valetudo/robot/MapSegmentationCapability/clean/set",
    );
    expect(JSON.parse(data.payload).segment_ids).toEqual(["3"]);
    expect(pending).toEqual([]);
  });

  it("valetudo: a renamed entity uses the mapped identifier", () => {
    const { action } = run(
      { rooms: { "16": "Kitchen" } },
      { entityId: "vacuum.roboter", valetudoIdentifier: "RobotX" },
      "vacuum.roboter",
      [16],
    );
    expect(action?.action).toBe("mqtt.publish");
    const data = action?.data as { topic: string; payload: string };
    expect(data.topic).toBe(
      "valetudo/RobotX/MapSegmentationCapability/clean/set",
    );
    expect(JSON.parse(data.payload).segment_ids).toEqual(["16"]);
  });

  it("valetudo: drops a segment id the vacuum does not have", () => {
    const rooms = { rooms: { "3": "A", "4": "B" } };
    const { action } = run(rooms, undefined, "vacuum.valetudo_robot", [3, 9]);
    const data = action?.data as { payload: string };
    expect(JSON.parse(data.payload).segment_ids).toEqual(["3"]);
    const stale = run(rooms, undefined, "vacuum.valetudo_robot", [9]);
    expect(stale.action).toBeUndefined();
  });

  it("dreame: clean_segment plus multi-floor pre-select through the seam", () => {
    const attributes = {
      rooms: { Main: [{ id: 1, name: "Kitchen" }] },
    };
    const { action, seamCalls } = run(
      attributes,
      undefined,
      "vacuum.dreame_l10",
      [toAreaId(1)],
    );
    expect(action).toEqual({
      action: "dreame_vacuum.vacuum_clean_segment",
      data: { segments: 1 },
    });
    expect(seamCalls).toEqual([
      {
        action: "select.select_option",
        target: "select.dreame_l10_selected_map",
        data: { option: "Main" },
      },
    ]);
  });

  it("dreame: one map cleans without a map select", () => {
    const attributes = {
      rooms: { Main: [{ id: 1, name: "Kitchen" }] },
    };
    const { action, seamCalls } = run(
      attributes,
      undefined,
      "vacuum.dreame_x",
      [toAreaId(1)],
    );
    expect(action).toEqual({
      action: "dreame_vacuum.vacuum_clean_segment",
      data: { segments: 1 },
    });
    expect(seamCalls).toEqual([]);
  });

  const twoMaps = {
    rooms: {
      Ground: [{ id: 1, name: "Kitchen" }],
      Upper: [{ id: 1, name: "Bedroom" }],
    },
  };

  it("dreame: several maps without a map select send nothing", () => {
    const { action, pending, seamCalls } = run(
      twoMaps,
      undefined,
      "vacuum.dreame_x",
      [toAreaId(1)],
    );
    expect(action).toBeUndefined();
    expect(pending).toEqual([]);
    expect(seamCalls).toEqual([]);
  });

  it("dreame: several maps and an unavailable map select send nothing", () => {
    const { action, seamCalls } = run(
      twoMaps,
      undefined,
      "vacuum.dreame_x",
      [toAreaId(1)],
      { "select.dreame_x_selected_map": mapSelect("unavailable") },
    );
    expect(action).toBeUndefined();
    expect(seamCalls).toEqual([]);
  });

  it("dreame: a map the select does not offer sends nothing", () => {
    const { action, seamCalls } = run(
      twoMaps,
      undefined,
      "vacuum.dreame_x",
      [toAreaId(1)],
      { "select.dreame_x_selected_map": mapSelect("Upper", ["Upper"]) },
    );
    expect(action).toBeUndefined();
    expect(seamCalls).toEqual([]);
  });

  it("dreame: already on the room's map cleans without a switch", () => {
    const { action, seamCalls } = run(
      twoMaps,
      undefined,
      "vacuum.dreame_x",
      [toAreaId(1)],
      {
        "select.dreame_x_selected_map": mapSelect("Ground", [
          "Ground",
          "Upper",
        ]),
      },
    );
    expect(action).toEqual({
      action: "dreame_vacuum.vacuum_clean_segment",
      data: { segments: 1 },
    });
    expect(seamCalls).toEqual([]);
  });

  it("roborock/xiaomi: send_command app_segment_clean", () => {
    const attributes = { rooms: { "16": "Kitchen", "17": "Bedroom" } };
    const { action, pending } = run(attributes, undefined, "vacuum.s6", [16]);
    expect(action).toEqual({
      action: "vacuum.send_command",
      data: { command: "app_segment_clean", params: [16] },
    });
    expect(pending).toEqual([]);
  });

  it("ecovacs: send_command spot_area with comma-joined room ids", () => {
    const attributes = { rooms: { kitchen: 4, bedroom: 8 } };
    const { action } = run(attributes, undefined, "vacuum.deebot", [4, 8]);
    expect(action).toEqual({
      action: "vacuum.send_command",
      data: {
        command: "spot_area",
        params: { mapID: 0, cleanings: 1, rooms: "4,8" },
      },
    });
  });

  it("unknown integration: some rooms send nothing, every room is a whole clean", () => {
    const attributes = { rooms: { "1": "Kitchen", notnum: "Studio" } };
    const some = run(attributes, undefined, "vacuum.mystery", [1]);
    expect(some.action).toBeUndefined();
    expect(some.pending).toEqual([]);
    const every = run(attributes, undefined, "vacuum.mystery", [
      toAreaId("notnum"),
      1,
    ]);
    expect(every.action).toEqual({ action: "vacuum.start" });
    // "Room 2" is hidden from controllers, vacuum.start would clean it too
    const hidden = run(
      { rooms: { "1": "Kitchen", "2": "Room 2", notnum: "Studio" } },
      undefined,
      "vacuum.mystery",
      [toAreaId("notnum"), 1],
    );
    expect(hidden.action).toBeUndefined();
  });

  it("no matching room sends nothing", () => {
    const { action } = run(
      { rooms: { "16": "Kitchen" } },
      undefined,
      "vacuum.s6",
      [999],
    );
    expect(action).toBeUndefined();
  });

  it("a stale room button or HA area id sends nothing, also when the attributes have that room", () => {
    const buttonMapping: EntityMappingConfig = {
      entityId: "vacuum.x",
      roomEntities: ["button.seg_16"],
    };
    const areaMapping: EntityMappingConfig = {
      entityId: "vacuum.x",
      cleanAreaRooms: [{ areaId: 10, name: "Office", haAreaId: "office" }],
    };
    for (const attributes of [
      {},
      { rooms: { "16": "Kitchen", "17": "Hall" } },
    ]) {
      const buttons = run(attributes, buttonMapping, "vacuum.roborock", [17]);
      expect(buttons.action).toBeUndefined();
      const areas = run(attributes, areaMapping, "vacuum.x", [16]);
      expect(areas.action).toBeUndefined();
    }
    const rooms = { rooms: { "16": "Kitchen" } };
    expect(
      run(rooms, buttonMapping, "vacuum.roborock", [toAreaId("button.seg_16")])
        .action,
    ).toEqual({ action: "button.press", target: "button.seg_16" });
    expect(run(rooms, areaMapping, "vacuum.x", [10]).action).toEqual({
      action: "vacuum.clean_area",
      data: { cleaning_area_id: ["office"] },
    });
  });

  it("a vacuum without rooms starts its default Home area", () => {
    const { action } = run({}, undefined, "vacuum.plain", [1]);
    expect(action).toEqual({ action: "vacuum.start" });
  });
});

describe("run mode config start", () => {
  const { start } = (
    createVacuumRvcRunModeServer({} as VacuumDeviceAttributes)
      .defaults as unknown as {
      config: { start: (value: undefined, agent: Agent) => unknown };
    }
  ).config;

  function agentWith(serviceArea: unknown, attributes: object) {
    const homeAssistant = {
      entityId: "vacuum.murre",
      endpoint: {},
      entity: { state: { attributes } },
      state: { mapping: {} },
      callAction: () => {},
    };
    return {
      get: (type: unknown) => {
        if (type !== ServiceAreaBehavior) return homeAssistant;
        if (!serviceArea) throw new Error("no ServiceArea");
        return serviceArea;
      },
    } as unknown as Agent;
  }

  it("lets a throw in the room dispatch through", () => {
    const attributes = {
      get rooms(): never {
        throw new Error("dispatch failed");
      },
    };
    const agent = agentWith({ state: { selectedAreas: [4] } }, attributes);
    expect(() => start(undefined, agent)).toThrow("dispatch failed");
  });

  it("starts a plain clean without a ServiceArea behavior", () => {
    expect(start(undefined, agentWith(undefined, {}))).toEqual({
      action: "vacuum.start",
    });
  });
});

describe("run mode config cleanRoom", () => {
  const { cleanRoom } = (
    createVacuumRvcRunModeServer({} as VacuumDeviceAttributes)
      .defaults as unknown as {
      config: { cleanRoom: (mode: number, agent: Agent) => unknown };
    }
  ).config;

  const twoMaps = {
    rooms: {
      Ground: [{ id: 1, name: "Kitchen" }],
      Upper: [{ id: 1, name: "Bedroom" }],
    },
  };

  function clean(
    entityId: string,
    attributes: object,
    mode: number,
    mapping: Partial<EntityMappingConfig> = {},
    states: Record<string, object> = {},
  ) {
    const calls: HomeAssistantAction[] = [];
    const homeAssistant = {
      entity: { entity_id: entityId, state: { attributes } },
      state: { mapping },
      callAction: (a: HomeAssistantAction) => calls.push(a),
    };
    const agent = {
      get: () => homeAssistant,
      env: {
        get: () => ({
          getState: (id: string) => states[id],
        }),
      },
    } as unknown as Agent;
    return { action: cleanRoom(mode, agent), calls };
  }

  it("sends nothing for a room that is gone", () => {
    const { action, calls } = clean(
      "vacuum.s6",
      { rooms: { "16": "Kitchen" } },
      ROOM_MODE_BASE + 999,
    );
    expect(action).toBeUndefined();
    expect(calls).toEqual([]);
  });

  it("valetudo: a renamed entity uses the mapped identifier", () => {
    const { action } = clean(
      "vacuum.roboter",
      { rooms: { "16": "Kitchen" } },
      ROOM_MODE_BASE + 16,
      { valetudoIdentifier: "RobotX" },
    );
    expect(action).toMatchObject({
      action: "mqtt.publish",
      data: { topic: "valetudo/RobotX/MapSegmentationCapability/clean/set" },
    });
  });

  it("valetudo: sends nothing for a mode of an unknown room", () => {
    const { action } = clean(
      "vacuum.valetudo_robot",
      { rooms: { "3": "A" } },
      ROOM_MODE_BASE + 7,
    );
    expect(action).toBeUndefined();
  });

  it("dreame: a floor-2 room mode cleans the original segment id", () => {
    const attributes = {
      rooms: {
        Ground: [
          { id: 1, name: "Kitchen" },
          { id: 2, name: "Hall" },
        ],
        Upper: [
          { id: 1, name: "Bedroom" },
          { id: 2, name: "Bath" },
        ],
      },
    };
    const modes = buildSupportedModes(attributes as VacuumDeviceAttributes);
    expect(modes.map((m) => [m.mode, m.label])).toEqual([
      [0, "Idle"],
      [1, "Cleaning"],
      [173, "Bath"],
      [174, "Bedroom"],
      [102, "Hall"],
      [101, "Kitchen"],
    ]);
    const { action } = clean(
      "vacuum.dreame_x",
      attributes,
      173,
      {},
      {
        "select.dreame_x_selected_map": { state: "Upper", attributes: {} },
      },
    );
    expect(action).toEqual({
      action: "dreame_vacuum.vacuum_clean_segment",
      data: { segments: 2 },
    });
  });

  it("sends nothing for an integration without a room clean", () => {
    const { action } = clean(
      "vacuum.mystery",
      { rooms: { "1": "Kitchen", notnum: "Studio" } },
      ROOM_MODE_BASE + toAreaId(1),
    );
    expect(action).toBeUndefined();
  });

  it("sends nothing for a stale HA area or custom area mode", () => {
    const roborock = { rooms: { "16": "Kitchen" } };
    const areas = clean("vacuum.s6", roborock, ROOM_MODE_BASE + 16, {
      cleanAreaRooms: [{ areaId: 10, name: "Office", haAreaId: "office" }],
    });
    expect(areas.action).toBeUndefined();
    const custom = clean("vacuum.s6", roborock, ROOM_MODE_BASE + 16, {
      customServiceAreas: [{ name: "Zone", service: "script.zone" }],
    });
    expect(custom.action).toBeUndefined();
  });

  it("sends nothing on several maps without a map select", () => {
    const { action, calls } = clean(
      "vacuum.dreame_x",
      twoMaps,
      ROOM_MODE_BASE + toAreaId(1),
    );
    expect(action).toBeUndefined();
    expect(calls).toEqual([]);
  });

  it("cleans one map without a map select", () => {
    const { action, calls } = clean(
      "vacuum.dreame_x",
      { rooms: { Main: [{ id: 1, name: "Kitchen" }] } },
      ROOM_MODE_BASE + toAreaId(1),
    );
    expect(action).toEqual({
      action: "dreame_vacuum.vacuum_clean_segment",
      data: { segments: 1 },
    });
    expect(calls).toEqual([]);
  });

  it("switches maps through the select found on the device", () => {
    const { action, calls } = clean(
      "vacuum.dreame_x",
      twoMaps,
      174,
      { selectedMapEntity: "select.robot_selected_map" },
      { "select.robot_selected_map": { state: "Ground", attributes: {} } },
    );
    expect(calls).toEqual([
      {
        action: "select.select_option",
        target: "select.robot_selected_map",
        data: { option: "Upper" },
      },
    ]);
    expect(action).toEqual({
      action: "dreame_vacuum.vacuum_clean_segment",
      data: { segments: 1 },
    });
  });
});
