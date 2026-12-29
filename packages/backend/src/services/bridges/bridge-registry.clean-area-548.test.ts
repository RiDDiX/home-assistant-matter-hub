import { VacuumDeviceFeature } from "@home-assistant-matter-hub/common";
import { describe, expect, it, vi } from "vitest";
import { customAreaModes } from "../../matter/endpoints/legacy/vacuum/behaviors/vacuum-rvc-run-mode-server.js";
import type { HomeAssistantClient } from "../home-assistant/home-assistant-client.js";
import type { HomeAssistantRegistry } from "../home-assistant/home-assistant-registry.js";
import type { BridgeDataProvider } from "./bridge-data-provider.js";
import { BridgeRegistry } from "./bridge-registry.js";

// #548: HA allows vacuum/get_segments for admins only and logs an error on
// its side for every refused call.

const KITCHEN = { id: "0_16", name: "Kitchen" };
const BATH = { id: "0_17", name: "Bath" };
const HALL = { id: "0_18", name: "Hall" };

function sut(isAdmin: boolean | undefined) {
  const sent: string[] = [];
  const answer = {
    fails: false,
    platform: "roborock",
    // biome-ignore lint/suspicious/noExplicitAny: also answers HA never gives
    segments: { segments: [KITCHEN] } as any,
    options: {
      area_mapping: { kitchen: ["0_16"] } as Record<string, string[]>,
      last_seen_segments: [KITCHEN] as unknown,
    },
  };
  const client = {
    isAdmin,
    connection: {
      sendMessagePromise: async (message: { type: string }) => {
        sent.push(message.type);
        if (answer.fails) throw new Error("timeout");
        if (message.type === "config/entity_registry/get") {
          return {
            platform: answer.platform,
            options: { vacuum: answer.options },
          };
        }
        if (answer.segments instanceof Error) throw answer.segments;
        return answer.segments;
      },
    },
  } as unknown as HomeAssistantClient;
  const registry = {
    areas: new Map([
      ["kitchen", "Kitchen"],
      ["bath", "Bath"],
      ["hall", "Hall"],
    ]),
    devices: {},
    entities: {},
    labels: [],
    states: {},
  } as unknown as HomeAssistantRegistry;
  const dataProvider = {
    featureFlags: {},
    filter: { include: [], exclude: [], includeMode: "any" },
  } as unknown as BridgeDataProvider;
  return {
    registry: new BridgeRegistry(registry, dataProvider, client),
    sent,
    answer,
  };
}

describe("BridgeRegistry CLEAN_AREA segments (#548)", () => {
  it("skips get_segments for a non-admin user", async () => {
    const { registry, sent } = sut(false);
    const rooms = await registry.resolveCleanAreaRooms(
      "vacuum.robo",
      VacuumDeviceFeature.CLEAN_AREA,
    );
    expect(sent).not.toContain("vacuum/get_segments");
    expect(rooms.map((r) => r.name)).toEqual(["Kitchen"]);
  });

  it("asks for segments when admin or unknown", async () => {
    for (const isAdmin of [true, undefined]) {
      const { registry, sent } = sut(isAdmin);
      await registry.resolveCleanAreaRooms(
        "vacuum.robo",
        VacuumDeviceFeature.CLEAN_AREA,
      );
      expect(sent).toContain("vacuum/get_segments");
    }
  });
});

