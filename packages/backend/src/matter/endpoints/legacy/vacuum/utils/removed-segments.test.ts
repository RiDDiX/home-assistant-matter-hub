import { describe, expect, it } from "vitest";
import { removedSegments } from "./removed-segments.js";

type Rooms = Record<string, string>;
const list = (rooms: Rooms) =>
  Object.entries(rooms).map(([id, name]) => ({ id, name }));

const DOWN = { "0_16": "Kitchen", "0_17": "Bath", "0_18": "Hall" };
const UP = { "1_16": "Bedroom", "1_17": "Office", "1_18": "Attic" };
const NO_BATH = { "0_16": "Kitchen", "0_18": "Hall" };

function removed(
  current: Rooms,
  lastSeen: Rooms = { ...DOWN, ...UP },
  mapped: string[] = Object.keys({ ...DOWN, ...UP }),
  platform = "roborock",
) {
  return [...removedSegments(platform, mapped, list(lastSeen), list(current))];
}

describe("removedSegments", () => {
  it("finds a room deleted on either map", () => {
    expect(removed({ ...NO_BATH, "1_17": "Office", "1_18": "Attic" })).toEqual([
      "0_17",
      "1_16",
    ]);
  });

  it("finds one that was already gone when the areas were saved again", () => {
    expect(removed(NO_BATH, NO_BATH, ["0_16", "0_17"])).toEqual(["0_17"]);
  });

  it("keeps the rooms of a map the robot does not report", () => {
    expect(removed(DOWN)).toEqual([]);
    expect(removed(UP)).toEqual([]);
    expect(removed({})).toEqual([]);
  });

  it("keeps the rooms when the areas were saved on another map", () => {
    expect(removed(UP, UP)).toEqual([]);
    expect(removed(DOWN, UP)).toEqual([]);
  });

  it("keeps the rooms of a map that has changed otherwise", () => {
    // the other floor under this map, or a new map in its place
    expect(removed({ "0_16": "Bedroom", "0_17": "Office" })).toEqual([]);
    expect(removed({ "0_21": "Kitchen", "0_22": "Bath" })).toEqual([]);
    // the bath got a new id, or the name of another room
    expect(removed(NO_BATH)).toEqual(["0_17"]);
    expect(removed({ ...NO_BATH, "0_21": "Bath" })).toEqual([]);
    expect(removed({ "0_16": "Kitchen", "0_18": "Bath" })).toEqual([]);
  });

  it("keeps the rooms when half of the map is missing", () => {
    expect(removed({ "0_16": "Kitchen" })).toEqual([]);
    expect(removed({ "0_16": "Kitchen" }, DOWN, ["0_17"])).toEqual([]);
    const seen = { "0_16": "Kitchen", "0_17": "Bath" };
    expect(removed({ "0_16": "Kitchen" }, seen, ["0_17"])).toEqual([]);
    // rooms without an area count
    const more = { ...DOWN, "0_19": "Pantry", "0_20": "Study" };
    expect(removed(NO_BATH, more, ["0_17"])).toEqual([]);
    // so do areas left over from an earlier map
    expect(removed(seen, seen, ["0_16", "0_5"])).toEqual(["0_5"]);
    expect(removed(seen, seen, ["0_16", "0_5", "0_6"])).toEqual([]);
  });

  it.each([
    "roborock",
    "ecovacs",
    "electrolux",
    "dreame_vacuum",
  ])("reads the map of %s from the start of the id", (platform) => {
    const now = { a1_1: "Kitchen", a1_2: "Hall" };
    const seen = { ...now, a1_3: "Bath", b2_3: "Attic" };
    expect(removed(now, seen, Object.keys(seen), platform)).toEqual(["a1_3"]);
  });

  it("reads the map of a Roomba from the end of the id", () => {
    const now = { "3:rid:AB1": "Kitchen", "4:rid:AB1": "Hall" };
    const seen = { ...now, "1:zid:AB1": "Couch", "1:zid:CD2": "Attic" };
    expect(removed(now, seen, Object.keys(seen), "roomba_rest980")).toEqual([
      "1:zid:AB1",
    ]);
  });

  it("keeps rooms whose id does not name the map", () => {
    // Roborock Q10 reports the current map only, Matter and MQTT have no map
    const now = { "1": "Kitchen", "2": "Hall" };
    const seen = { ...now, "3": "Bath" };
    for (const platform of ["roborock", "matter", "mqtt"]) {
      expect(removed(now, seen, Object.keys(seen), platform)).toEqual([]);
    }
    expect(removed(NO_BATH, DOWN, Object.keys(DOWN), "other")).toEqual([]);
  });
});
