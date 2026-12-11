import { Logger } from "@matter/general";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ignoredControllers } from "./ignored-controllers.js";

afterEach(() => vi.restoreAllMocks());

describe("ignoredControllers (#565)", () => {
  it("warns about a failing listener and still runs the others", () => {
    const warn = vi.spyOn(Logger.prototype, "warn");
    const failing = ignoredControllers.subscribe(() => {
      throw new Error("bridge gone");
    });
    const next = vi.fn();
    const other = ignoredControllers.subscribe(next);
    try {
      ignoredControllers.set([]);
    } finally {
      failing();
      other();
    }
    expect(next).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][1])).toContain("bridge gone");
  });
});