describe("BridgeRegistry CLEAN_AREA lookup that fails", () => {
  const ask = (registry: BridgeRegistry) =>
    registry.resolveCleanAreaRooms(
      "vacuum.robo",
      VacuumDeviceFeature.CLEAN_AREA,
    );

  it("keeps the areas it had", async () => {
    const { registry, answer } = sut(true);
    const rooms = await ask(registry);
    expect(rooms).toHaveLength(1);
    answer.fails = true;
    expect(await ask(registry)).toEqual(rooms);
    expect(registry.knownCleanAreaRooms("vacuum.robo")).toEqual(rooms);
  });

  it("forgets them once the vacuum has no area cleaning", async () => {
    const { registry } = sut(true);
    expect(await ask(registry)).toHaveLength(1);
    expect(await registry.resolveCleanAreaRooms("vacuum.robo", 0)).toEqual([]);
    expect(registry.knownCleanAreaRooms("vacuum.robo")).toBeUndefined();
  });

  it("tells that nothing is known and warns once until it works", async () => {
    // biome-ignore lint/suspicious/noExplicitAny: private logger
    const warn = vi.spyOn((BridgeRegistry as any).cleanAreaLogger, "warn");
    const { registry, answer } = sut(true);
    expect(registry.knownCleanAreaRooms("vacuum.robo")).toBeUndefined();
    answer.fails = true;
    expect(await ask(registry)).toEqual([]);
    expect(await ask(registry)).toEqual([]);
    expect(registry.knownCleanAreaRooms("vacuum.robo")).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    answer.fails = false;
    expect(await ask(registry)).toHaveLength(1);
    answer.fails = true;
    await ask(registry);
    expect(warn).toHaveBeenCalledTimes(2);
  });
});

describe("BridgeRegistry CLEAN_AREA rooms deleted on the robot (#262)", () => {
  async function areas(
    change: (answer: ReturnType<typeof sut>["answer"]) => void = () => {},
  ) {
    const { registry, answer, sent } = sut(true);
    answer.segments = { segments: [KITCHEN, HALL] };
    answer.options = {
      area_mapping: { kitchen: ["0_16"], bath: ["0_17"], hall: ["0_18"] },
      last_seen_segments: [KITCHEN, BATH, HALL],
    };
    change(answer);
    const rooms = await registry.resolveCleanAreaRooms(
      "vacuum.robo",
      VacuumDeviceFeature.CLEAN_AREA,
    );
    return { rooms, names: rooms.map((r) => r.name), sent };
  }
  const ALL = ["Bath", "Hall", "Kitchen"];

  it("leaves out an area whose room is gone", async () => {
    expect((await areas()).names).toEqual(["Hall", "Kitchen"]);
  });

  it("does not move the room modes of the others", async () => {
    const modes = (list: Awaited<ReturnType<typeof areas>>["rooms"]) =>
      Object.fromEntries(
        customAreaModes(list).map((m) => [m.label, m.position]),
      );
    const all = await areas((answer) => {
      answer.segments = { segments: [] };
    });
    expect(modes(all.rooms)).toEqual({ Bath: 1, Hall: 2, Kitchen: 3 });
    expect(modes((await areas()).rooms)).toEqual({ Hall: 2, Kitchen: 3 });
  });

  it("keeps an area while one of its rooms is there", async () => {
    const { names } = await areas((answer) => {
      answer.options.area_mapping.bath = ["0_17", "0_16"];
    });
    expect(names).toEqual(ALL);
  });

  it("keeps the last area, or the rooms of the robot would take over", async () => {
    const { names } = await areas((answer) => {
      answer.options.area_mapping = { bath: ["0_17"] };
    });
    expect(names).toEqual(["Bath"]);
  });

  it("gets along with an area that is not mapped to a list", async () => {
    const { names } = await areas((answer) => {
      answer.options.area_mapping = {
        kitchen: "0_16",
        bath: "0_17",
        hall: null,
      } as unknown as Record<string, string[]>;
    });
    expect(names).toEqual(["Kitchen"]);
  });

  it.each([
    ["no rooms", { segments: [] }],
    ["another shape", [KITCHEN, HALL]],
    ["nothing", null],
    ["an error", new Error("unknown command")],
    ["the rooms of another map", { segments: [{ id: "1_16", name: "Attic" }] }],
  ])("keeps all areas when the answer is %s", async (_, segments) => {
    const { names } = await areas((answer) => {
      answer.segments = segments;
    });
    expect(names).toEqual(ALL);
  });

  it("keeps all areas when no rooms were saved with them", async () => {
    const { names } = await areas((answer) => {
      answer.options.last_seen_segments = null;
    });
    expect(names).toEqual(ALL);
  });

  it("does not ask an integration whose ids do not name the map", async () => {
    const { names, sent } = await areas((answer) => {
      answer.platform = "matter";
    });
    expect(names).toEqual(ALL);
    expect(sent).not.toContain("vacuum/get_segments");
  });
});
