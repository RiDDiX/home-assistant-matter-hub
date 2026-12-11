import { describe, expect, it } from "vitest";
import {
  IGNORED_CONTROLLERS_MAX,
  normalizeCompressedFabricId,
  normalizeMatterId,
  parseIgnoredController,
  parseIgnoredControllers,
} from "./ignored-controllers.js";

const FABRIC = "a5304e53616f4273";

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

describe("normalizeCompressedFabricId", () => {
  it("writes the id as matter.js logs it", () => {
    expect(normalizeCompressedFabricId(FABRIC)).toBe(FABRIC);
    expect(normalizeCompressedFabricId(` 0x${FABRIC.toUpperCase()} `)).toBe(
      FABRIC,
    );
    expect(normalizeCompressedFabricId(BigInt(`0x${FABRIC}`))).toBe(FABRIC);
    expect(normalizeCompressedFabricId("abc")).toBe("0000000000000abc");
  });

  it("rejects decimal numbers, overflow and garbage", () => {
    expect(normalizeCompressedFabricId(12345)).toBeUndefined();
    expect(normalizeCompressedFabricId("0x10000000000000000")).toBeUndefined();
    expect(normalizeCompressedFabricId("xyz")).toBeUndefined();
    expect(normalizeCompressedFabricId("")).toBeUndefined();
    expect(normalizeCompressedFabricId(undefined)).toBeUndefined();
  });
});

describe("parseIgnoredControllers", () => {
  it("normalizes ids, trims labels and drops a repeated controller", () => {
    expect(
      parseIgnoredControllers([
        {
          compressedFabricId: `0x${FABRIC.toUpperCase()}`,
          nodeId: "0x10",
          label: " Kitchen ",
        },
        { compressedFabricId: FABRIC, nodeId: "16", label: "again" },
        { compressedFabricId: FABRIC, nodeId: "17", label: "  " },
      ]),
    ).toEqual({
      value: [
        { compressedFabricId: FABRIC, nodeId: "16", label: "Kitchen" },
        { compressedFabricId: FABRIC, nodeId: "17" },
      ],
    });
  });

  it("rejects what is not a list of valid entries", () => {
    expect(parseIgnoredControllers({})).toHaveProperty("error");
    expect(parseIgnoredControllers([null])).toHaveProperty("error");
    expect(parseIgnoredControllers([{ nodeId: "16" }])).toHaveProperty("error");
    // the fabric id of the first version is no key any more
    expect(
      parseIgnoredControllers([{ fabricId: "1", nodeId: "2" }]),
    ).toHaveProperty("error");
    expect(
      parseIgnoredControllers([{ compressedFabricId: FABRIC, nodeId: "0" }]),
    ).toHaveProperty("error");
    expect(
      parseIgnoredControllers([
        { compressedFabricId: FABRIC, nodeId: "2", label: 3 },
      ]),
    ).toHaveProperty("error");
    expect(
      parseIgnoredControllers([
        { compressedFabricId: FABRIC, nodeId: "2", label: "x".repeat(65) },
      ]),
    ).toHaveProperty("error");
    const tooMany = Array.from(
      { length: IGNORED_CONTROLLERS_MAX + 1 },
      (_, i) => ({ compressedFabricId: FABRIC, nodeId: String(i + 1) }),
    );
    expect(parseIgnoredControllers(tooMany)).toHaveProperty("error");
  });

  it("accepts an empty list", () => {
    expect(parseIgnoredControllers([])).toEqual({ value: [] });
  });

  it("parses a single entry", () => {
    expect(
      parseIgnoredController({ compressedFabricId: FABRIC, nodeId: "0x10" }),
    ).toEqual({ value: { compressedFabricId: FABRIC, nodeId: "16" } });
    expect(parseIgnoredController("x")).toHaveProperty("error");
  });
});
