import { describe, expect, it } from "vitest";
import {
  IGNORED_CONTROLLERS_MAX,
  normalizeMatterId,
  parseIgnoredControllers,
} from "./ignored-controllers.js";

describe("normalizeMatterId", () => {
  it("takes decimal, 0x hex and bigint, returns decimal", () => {
    expect(normalizeMatterId("81985529216486895")).toBe("81985529216486895");
    expect(normalizeMatterId("0x0123456789abcdef")).toBe("81985529216486895");
    expect(normalizeMatterId(BigInt("0x0123456789ABCDEF"))).toBe(
      "81985529216486895",
    );
    expect(normalizeMatterId(" 42 ")).toBe("42");
    expect(normalizeMatterId(42)).toBe("42");
  });

  it("keeps a 64-bit id that a JSON number would round", () => {
    expect(normalizeMatterId("0x1122334455667788")).toBe("1234605616436508552");
    expect(normalizeMatterId("18446744073709551615")).toBe(
      "18446744073709551615",
    );
  });

  it("rejects 0, overflow, unprefixed hex and garbage", () => {
    expect(normalizeMatterId("0")).toBeUndefined();
    expect(normalizeMatterId("18446744073709551616")).toBeUndefined();
    expect(normalizeMatterId("0x10000000000000000")).toBeUndefined();
    expect(normalizeMatterId("123456789abcdef")).toBeUndefined();
    expect(normalizeMatterId("-5")).toBeUndefined();
    expect(normalizeMatterId(1.5)).toBeUndefined();
    expect(normalizeMatterId(undefined)).toBeUndefined();
    expect(normalizeMatterId({})).toBeUndefined();
  });
});

describe("parseIgnoredControllers", () => {
  it("normalizes ids, trims labels and drops a repeated controller", () => {
    expect(
      parseIgnoredControllers([
        { fabricId: "0x1122334455667788", nodeId: "0x10", label: " Kitchen " },
        { fabricId: "1234605616436508552", nodeId: "16", label: "again" },
        { fabricId: "1234605616436508552", nodeId: "17", label: "  " },
      ]),
    ).toEqual({
      value: [
        { fabricId: "1234605616436508552", nodeId: "16", label: "Kitchen" },
        { fabricId: "1234605616436508552", nodeId: "17" },
      ],
    });
  });

  it("rejects what is not a list of valid entries", () => {
    expect(parseIgnoredControllers({})).toHaveProperty("error");
    expect(parseIgnoredControllers([null])).toHaveProperty("error");
    expect(parseIgnoredControllers([{ nodeId: "16" }])).toHaveProperty("error");
    expect(
      parseIgnoredControllers([{ fabricId: "1", nodeId: "0" }]),
    ).toHaveProperty("error");
    expect(
      parseIgnoredControllers([{ fabricId: "1", nodeId: "2", label: 3 }]),
    ).toHaveProperty("error");
    expect(
      parseIgnoredControllers([
        { fabricId: "1", nodeId: "2", label: "x".repeat(65) },
      ]),
    ).toHaveProperty("error");
    const tooMany = Array.from(
      { length: IGNORED_CONTROLLERS_MAX + 1 },
      (_, i) => ({
        fabricId: "1",
        nodeId: String(i + 1),
      }),
    );
    expect(parseIgnoredControllers(tooMany)).toHaveProperty("error");
  });

  it("accepts an empty list", () => {
    expect(parseIgnoredControllers([])).toEqual({ value: [] });
  });
});
