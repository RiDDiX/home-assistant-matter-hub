import type { AddressInfo } from "node:net";
import type { IgnoredController } from "@home-assistant-matter-hub/common";
import express from "express";
import { afterEach, describe, expect, it } from "vitest";
import type { BridgeService } from "../services/bridges/bridge-service.js";
import { ignoredControllers } from "../services/bridges/ignored-controllers.js";
import type { AppSettingsStorage } from "../services/storage/app-settings-storage.js";
import { settingsApi } from "./settings-api.js";

async function withRouter(
  fn: (base: string, saved: () => IgnoredController[]) => Promise<void>,
) {
  let stored: IgnoredController[] = [];
  const settingsStorage = {
    get ignoredControllers() {
      return stored;
    },
    setIgnoredControllers: async (list: IgnoredController[]) => {
      stored = list;
    },
  } as unknown as AppSettingsStorage;
  const app = express();
  app.use(express.json());
  app.use("/settings", settingsApi(settingsStorage, {} as BridgeService));
  const server = app.listen(0);
  try {
    const { port } = server.address() as AddressInfo;
    await fn(`http://127.0.0.1:${port}/settings`, () => stored);
  } finally {
    server.close();
  }
}

const put = (base: string, body: unknown) =>
  fetch(`${base}/ignored-controllers`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

afterEach(() => ignoredControllers.set([]));

describe("settings API ignored controllers (#565)", () => {
  it("stores a valid list and hands it to the bridges", async () => {
    await withRouter(async (base, saved) => {
      const res = await put(base, [
        { fabricId: "0x1122334455667788", nodeId: "0x10", label: "Old Echo" },
      ]);
      expect(res.status).toBe(200);
      const expected = [
        { fabricId: "1234605616436508552", nodeId: "16", label: "Old Echo" },
      ];
      expect(await res.json()).toEqual(expected);
      expect(saved()).toEqual(expected);
      expect(ignoredControllers.list).toEqual(expected);
      expect(
        ignoredControllers.find(BigInt("0x1122334455667788"), 16n),
      ).toEqual(expected[0]);

      const get = await fetch(`${base}/ignored-controllers`);
      expect(await get.json()).toEqual(expected);
    });
  });

  it("rejects an invalid list and keeps the old one", async () => {
    await withRouter(async (base, saved) => {
      await put(base, [{ fabricId: "1", nodeId: "2" }]);
      for (const body of [
        { fabricId: "1", nodeId: "2" },
        [{ fabricId: "1" }],
        [{ fabricId: "1", nodeId: "abc" }],
      ]) {
        const res = await put(base, body);
        expect(res.status).toBe(400);
        expect(await res.json()).toHaveProperty("error");
      }
      expect(saved()).toEqual([{ fabricId: "1", nodeId: "2" }]);
      expect(ignoredControllers.list).toEqual([{ fabricId: "1", nodeId: "2" }]);
    });
  });
});
