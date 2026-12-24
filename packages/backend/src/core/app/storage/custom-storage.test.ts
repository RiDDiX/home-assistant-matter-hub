import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CustomStorage } from "./custom-storage.js";

// A crash during an atomic write can leave "<context>.tmp" behind. Older
// matter.js builds indexed it as a "tmp" key and logged
// "Failed to parse storage value for key tmp in ...__number__". Residual
// storage must never break endpoint loading.

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hamh-storage-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("custom storage residual temp files", () => {
  it("ignores and cleans a leftover tmp file and tolerates corrupt values", async () => {
    const contexts = [
      "root",
      "parts",
      "aggregator",
      "parts",
      "climate_sala_xion",
      "__number__",
    ];
    const base = contexts.join(".");
    writeFileSync(join(dir, `${base}.tmp`), "{broken");
    writeFileSync(join(dir, `${base}.minHeatSetpointLimit`), "{broken");

    const driver = new CustomStorage(dir);
    await driver.initialize();
    try {
      expect(existsSync(join(dir, `${base}.tmp`))).toBe(false);
      expect(await driver.keys(contexts)).not.toContain("tmp");
      await expect(driver.get(contexts, "tmp")).resolves.toBeUndefined();
      await expect(
        driver.get(contexts, "minHeatSetpointLimit"),
      ).resolves.toBeUndefined();
    } finally {
      await driver.close();
    }
  });
});
