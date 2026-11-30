import type { AddressInfo } from "node:net";
import type { IgnoredController } from "@home-assistant-matter-hub/common";
import express from "express";
import { afterEach, describe, expect, it } from "vitest";
import type { BridgeService } from "../services/bridges/bridge-service.js";
import { ignoredControllers } from "../services/bridges/ignored-controllers.js";
import type { AppSettingsStorage } from "../services/storage/app-settings-storage.js";
import { settingsApi } from "./settings-api.js";

const FABRIC = "a5304e53616f4273";

async function withRouter(
  fn: (
    url: string,
    saved: () => IgnoredController[],
    failWrites: () => void,
  ) => Promise<void>,
) {
  let stored: IgnoredController[] = [];
  let failing = false;
  const settingsStorage = {
    get ignoredControllers() {
      return stored;
    },
    // slow like a disk write, so overlapping requests would race
    setIgnoredControllers: async (list: IgnoredController[]) => {
      await new Promise((r) => setTimeout(r, 20));
      if (failing) throw new Error("disk full");
      stored = list;
    },
  } as unknown as AppSettingsStorage;
  const app = express();
  app.use(express.json());
  app.use("/settings", settingsApi(settingsStorage, {} as BridgeService));
  const server = app.listen(0);
  try {
    const { port } = server.address() as AddressInfo;
    await fn(
      `http://127.0.0.1:${port}/settings/ignored-controllers`,
      () => stored,
      () => {
        failing = true;
      },
    );
  } finally {
    server.close();
  }
}

const send = (url: string, method: string, body: unknown) =>
  fetch(url, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

afterEach(() => ignoredControllers.set([]));

describe("settings API ignored controllers (#565)", () => {
  it("stores a valid controller and hands it to the bridges", async () => {
    await withRouter(async (url, saved) => {
      const res = await send(url, "POST", {
        compressedFabricId: `0x${FABRIC}`,
        nodeId: "0x10",
        label: "Old Echo",
      });
      expect(res.status).toBe(200);
      const expected = [
        { compressedFabricId: FABRIC, nodeId: "16", label: "Old Echo" },
      ];
      expect(await res.json()).toEqual(expected);
      expect(saved()).toEqual(expected);
      expect(ignoredControllers.list).toEqual(expected);
      expect(ignoredControllers.find(BigInt(`0x${FABRIC}`), 16n)).toEqual(
        expected[0],
      );

      const get = await fetch(url);
      expect(await get.json()).toEqual(expected);
    });
  });

  it("stores no label for an empty name", async () => {
    await withRouter(async (url, saved) => {
      const res = await send(url, "POST", {
        compressedFabricId: FABRIC,
        nodeId: "2",
        label: "",
      });
      const [returned] = await res.json();
      expect(returned).not.toHaveProperty("label");
      expect(saved()[0]).not.toHaveProperty("label");
    });
  });

  it("has no whole-list replace", async () => {
    await withRouter(async (url, saved) => {
      const res = await send(url, "PUT", [
        { compressedFabricId: FABRIC, nodeId: "2" },
      ]);
      expect(res.status).toBe(404);
      expect(saved()).toEqual([]);
    });
  });

  it("answers a failed write with an error and leaves the bridges alone", async () => {
    await withRouter(async (url, saved, failWrites) => {
      await send(url, "POST", { compressedFabricId: FABRIC, nodeId: "2" });
      failWrites();

      const add = await send(url, "POST", {
        compressedFabricId: FABRIC,
        nodeId: "3",
      });
      const del = await fetch(`${url}/${FABRIC}/2`, { method: "DELETE" });
      expect([add.status, del.status]).toEqual([500, 500]);
      const kept = [{ compressedFabricId: FABRIC, nodeId: "2" }];
      expect(saved()).toEqual(kept);
      expect(ignoredControllers.list).toEqual(kept);
    });
  });

  it("rejects an invalid controller and keeps the list", async () => {
    await withRouter(async (url, saved) => {
      await send(url, "POST", { compressedFabricId: FABRIC, nodeId: "2" });
      for (const body of [
        [{ compressedFabricId: FABRIC, nodeId: "2" }],
        { compressedFabricId: FABRIC },
        { compressedFabricId: FABRIC, nodeId: "abc" },
        { fabricId: "1", nodeId: "2" },
      ]) {
        const res = await send(url, "POST", body);
        expect(res.status).toBe(400);
        expect(await res.json()).toHaveProperty("error");
      }
      expect(saved()).toEqual([{ compressedFabricId: FABRIC, nodeId: "2" }]);
      expect(ignoredControllers.list).toEqual([
        { compressedFabricId: FABRIC, nodeId: "2" },
      ]);
    });
  });

  it("adds and removes single controllers against the stored list", async () => {
    await withRouter(async (url, saved) => {
      // two tabs confirming at the same time must not overwrite each other
      const [a, b] = await Promise.all([
        send(url, "POST", { compressedFabricId: FABRIC, nodeId: "1" }),
        send(url, "POST", { compressedFabricId: FABRIC, nodeId: "2" }),
      ]);
      expect([a.status, b.status]).toEqual([200, 200]);
      expect(saved().map((c) => c.nodeId)).toEqual(["1", "2"]);

      // adding again only updates the label
      await send(url, "POST", {
        compressedFabricId: FABRIC,
        nodeId: "1",
        label: "Kitchen",
      });
      expect(saved()).toHaveLength(2);

      const del = await fetch(`${url}/${FABRIC}/2`, { method: "DELETE" });
      expect(del.status).toBe(200);
      expect(await del.json()).toEqual([
        { compressedFabricId: FABRIC, nodeId: "1", label: "Kitchen" },
      ]);
      expect(ignoredControllers.list).toEqual(saved());

      const bad = await send(url, "POST", { compressedFabricId: FABRIC });
      expect(bad.status).toBe(400);
      const badDelete = await fetch(`${url}/${FABRIC}/0`, {
        method: "DELETE",
      });
      expect(badDelete.status).toBe(400);
      expect(saved()).toHaveLength(1);
    });
  });

  it("keeps the stored label when the same controller is posted without one", async () => {
    await withRouter(async (url, saved) => {
      await send(url, "POST", {
        compressedFabricId: FABRIC,
        nodeId: "2",
        label: "Kitchen",
      });
      const again = await send(url, "POST", {
        compressedFabricId: FABRIC,
        nodeId: "2",
      });
      const kept = [
        { compressedFabricId: FABRIC, nodeId: "2", label: "Kitchen" },
      ];
      expect(await again.json()).toEqual(kept);
      expect(saved()).toEqual(kept);

      await send(url, "POST", {
        compressedFabricId: FABRIC,
        nodeId: "2",
        label: "Hall",
      });
      expect(saved()).toEqual([
        { compressedFabricId: FABRIC, nodeId: "2", label: "Hall" },
      ]);
      expect(ignoredControllers.list).toEqual(saved());
    });
  });
});
