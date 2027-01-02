import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BridgeData } from "@home-assistant-matter-hub/common";
import {
  Environment,
  fromJson,
  StorageContext,
  Timestamp,
  toJson,
  VariableService,
} from "@matter/general";
import { ServerNode } from "@matter/main/node";
import { OccurrenceManager } from "@matter/main/protocol";
import {
  ClusterId,
  EndpointNumber,
  EventId,
  Priority,
} from "@matter/main/types";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createBridgeServerConfig } from "../utils/json/create-bridge-server-config.js";

// #610: a restored backup brings back an older event number, and a controller
// that has seen higher ones drops every event until the numbers catch up.

const ID = "risingevents";

let dir: string;
let server: ServerNode | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hamh-610-events-"));
});

afterEach(async () => {
  await server?.close();
  server = undefined;
  rmSync(dir, { recursive: true, force: true });
});

const numberFile = () => join(dir, ID, "events.lastEventNumber");
const stored = () => fromJson(readFileSync(numberFile(), "utf-8")) as bigint;

async function start() {
  await server?.close();
  const env = new Environment("test", Environment.default);
  env.get(VariableService).set("storage.path", dir);
  server = await ServerNode.create({
    ...createBridgeServerConfig({
      id: ID,
      name: "b",
      port: 0,
      filter: { include: [], exclude: [] },
      basicInformation: {
        vendorId: 0xfff1,
        vendorName: "t",
        productId: 0x8000,
        productName: "t",
        productLabel: "t",
        hardwareVersion: 1,
        softwareVersion: 1,
      },
    } as unknown as BridgeData),
    environment: env,
  });
  return server;
}

async function nextNumber(node: ServerNode) {
  const { number } = await node.env.get(OccurrenceManager).add({
    endpointId: EndpointNumber(0),
    clusterId: ClusterId(0x3b),
    eventId: EventId(1),
    epochTimestamp: Timestamp(Date.now()),
    priority: Priority.Info,
    payload: {},
  });
  return BigInt(number);
}

it("goes on above every earlier number when the storage is older", async () => {
  const before = await nextNumber(await start());
  await server?.close();
  server = undefined;
  for (const old of [toJson(1001n), toJson("?"), undefined]) {
    if (old) writeFileSync(numberFile(), old);
    else rmSync(numberFile());
    expect(await nextNumber(await start())).toBeGreaterThan(before);
  }
});

it("never goes back when the clock does", async () => {
  await start();
  await server?.close();
  server = undefined;
  const ahead = BigInt(Date.now()) * 2n;
  writeFileSync(numberFile(), toJson(ahead));
  expect(await nextNumber(await start())).toBe(ahead);
  expect(stored()).toBeGreaterThan(ahead);
});

it("still starts the node when the number cannot be stored", async () => {
  const write = StorageContext.prototype.set as (
    ...args: unknown[]
  ) => Promise<void>;
  const set = vi
    .spyOn(StorageContext.prototype, "set")
    .mockImplementation(async function (
      this: StorageContext,
      ...args: unknown[]
    ) {
      if (args[0] === "lastEventNumber") throw new Error("ENOSPC");
      return write.apply(this, args);
    });
  try {
    const node = await start();
    expect(node.lifecycle.isReady).toBe(true);
  } finally {
    set.mockRestore();
  }
});
