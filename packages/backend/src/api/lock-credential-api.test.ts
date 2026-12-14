import type { AddressInfo } from "node:net";
import express from "express";
import { describe, expect, it, vi } from "vitest";
import type { LockCredentialStorage } from "../services/storage/lock-credential-storage.js";
import { lockCredentialApi } from "./lock-credential-api.js";

async function request(
  storage: Partial<LockCredentialStorage>,
  method: string,
  path: string,
  body: unknown,
  mappingsOf?: Parameters<typeof lockCredentialApi>[1],
) {
  const app = express();
  app.use(express.json());
  app.use(
    "/locks",
    lockCredentialApi(storage as LockCredentialStorage, mappingsOf),
  );
  const server = app.listen(0);
  try {
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const { port } = server.address() as AddressInfo;
    return await fetch(`http://127.0.0.1:${port}/locks/${path}`, {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const stored = {
  entityId: "lock.front",
  pinCodeHash: "aa",
  pinCodeSalt: "bb",
  enabled: true,
  createdAt: 1,
  updatedAt: 1,
};

const exclusive = (_entityId: string, fn: () => Promise<unknown>) => fn();

describe("PUT /:entityId", () => {
  it("checks the PIN against the lock's mapped length bounds", async () => {
    const setCredential = vi.fn().mockResolvedValue(stored);
    const matchingSlots = vi.fn().mockResolvedValue([]);
    const mappingsOf = () => [{ lockPinMinLength: 10, lockPinMaxLength: 12 }];

    const short = await request(
      { setCredential, matchingSlots, exclusive } as never,
      "PUT",
      "lock.front",
      { pinCode: "12345678" },
      mappingsOf,
    );
    expect(short.status).toBe(400);
    expect((await short.json()).error).toContain("between 10 and 12");

    const ok = await request(
      { setCredential, matchingSlots, exclusive } as never,
      "PUT",
      "lock.front",
      { pinCode: "1234567890" },
      mappingsOf,
    );
    expect(ok.status).toBe(200);
    expect(setCredential).toHaveBeenCalledTimes(1);
  });

  it("keeps 4 to 8 digits for an unmapped lock", async () => {
    const setCredential = vi.fn().mockResolvedValue(stored);
    const res = await request({ setCredential }, "PUT", "lock.front", {
      pinCode: "123456789",
    });
    expect(res.status).toBe(400);
    expect(setCredential).not.toHaveBeenCalled();
  });

  it("rejects a long name, a control character, or a non-string name", async () => {
    const setCredential = vi.fn().mockResolvedValue(stored);
    for (const name of ["a".repeat(129), "Gue\nst", 5]) {
      const res = await request({ setCredential }, "PUT", "lock.front", {
        pinCode: "1234",
        name,
      });
      expect(res.status).toBe(400);
    }
    expect(setCredential).not.toHaveBeenCalled();
  });
});

describe("PATCH /:entityId/enabled", () => {
  it("rejects anything but a boolean", async () => {
    const toggleEnabled = vi.fn().mockResolvedValue(stored);
    for (const body of [{}, { enabled: "false" }]) {
      const res = await request(
        { toggleEnabled, exclusive } as never,
        "PATCH",
        "lock.front/enabled",
        body,
      );
      expect(res.status).toBe(400);
    }
    expect(toggleEnabled).not.toHaveBeenCalled();

    const res = await request(
      { toggleEnabled, exclusive } as never,
      "PATCH",
      "lock.front/enabled",
      {
        enabled: false,
      },
    );
    expect(res.status).toBe(200);
    expect(toggleEnabled).toHaveBeenCalledWith("lock.front", false, 1);
  });
});

describe("slots", () => {
  it("lists every slot without the hash or salt", async () => {
    const getAllCredentials = () => [
      { ...stored, entityId: "lock.side" },
      { ...stored, slot: 2, userName: "Guest" },
      stored,
    ];
    const res = await request({ getAllCredentials }, "GET", "", undefined);
    const { credentials } = await res.json();
    expect(
      credentials.map((c: { entityId: string; slot: number }) => [
        c.entityId,
        c.slot,
      ]),
    ).toEqual([
      ["lock.front", 1],
      ["lock.front", 2],
      ["lock.side", 1],
    ]);
    expect(credentials[1].userName).toBe("Guest");
    for (const credential of credentials) {
      expect(Object.keys(credential)).not.toContain("pinCodeHash");
      expect(Object.keys(credential)).not.toContain("pinCodeSalt");
    }
  });

  it("deletes and toggles the slot the query names", async () => {
    const deleteCredential = vi.fn().mockResolvedValue(undefined);
    const toggleEnabled = vi.fn().mockResolvedValue({ ...stored, slot: 2 });
    const storage = { deleteCredential, toggleEnabled, exclusive } as never;
    expect(
      (await request(storage, "DELETE", "lock.front?slot=2", undefined)).status,
    ).toBe(200);
    expect(deleteCredential).toHaveBeenCalledWith("lock.front", 2);
    const res = await request(storage, "PATCH", "lock.front/enabled?slot=2", {
      enabled: false,
    });
    expect(res.status).toBe(200);
    expect((await res.json()).slot).toBe(2);
    expect(toggleEnabled).toHaveBeenCalledWith("lock.front", false, 2);

    for (const slot of ["0", "11", "abc"]) {
      expect(
        (await request(storage, "DELETE", `lock.front?slot=${slot}`, undefined))
          .status,
      ).toBe(400);
      expect(
        (
          await request(storage, "PATCH", `lock.front/enabled?slot=${slot}`, {
            enabled: true,
          })
        ).status,
      ).toBe(400);
    }
    expect(deleteCredential).toHaveBeenCalledTimes(1);
    expect(toggleEnabled).toHaveBeenCalledTimes(1);
  });

  it("reads the slot the query names", async () => {
    const getCredential = (_entityId: string, slot = 1) =>
      slot === 2 ? { ...stored, slot: 2 } : undefined;
    const storage = { getCredential } as never;
    const res = await request(storage, "GET", "lock.front?slot=2", undefined);
    expect(res.status).toBe(200);
    expect((await res.json()).slot).toBe(2);
    expect(
      (await request(storage, "GET", "lock.front?slot=3", undefined)).status,
    ).toBe(404);
    expect(
      (await request(storage, "GET", "lock.front?slot=0", undefined)).status,
    ).toBe(400);
  });

  it("refuses a PIN another slot already uses", async () => {
    const setCredential = vi.fn().mockResolvedValue(stored);
    const matchingSlots = vi.fn().mockResolvedValue([2]);
    const res = await request(
      { setCredential, matchingSlots, exclusive } as never,
      "PUT",
      "lock.front",
      { pinCode: "1234" },
    );
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe(
      "PIN is already used by another user of this lock",
    );
    expect(setCredential).not.toHaveBeenCalled();
  });
});

describe("PATCH /:entityId/name", () => {
  it("names the requested slot without a PIN and sanitizes the response", async () => {
    const renameCredential = vi
      .fn()
      .mockResolvedValue({ ...stored, slot: 7, name: "Guest" });
    const response = await request(
      { renameCredential },
      "PATCH",
      "lock.front/name?slot=7",
      {
        name: "Guest",
        updatedAt: 1,
      },
    );
    expect(response.status).toBe(200);
    expect(renameCredential).toHaveBeenCalledWith("lock.front", 7, "Guest", 1);
    const body = await response.json();
    expect(body).toMatchObject({ slot: 7, name: "Guest", hasPinCode: true });
    expect(body).not.toHaveProperty("pinCodeHash");
    expect(body).not.toHaveProperty("pinCodeSalt");
  });

  it("requires an explicit slot and returns a conflict for a stale edit", async () => {
    const renameCredential = vi.fn().mockResolvedValue("stale");
    const body = { name: "Guest", updatedAt: 1 };
    const missingSlot = await request(
      { renameCredential },
      "PATCH",
      "lock.front/name",
      body,
    );
    expect(missingSlot.status).toBe(400);
    expect(renameCredential).not.toHaveBeenCalled();
    const stale = await request(
      { renameCredential },
      "PATCH",
      "lock.front/name?slot=7",
      body,
    );
    expect(stale.status).toBe(409);
  });

  it("rejects a bad name or revision and answers 404 for a missing slot", async () => {
    const renameCredential = vi.fn().mockResolvedValue(undefined);
    for (const body of [
      { name: 5, updatedAt: 1 },
      { name: "a".repeat(129), updatedAt: 1 },
      { name: "Gue\u0007st", updatedAt: 1 },
      { name: "Guest" },
      { name: "Guest", updatedAt: -1 },
      { name: "Guest", updatedAt: 1.5 },
    ]) {
      const res = await request(
        { renameCredential },
        "PATCH",
        "lock.front/name?slot=7",
        body,
      );
      expect(res.status).toBe(400);
    }
    expect(renameCredential).not.toHaveBeenCalled();

    const missing = await request(
      { renameCredential },
      "PATCH",
      "lock.front/name?slot=7",
      { name: "Guest", updatedAt: 1 },
    );
    expect(missing.status).toBe(404);
  });
});
