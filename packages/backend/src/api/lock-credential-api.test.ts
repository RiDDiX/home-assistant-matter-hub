import type { AddressInfo } from "node:net";
import { Logger } from "@matter/general";
import express from "express";
import { describe, expect, it, vi } from "vitest";
import type { HomeAssistantActions } from "../services/home-assistant/home-assistant-actions.js";
import { LockCredentialStorage } from "../services/storage/lock-credential-storage.js";
import { lockCredentialApi } from "./lock-credential-api.js";

async function request(
  storage: Partial<LockCredentialStorage>,
  method: string,
  path: string,
  body: unknown,
  mappingsOf?: Parameters<typeof lockCredentialApi>[2],
  actions: Partial<HomeAssistantActions> = {},
  namesOf?: Parameters<typeof lockCredentialApi>[3],
) {
  const app = express();
  app.use(express.json());
  app.use(
    "/locks",
    lockCredentialApi(
      storage as LockCredentialStorage,
      actions as HomeAssistantActions,
      mappingsOf,
      namesOf,
    ),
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

  // #589: the page names each lock, the credentials stay as stored
  it("names each lock once next to its slots", async () => {
    const getAllCredentials = () => [stored, { ...stored, slot: 2 }];
    const namesOf = vi.fn(() => ({
      name: "Front Door",
      deviceName: "Nuki",
      areaName: "Hall",
    }));
    const res = await request(
      { getAllCredentials },
      "GET",
      "",
      undefined,
      undefined,
      {},
      namesOf,
    );
    const { credentials, names } = await res.json();
    expect(names).toEqual({
      "lock.front": {
        name: "Front Door",
        deviceName: "Nuki",
        areaName: "Hall",
      },
    });
    expect(namesOf).toHaveBeenCalledTimes(1);
    for (const credential of credentials) {
      expect(Object.keys(credential)).not.toContain("deviceName");
      expect(Object.keys(credential)).not.toContain("areaName");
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

describe("locks with a usercode service", () => {
  const entityId = "lock.front";
  const keypad = {
    lockUsercodeService: "zwave_js.set_lock_usercode",
    lockUsercodeSlot: 3,
  };

  async function setup(credentials: unknown[] = []) {
    const storage = new LockCredentialStorage({
      createContext: () => ({
        get: async () => ({ version: 3, credentials }),
        set: async () => {},
      }),
    } as unknown as ConstructorParameters<typeof LockCredentialStorage>[0]);
    await storage.construction;
    const calls: unknown[][] = [];
    const callAction = vi.fn(async (...args: unknown[]) => {
      calls.push([...args, storage.getCredential(entityId)?.pinCodeHash]);
    });
    return { storage, calls, callAction, actions: { callAction } as never };
  }

  it("programs the keypad before it stores a PIN, once per keypad slot", async () => {
    const { storage, calls, actions } = await setup();
    const res = await request(
      storage,
      "PUT",
      entityId,
      { pinCode: "1234" },
      () => [keypad, keypad, { ...keypad, lockUsercodeSlot: 4 }],
      actions,
    );
    expect(res.status).toBe(200);
    expect(calls).toEqual([
      [
        "zwave_js",
        "set_lock_usercode",
        { code_slot: 3, usercode: "1234" },
        { entity_id: entityId },
        undefined,
      ],
      [
        "zwave_js",
        "set_lock_usercode",
        { code_slot: 4, usercode: "1234" },
        { entity_id: entityId },
        undefined,
      ],
    ]);
    expect(await storage.verifyPin(entityId, "1234")).toBeDefined();
  });

  it("stores nothing and keeps the PIN out of the answer when Home Assistant fails", async () => {
    const { storage, callAction, actions } = await setup();
    callAction.mockRejectedValue(new Error("usercode 1234 rejected"));
    const res = await request(
      storage,
      "PUT",
      entityId,
      { pinCode: "1234" },
      () => [keypad],
      actions,
    );
    expect(res.status).toBe(502);
    expect(await res.text()).not.toContain("1234");
    expect(storage.getSlots(entityId)).toEqual([]);
  });

  it("never programs an invalid or duplicate PIN, or a name without a PIN", async () => {
    const { storage, callAction, actions } = await setup();
    await storage.setCredential({ entityId, pinCode: "5555" }, 2);
    for (const body of [
      { pinCode: "12" },
      { pinCode: "12a4" },
      { pinCode: "5555" },
      { name: "Guest" },
    ]) {
      const res = await request(
        storage,
        "PUT",
        entityId,
        body,
        () => [keypad],
        actions,
      );
      expect(res.status).toBe(400);
    }
    expect(callAction).not.toHaveBeenCalled();
  });

  it("refuses to switch the keypad PIN off", async () => {
    const { storage, callAction, actions } = await setup();
    await storage.setCredential({ entityId, pinCode: "1234" });
    const res = await request(
      storage,
      "PATCH",
      `${entityId}/enabled`,
      { enabled: false },
      () => [keypad],
      actions,
    );
    expect(res.status).toBe(409);
    expect((await res.json()).error).toContain("keypad");
    expect(storage.getCredential(entityId)?.enabled).toBe(true);
    expect(callAction).not.toHaveBeenCalled();
  });

  it("lets an older disabled keypad PIN be switched on and then replaced", async () => {
    const { storage, calls, actions } = await setup([
      {
        entityId,
        pinCodeHash: "aa",
        pinCodeSalt: "bb",
        enabled: false,
        createdAt: 1,
        updatedAt: 1,
      },
    ]);
    const put = () =>
      request(
        storage,
        "PUT",
        entityId,
        { pinCode: "1234" },
        () => [keypad],
        actions,
      );
    const refused = await put();
    expect(refused.status).toBe(409);
    expect((await refused.json()).error).toContain("Switch the user on");
    const on = await request(
      storage,
      "PATCH",
      `${entityId}/enabled`,
      { enabled: true },
      () => [keypad],
      actions,
    );
    expect(on.status).toBe(200);
    expect(calls).toEqual([]);
    expect((await put()).status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(await storage.verifyPin(entityId, "1234")).toBeDefined();
  });

  it("takes the new code back off earlier slots when a later slot fails", async () => {
    const { storage, callAction, actions } = await setup();
    const logs = (["debug", "info", "notice", "warn", "error"] as const).map(
      (level) => vi.spyOn(Logger.prototype, level),
    );
    callAction.mockImplementation(async (_domain, service, data) => {
      const { code_slot } = data as { code_slot: number };
      if (service === "set_lock_usercode" && code_slot === 4) {
        throw new Error("usercode 1234 for code_slot 4 rejected");
      }
      if (service === "clear_lock_usercode") throw new Error("also failed");
    });
    const res = await request(
      storage,
      "PUT",
      entityId,
      { pinCode: "1234" },
      () => [keypad, { ...keypad, lockUsercodeSlot: 4 }],
      actions,
    );
    expect(res.status).toBe(502);
    expect(callAction.mock.calls.map((call) => [call[1], call[2]])).toEqual([
      ["set_lock_usercode", { code_slot: 3, usercode: "1234" }],
      ["set_lock_usercode", { code_slot: 4, usercode: "1234" }],
      ["clear_lock_usercode", { code_slot: 3 }],
    ]);
    expect(storage.getSlots(entityId)).toEqual([]);
    const logged = JSON.stringify(logs.map((log) => log.mock.calls));
    expect(logged).toContain(
      `${entityId} through zwave_js.set_lock_usercode slot 4`,
    );
    expect(logged).not.toContain("1234");
    for (const log of logs) log.mockRestore();
  });

  it("says that a keypad lost its old PIN when a later keypad fails", async () => {
    const { storage, callAction, actions } = await setup();
    await storage.setCredential({ entityId, pinCode: "5678" });
    const warn = vi.spyOn(Logger.prototype, "warn");
    const save = async (failingSlot: number) => {
      callAction.mockImplementation(async (_domain, service, data) => {
        const { code_slot } = data as { code_slot: number };
        if (service === "set_lock_usercode" && code_slot === failingSlot) {
          throw new Error("rejected");
        }
      });
      const res = await request(
        storage,
        "PUT",
        entityId,
        { pinCode: "1234" },
        () => [keypad, { ...keypad, lockUsercodeSlot: 4 }],
        actions,
      );
      expect(res.status).toBe(502);
      return (await res.json()).error;
    };
    expect(await save(4)).toContain("no longer hold the old PIN");
    // the first keypad refused it, nothing was overwritten
    expect(await save(3)).not.toContain("old PIN");
    // a controller has no such answer, the log says it, for the first save only
    expect(
      warn.mock.calls.filter((call) =>
        String(call[0]).includes("no longer hold a PIN"),
      ),
    ).toHaveLength(1);
    warn.mockRestore();
    expect(await storage.verifyPin(entityId, "5678")).toBeDefined();
  });

  it("refuses a PIN for a disabled user instead of programming it", async () => {
    const { storage, callAction, actions } = await setup();
    await storage.setUser({ entityId, enabled: false });
    const res = await request(
      storage,
      "PUT",
      entityId,
      { pinCode: "1234" },
      () => [keypad],
      actions,
    );
    expect(res.status).toBe(409);
    expect(callAction).not.toHaveBeenCalled();
    expect(storage.getCredential(entityId)?.pinCodeHash).toBe("");
  });

  it("clears the keypad before it deletes the PIN, and keeps it when that fails", async () => {
    const { storage, calls, callAction, actions } = await setup();
    await storage.setCredential({ entityId, pinCode: "1234" });
    callAction.mockRejectedValueOnce(new Error("no"));
    const failed = await request(
      storage,
      "DELETE",
      entityId,
      undefined,
      () => [keypad],
      actions,
    );
    expect(failed.status).toBe(502);
    expect(await storage.verifyPin(entityId, "1234")).toBeDefined();

    const res = await request(
      storage,
      "DELETE",
      entityId,
      undefined,
      () => [keypad],
      actions,
    );
    expect(res.status).toBe(200);
    expect(calls).toEqual([
      [
        "zwave_js",
        "clear_lock_usercode",
        { code_slot: 3 },
        { entity_id: entityId },
        // still stored while the keypad was cleared
        expect.any(String),
      ],
    ]);
    expect(storage.getSlots(entityId)).toEqual([]);

    // nothing stored for the slot, nothing to clear on the keypad
    await request(
      storage,
      "DELETE",
      entityId,
      undefined,
      () => [keypad],
      actions,
    );
    expect(callAction).toHaveBeenCalledTimes(2);
  });

  it("leaves locks without a usercode service and other slots alone", async () => {
    const { storage, callAction, actions } = await setup();
    expect(
      (
        await request(
          storage,
          "PUT",
          entityId,
          { pinCode: "1234" },
          () => [{}],
          actions,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await request(
          storage,
          "PATCH",
          `${entityId}/enabled`,
          { enabled: false },
          () => [{}],
          actions,
        )
      ).status,
    ).toBe(200);
    await storage.setCredential({ entityId, pinCode: "2222" }, 2);
    expect(
      (
        await request(
          storage,
          "PATCH",
          `${entityId}/enabled?slot=2`,
          { enabled: false },
          () => [keypad],
          actions,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await request(
          storage,
          "DELETE",
          `${entityId}?slot=2`,
          undefined,
          () => [keypad],
          actions,
        )
      ).status,
    ).toBe(200);
    expect(
      (await request(storage, "DELETE", entityId, undefined, () => [], actions))
        .status,
    ).toBe(200);
    expect(callAction).not.toHaveBeenCalled();
    expect(storage.getSlots(entityId)).toEqual([]);
  });
});
