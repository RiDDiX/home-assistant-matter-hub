import type { AddressInfo } from "node:net";
import express from "express";
import { describe, expect, it, vi } from "vitest";
import type { BridgeService } from "../services/bridges/bridge-service.js";
import { matterApi } from "./matter-api.js";

async function put(body: unknown) {
  const updatePriorities = vi.fn().mockResolvedValue(undefined);
  const app = express();
  app.use(express.json());
  app.use(
    "/matter",
    matterApi({ bridges: [], updatePriorities } as unknown as BridgeService),
  );
  const server = app.listen(0);
  try {
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const { port } = server.address() as AddressInfo;
    const res = await fetch(
      `http://127.0.0.1:${port}/matter/bridges/priorities`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
    );
    return { status: res.status, body: await res.json(), updatePriorities };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe("PUT /bridges/priorities", () => {
  it.each(["x", -5])("rejects priority %s", async (priority) => {
    const res = await put({ updates: [{ id: "b1", priority }] });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/^Validation failed: /);
    expect(res.updatePriorities).not.toHaveBeenCalled();
  });

  it("applies a valid body", async () => {
    const updates = [{ id: "b1", priority: 5 }];
    const res = await put({ updates });

    expect(res.status).toBe(200);
    expect(res.updatePriorities).toHaveBeenCalledWith(updates);
  });
});
