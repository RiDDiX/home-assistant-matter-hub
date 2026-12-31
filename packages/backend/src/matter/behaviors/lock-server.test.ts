import type { LockCredential } from "@home-assistant-matter-hub/common";
import { DoorLockServer } from "@matter/main/behaviors";
import { DoorLock } from "@matter/main/clusters";
import { DataModelPath } from "@matter/main/model";
import { Status } from "@matter/main/types";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { LockCredentialStorage } from "../../services/storage/lock-credential-storage.js";
import {
  applyClearCredential,
  applyClearUser,
  applySetCredential,
  applySetUser,
  buildGetCredentialStatusResponse,
  buildGetUserResponse,
  buildUsercodeClearAction,
  buildUsercodeSetAction,
  credentialResponseSchema,
  keypadsOf,
  LockServer,
  LockServerWithPin,
  LockServerWithPinAndUnbolt,
  normalizeSupportedIndex,
} from "./lock-server.js";

type SetCredentialArgs = Parameters<LockCredentialStorage["setCredential"]>[0];
type SetUserArgs = Parameters<LockCredentialStorage["setUser"]>[0];

class FakeStorage {
  credentials = new Map<string, LockCredential>();

  hasCredential(entityId: string): boolean {
    const c = this.credentials.get(entityId);
    return !!c?.enabled && !!c.pinCodeHash;
  }

  hasUser(entityId: string): boolean {
    return this.credentials.has(entityId);
  }

  // Only slot 1, the passthrough capacity these tests run with.
  getSlots(entityId: string): number[] {
    return this.credentials.has(entityId) ? [1] : [];
  }

  getCredential(entityId: string, slot = 1): LockCredential | undefined {
    return slot === 1 ? this.credentials.get(entityId) : undefined;
  }

  async matchingSlots(entityId: string, pin: string): Promise<number[]> {
    return this.credentials.get(entityId)?.pinCodeHash === `hash:${pin}`
      ? [1]
      : [];
  }

  exclusive<T>(_entityId: string, fn: () => Promise<T>): Promise<T> {
    return fn();
  }

  async setCredential(request: SetCredentialArgs): Promise<LockCredential> {
    const now = 1;
    const existing = this.credentials.get(request.entityId);
    const credential: LockCredential = {
      entityId: request.entityId,
      pinCodeHash: `hash:${request.pinCode}`,
      pinCodeSalt: "salt",
      name: request.name ?? existing?.name,
      enabled: request.enabled ?? true,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      userName: request.userName ?? existing?.userName,
      userUniqueId: request.userUniqueId ?? existing?.userUniqueId,
      creatorFabricIndex:
        existing?.creatorFabricIndex ?? request.creatorFabricIndex,
      lastModifiedFabricIndex:
        request.lastModifiedFabricIndex ??
        request.creatorFabricIndex ??
        existing?.lastModifiedFabricIndex,
    };
    this.credentials.set(request.entityId, credential);
    return credential;
  }

  async deleteCredential(entityId: string): Promise<void> {
    this.credentials.delete(entityId);
  }

  async setUser(params: SetUserArgs): Promise<LockCredential> {
    const now = 1;
    const existing = this.credentials.get(params.entityId);
    const credential: LockCredential = {
      entityId: params.entityId,
      pinCodeHash: existing?.pinCodeHash ?? "",
      pinCodeSalt: existing?.pinCodeSalt ?? "",
      name: existing?.name,
      enabled: existing?.enabled ?? false,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      userName: params.userName ?? existing?.userName,
      userUniqueId: params.userUniqueId ?? existing?.userUniqueId,
      creatorFabricIndex: existing?.creatorFabricIndex ?? params.fabricIndex,
      lastModifiedFabricIndex:
        params.fabricIndex ?? existing?.lastModifiedFabricIndex,
    };
    this.credentials.set(params.entityId, credential);
    return credential;
  }
}

function makeEnv(storage: FakeStorage) {
  return {
    get: () => storage as unknown as LockCredentialStorage,
  };
}

const ENTITY = "lock.front_door";
const PIN_LENGTHS = { min: 4, max: 8 };

describe("normalizeSupportedIndex", () => {
  // 0 only means "pick one" as SetCredential's credentialIndex.
  it("rejects 0", () => {
    expect(normalizeSupportedIndex(0)).toBeNull();
  });

  it("accepts the single supported slot 1", () => {
    expect(normalizeSupportedIndex(1)).toBe(1);
  });

  it("rejects other indexes", () => {
    expect(normalizeSupportedIndex(2)).toBeNull();
    expect(normalizeSupportedIndex(-1)).toBeNull();
    expect(normalizeSupportedIndex(null)).toBeNull();
    expect(normalizeSupportedIndex(undefined)).toBeNull();
  });
});

describe("applySetCredential", () => {
  let storage: FakeStorage;

  beforeEach(() => {
    storage = new FakeStorage();
  });

  it("stores a PIN when credentialIndex is 0 and points at slot 1", async () => {
    const response = await applySetCredential(
      makeEnv(storage),
      ENTITY,
      {
        operationType: DoorLock.DataOperationType.Add,
        credential: {
          credentialType: DoorLock.CredentialType.Pin,
          credentialIndex: 0,
        },
        credentialData: new TextEncoder().encode("1234"),
        userIndex: 1,
        userStatus: null,
        userType: null,
      },
      3,
      PIN_LENGTHS,
    );

    expect(response.status).toBe(0x00);
    expect(response.userIndex).toBe(1);
    expect(storage.hasCredential(ENTITY)).toBe(true);
    const stored = storage.getCredential(ENTITY);
    expect(stored?.creatorFabricIndex).toBe(3);
    expect(stored?.lastModifiedFabricIndex).toBe(3);
  });

  // A zero length Uint8Array is truthy, so the empty PIN used to be stored and
  // then satisfied the very PIN check it switched on.
  it("rejects an empty PIN", async () => {
    const response = await applySetCredential(
      makeEnv(storage),
      ENTITY,
      {
        operationType: DoorLock.DataOperationType.Add,
        credential: {
          credentialType: DoorLock.CredentialType.Pin,
          credentialIndex: 1,
        },
        credentialData: new Uint8Array(0),
        userIndex: 1,
        userStatus: null,
        userType: null,
      },
      3,
      PIN_LENGTHS,
    );

    expect(response.status).not.toBe(0x00);
    expect(storage.hasCredential(ENTITY)).toBe(false);
  });

  it("rejects a PIN longer than the advertised maximum", async () => {
    const response = await applySetCredential(
      makeEnv(storage),
      ENTITY,
      {
        operationType: DoorLock.DataOperationType.Add,
        credential: {
          credentialType: DoorLock.CredentialType.Pin,
          credentialIndex: 1,
        },
        credentialData: new TextEncoder().encode("123456789"),
        userIndex: 1,
        userStatus: null,
        userType: null,
      },
      3,
      PIN_LENGTHS,
    );

    expect(response.status).not.toBe(0x00);
    expect(storage.hasCredential(ENTITY)).toBe(false);
  });

  it("also accepts credentialIndex 1", async () => {
    const response = await applySetCredential(
      makeEnv(storage),
      ENTITY,
      {
        operationType: DoorLock.DataOperationType.Add,
        credential: {
          credentialType: DoorLock.CredentialType.Pin,
          credentialIndex: 1,
        },
        credentialData: new TextEncoder().encode("1234"),
        userIndex: 1,
        userStatus: null,
        userType: null,
      },
      undefined,
      PIN_LENGTHS,
    );
    expect(response.status).toBe(0x00);
    expect(response.userIndex).toBe(1);
  });

  it("rejects credentialIndex outside the supported range", async () => {
    const response = await applySetCredential(
      makeEnv(storage),
      ENTITY,
      {
        operationType: DoorLock.DataOperationType.Add,
        credential: {
          credentialType: DoorLock.CredentialType.Pin,
          credentialIndex: 2,
        },
        credentialData: new TextEncoder().encode("1234"),
        userIndex: 1,
        userStatus: null,
        userType: null,
      },
      undefined,
      PIN_LENGTHS,
    );
    expect(response.status).toBe(Status.InvalidCommand);
    expect(response.userIndex).toBeNull();
    expect(storage.hasCredential(ENTITY)).toBe(false);
  });

  it("rejects non-PIN credential types", async () => {
    const response = await applySetCredential(
      makeEnv(storage),
      ENTITY,
      {
        operationType: DoorLock.DataOperationType.Add,
        credential: {
          credentialType: DoorLock.CredentialType.Rfid,
          credentialIndex: 1,
        },
        credentialData: new TextEncoder().encode("1234"),
        userIndex: 1,
        userStatus: null,
        userType: null,
      },
      undefined,
      PIN_LENGTHS,
    );
    expect(response.status).toBe(0x01);
  });

  it("rejects an unsupported userIndex", async () => {
    const response = await applySetCredential(
      makeEnv(storage),
      ENTITY,
      {
        operationType: DoorLock.DataOperationType.Add,
        credential: {
          credentialType: DoorLock.CredentialType.Pin,
          credentialIndex: 1,
        },
        credentialData: new TextEncoder().encode("1234"),
        userIndex: 5,
        userStatus: null,
        userType: null,
      },
      undefined,
      PIN_LENGTHS,
    );
    expect(response.status).toBe(Status.InvalidCommand);
  });
});

describe("applySetUser", () => {
  let storage: FakeStorage;

  beforeEach(() => {
    storage = new FakeStorage();
  });

  it("marks slot 1 as occupied even before a PIN is set", async () => {
    await applySetUser(
      makeEnv(storage),
      ENTITY,
      {
        operationType: DoorLock.DataOperationType.Add,
        userIndex: 1,
        userName: "Apple Home",
        userUniqueId: 42,
        userStatus: null,
        userType: null,
        credentialRule: null,
      },
      7,
    );

    expect(storage.hasUser(ENTITY)).toBe(true);
    const response = buildGetUserResponse(makeEnv(storage), ENTITY, 1);
    expect(response.userStatus).toBe(DoorLock.UserStatus.OccupiedEnabled);
    expect(response.userName).toBe("Apple Home");
    expect(response.userUniqueId).toBe(42);
    expect(response.creatorFabricIndex).toBe(7);
    expect(response.lastModifiedFabricIndex).toBe(7);
    // No PIN was stored yet, so the user has no associated credentials.
    expect(response.credentials).toEqual([]);
  });

  it("throws for invalid user indexes", async () => {
    await expect(
      applySetUser(
        makeEnv(storage),
        ENTITY,
        {
          operationType: DoorLock.DataOperationType.Add,
          userIndex: 7,
          userName: null,
          userUniqueId: null,
          userStatus: null,
          userType: null,
          credentialRule: null,
        },
        undefined,
      ),
    ).rejects.toThrow();
  });
});

describe("buildGetUserResponse", () => {
  it("returns Available with null fabric metadata when nothing is stored", () => {
    const storage = new FakeStorage();
    const response = buildGetUserResponse(makeEnv(storage), ENTITY, 1);
    expect(response.userStatus).toBe(DoorLock.UserStatus.Available);
    expect(response.credentials).toBeNull();
    expect(response.creatorFabricIndex).toBeNull();
    expect(response.lastModifiedFabricIndex).toBeNull();
  });

  it("reflects stored credential and fabric metadata for slot 1", async () => {
    const storage = new FakeStorage();
    await storage.setCredential({
      entityId: ENTITY,
      pinCode: "1234",
      enabled: true,
      creatorFabricIndex: 2,
      lastModifiedFabricIndex: 2,
    });
    const response = buildGetUserResponse(makeEnv(storage), ENTITY, 1);
    expect(response.userIndex).toBe(1);
    expect(response.userStatus).toBe(DoorLock.UserStatus.OccupiedEnabled);
    expect(response.credentials).toEqual([
      { credentialType: DoorLock.CredentialType.Pin, credentialIndex: 1 },
    ]);
    expect(response.creatorFabricIndex).toBe(2);
    expect(response.lastModifiedFabricIndex).toBe(2);
  });

  it("cuts a local name to the 10 byte Matter userName limit", async () => {
    const storage = new FakeStorage();
    const userNameFor = async (name: string, userName?: string) => {
      await storage.setCredential({
        entityId: ENTITY,
        pinCode: "1234",
        name,
        userName,
      });
      const response = buildGetUserResponse(makeEnv(storage), ENTITY, 1);
      storage.credentials.clear();
      return response.userName;
    };

    expect(await userNameFor("Grandma visiting")).toBe("Grandma vi");
    const german = await userNameFor("Großmutter");
    expect(Buffer.byteLength(german ?? "")).toBeLessThanOrEqual(10);
    expect(german).toBe("Großmutte");
    expect(await userNameFor("玄関の鍵を開ける家族")).toBe("玄関の");
    expect(await userNameFor("Anna")).toBe("Anna");
    expect(await userNameFor("Grandma visiting", "Apple Home")).toBe(
      "Apple Home",
    );
  });
});

describe("buildGetCredentialStatusResponse", () => {
  it("reports credentialExists=false for unknown slots", () => {
    const storage = new FakeStorage();
    const response = buildGetCredentialStatusResponse(
      makeEnv(storage),
      ENTITY,
      {
        credential: {
          credentialType: DoorLock.CredentialType.Pin,
          credentialIndex: 1,
        },
      },
    );
    expect(response.credentialExists).toBe(false);
    expect(response.userIndex).toBeNull();
  });

  it("reports credentialExists=true and fabric metadata when a PIN is stored", async () => {
    const storage = new FakeStorage();
    await storage.setCredential({
      entityId: ENTITY,
      pinCode: "1234",
      enabled: true,
      creatorFabricIndex: 4,
      lastModifiedFabricIndex: 4,
    });
    const response = buildGetCredentialStatusResponse(
      makeEnv(storage),
      ENTITY,
      {
        credential: {
          credentialType: DoorLock.CredentialType.Pin,
          credentialIndex: 1,
        },
      },
    );
    expect(response.credentialExists).toBe(true);
    expect(response.userIndex).toBe(1);
    expect(response.creatorFabricIndex).toBe(4);
    expect(response.lastModifiedFabricIndex).toBe(4);
  });

  it("rejects credentialIndex outside the supported range", () => {
    const storage = new FakeStorage();
    const response = buildGetCredentialStatusResponse(
      makeEnv(storage),
      ENTITY,
      {
        credential: {
          credentialType: DoorLock.CredentialType.Pin,
          credentialIndex: 9,
        },
      },
    );
    expect(response.credentialExists).toBe(false);
  });
});

describe("Apple Home setup flow parity", () => {
  // Apple Home for SwitchBot Lock Ultra calls:
  //   SetUser(Add, userIndex=1) then SetCredential(Add, credentialIndex=0).
  // After this slot 1 must look occupied and no longer trigger the
  // "set up access code" prompt.
  it("ends with an occupied slot when SetUser is followed by SetCredential", async () => {
    const storage = new FakeStorage();
    const env = makeEnv(storage);

    await applySetUser(
      env,
      ENTITY,
      {
        operationType: DoorLock.DataOperationType.Add,
        userIndex: 1,
        userName: "iOS",
        userUniqueId: 11,
        userStatus: null,
        userType: null,
        credentialRule: null,
      },
      5,
    );

    const setCredentialResponse = await applySetCredential(
      env,
      ENTITY,
      {
        operationType: DoorLock.DataOperationType.Add,
        credential: {
          credentialType: DoorLock.CredentialType.Pin,
          credentialIndex: 0,
        },
        credentialData: new TextEncoder().encode("2468"),
        userIndex: 1,
        userStatus: null,
        userType: null,
      },
      5,
      PIN_LENGTHS,
    );

    expect(setCredentialResponse.status).toBe(0x00);
    expect(setCredentialResponse.userIndex).toBe(1);

    const userResponse = buildGetUserResponse(env, ENTITY, 1);
    expect(userResponse.userStatus).toBe(DoorLock.UserStatus.OccupiedEnabled);
    expect(userResponse.userName).toBe("iOS");
    expect(userResponse.creatorFabricIndex).toBe(5);

    const credentialResponse = buildGetCredentialStatusResponse(env, ENTITY, {
      credential: {
        credentialType: DoorLock.CredentialType.Pin,
        credentialIndex: 1,
      },
    });
    expect(credentialResponse.credentialExists).toBe(true);
    expect(credentialResponse.userIndex).toBe(1);
    expect(credentialResponse.creatorFabricIndex).toBe(5);
    expect(credentialResponse.lastModifiedFabricIndex).toBe(5);
  });
});

describe("applyClearCredential", () => {
  let storage: FakeStorage;

  beforeEach(async () => {
    storage = new FakeStorage();
    await storage.setCredential({
      entityId: ENTITY,
      pinCode: "1234",
      enabled: true,
      creatorFabricIndex: 1,
      lastModifiedFabricIndex: 1,
    });
  });

  it("clears the PIN when credential is null (clear-all)", async () => {
    await applyClearCredential(
      makeEnv(storage),
      ENTITY,
      { credential: null },
      undefined,
      1,
    );
    expect(storage.hasCredential(ENTITY)).toBe(false);
  });

  it("clears the PIN for a supported credentialIndex (1)", async () => {
    await applyClearCredential(
      makeEnv(storage),
      ENTITY,
      {
        credential: {
          credentialType: DoorLock.CredentialType.Pin,
          credentialIndex: 1,
        },
      },
      undefined,
      1,
    );
    expect(storage.hasCredential(ENTITY)).toBe(false);
  });

  it("clears the PIN for the clear-all index 0xfffe", async () => {
    await applyClearCredential(
      makeEnv(storage),
      ENTITY,
      {
        credential: {
          credentialType: DoorLock.CredentialType.Pin,
          credentialIndex: 0xfffe,
        },
      },
      undefined,
      1,
    );
    expect(storage.hasCredential(ENTITY)).toBe(false);
  });

  it("refuses a credentialIndex outside the supported range", async () => {
    await expect(
      applyClearCredential(
        makeEnv(storage),
        ENTITY,
        {
          credential: {
            credentialType: DoorLock.CredentialType.Pin,
            credentialIndex: 9,
          },
        },
        undefined,
        1,
      ),
    ).rejects.toMatchObject({ code: Status.InvalidCommand });
    expect(storage.hasCredential(ENTITY)).toBe(true);
  });

  it("does NOT delete for a non-PIN credential type", async () => {
    await applyClearCredential(
      makeEnv(storage),
      ENTITY,
      {
        credential: {
          credentialType: DoorLock.CredentialType.Rfid,
          credentialIndex: 1,
        },
      },
      undefined,
      1,
    );
    expect(storage.hasCredential(ENTITY)).toBe(true);
  });
});

describe("usercode passthrough builders (#418)", () => {
  it("zwave_js set uses the usercode key", () => {
    expect(
      buildUsercodeSetAction("zwave_js.set_lock_usercode", 3, "4321"),
    ).toEqual({
      action: "zwave_js.set_lock_usercode",
      data: { code_slot: 3, usercode: "4321" },
    });
  });

  it("zha set uses the user_code key", () => {
    expect(buildUsercodeSetAction("zha.set_lock_user_code", 2, "1111")).toEqual(
      {
        action: "zha.set_lock_user_code",
        data: { code_slot: 2, user_code: "1111" },
      },
    );
  });

  it("zwave_js clear derives from the set service", () => {
    expect(buildUsercodeClearAction("zwave_js.set_lock_usercode", 3)).toEqual({
      action: "zwave_js.clear_lock_usercode",
      data: { code_slot: 3 },
    });
  });

  it("zha clear derives from the set service", () => {
    expect(buildUsercodeClearAction("zha.set_lock_user_code", 2)).toEqual({
      action: "zha.clear_lock_user_code",
      data: { code_slot: 2 },
    });
  });
});

describe("SetCredential ownership rules", () => {
  let storage: FakeStorage;

  beforeEach(() => {
    storage = new FakeStorage();
  });

  async function add(fabric: number, pin = "1234") {
    return applySetCredential(
      makeEnv(storage),
      ENTITY,
      {
        operationType: DoorLock.DataOperationType.Add,
        credential: {
          credentialType: DoorLock.CredentialType.Pin,
          credentialIndex: 1,
        },
        credentialData: new TextEncoder().encode(pin),
        userIndex: 1,
        userStatus: null,
        userType: null,
      } as never,
      fabric,
      PIN_LENGTHS,
    );
  }

  async function modify(fabric: number, pin = "5678") {
    return applySetCredential(
      makeEnv(storage),
      ENTITY,
      {
        operationType: DoorLock.DataOperationType.Modify,
        credential: {
          credentialType: DoorLock.CredentialType.Pin,
          credentialIndex: 1,
        },
        credentialData: new TextEncoder().encode(pin),
        userIndex: 1,
        userStatus: null,
        userType: null,
      } as never,
      fabric,
      PIN_LENGTHS,
    );
  }

  it("refuses to Add over an occupied slot", async () => {
    expect((await add(3)).status).toBe(0x00);
    expect((await add(3)).status).not.toBe(0x00);
    expect(storage.getCredential(ENTITY)?.pinCodeHash).toBe("hash:1234");
  });

  it("refuses to Modify a slot that has no PIN", async () => {
    expect((await modify(3)).status).not.toBe(0x00);
  });

  it("refuses a Modify from another fabric", async () => {
    await add(3);
    expect((await modify(4)).status).not.toBe(0x00);
    expect(storage.getCredential(ENTITY)?.pinCodeHash).toBe("hash:1234");
  });

  it("lets the creating fabric Modify", async () => {
    await add(3);
    expect((await modify(3)).status).toBe(0x00);
    expect(storage.getCredential(ENTITY)?.pinCodeHash).toBe("hash:5678");
  });

  it("still allows Add after SetUser reserved the slot without a PIN", async () => {
    await applySetUser(
      makeEnv(storage),
      ENTITY,
      {
        operationType: DoorLock.DataOperationType.Add,
        userIndex: 1,
        userName: "Front",
        userUniqueId: 1,
        userStatus: null,
        userType: null,
        credentialRule: null,
      } as never,
      3,
    );
    expect((await add(3)).status).toBe(0x00);
  });
});

describe("SetUser ownership rules", () => {
  let storage: FakeStorage;

  beforeEach(() => {
    storage = new FakeStorage();
  });

  function request(op: "Add" | "Modify", userName: string | null) {
    return {
      operationType: DoorLock.DataOperationType[op],
      userIndex: 1,
      userName,
      userUniqueId: null,
      userStatus: null,
      userType: null,
      credentialRule: null,
    } as never;
  }

  it("refuses to Add over an occupied user slot", async () => {
    await applySetUser(makeEnv(storage), ENTITY, request("Add", "Front"), 3);
    await expect(
      applySetUser(makeEnv(storage), ENTITY, request("Add", "Other"), 3),
    ).rejects.toThrow();
  });

  it("refuses to Modify a user slot that does not exist", async () => {
    await expect(
      applySetUser(makeEnv(storage), ENTITY, request("Modify", "Front"), 3),
    ).rejects.toThrow();
  });

  it("refuses a rename from another fabric", async () => {
    await applySetUser(makeEnv(storage), ENTITY, request("Add", "Front"), 3);
    await expect(
      applySetUser(makeEnv(storage), ENTITY, request("Modify", "Theirs"), 4),
    ).rejects.toThrow();
    expect(storage.getCredential(ENTITY)?.userName).toBe("Front");
  });
});

describe("physical programming failures", () => {
  let storage: FakeStorage;

  beforeEach(() => {
    storage = new FakeStorage();
  });

  const failing = [
    {
      service: "zha.set_lock_user_code",
      slot: 1,
      program: async () => {
        throw new Error("lock said no");
      },
    },
  ];

  it("does not store a PIN the lock refused", async () => {
    const response = await applySetCredential(
      makeEnv(storage),
      ENTITY,
      {
        operationType: DoorLock.DataOperationType.Add,
        credential: {
          credentialType: DoorLock.CredentialType.Pin,
          credentialIndex: 1,
        },
        credentialData: new TextEncoder().encode("1234"),
        userIndex: 1,
        userStatus: null,
        userType: null,
      } as never,
      3,
      PIN_LENGTHS,
      failing,
    );

    expect(response.status).not.toBe(0x00);
    expect(storage.hasCredential(ENTITY)).toBe(false);
  });

  it("keeps the PIN when the lock could not clear it", async () => {
    await applySetCredential(
      makeEnv(storage),
      ENTITY,
      {
        operationType: DoorLock.DataOperationType.Add,
        credential: {
          credentialType: DoorLock.CredentialType.Pin,
          credentialIndex: 1,
        },
        credentialData: new TextEncoder().encode("1234"),
        userIndex: 1,
        userStatus: null,
        userType: null,
      } as never,
      3,
      PIN_LENGTHS,
    );

    await expect(
      applyClearCredential(
        makeEnv(storage),
        ENTITY,
        { credential: null } as never,
        failing,
        3,
      ),
    ).rejects.toThrow("Could not clear the PIN on the lock");
    expect(storage.hasCredential(ENTITY)).toBe(true);
  });
});

describe("multiple PIN users (#583)", () => {
  const entityId = "lock.front";
  const CAPACITY = 10;
  const { Add, Modify } = DoorLock.DataOperationType;

  async function setup(credentials: unknown[] = []) {
    const storage = new LockCredentialStorage({
      createContext: () => ({
        get: async () => ({ version: 3, credentials }),
        set: async () => {},
      }),
    } as unknown as ConstructorParameters<typeof LockCredentialStorage>[0]);
    await storage.construction;
    return { storage, env: { get: () => storage } };
  }

  // Records with a placeholder hash, for tests that only need occupied indexes.
  const occupied = (...slots: number[]) =>
    slots.map((slot) => ({
      entityId,
      ...(slot === 1 ? {} : { slot }),
      pinCodeHash: "aa",
      pinCodeSalt: "bb",
      enabled: true,
      createdAt: 1,
      updatedAt: 1,
    }));

  const pin = (credentialIndex: number) => ({
    credentialType: DoorLock.CredentialType.Pin,
    credentialIndex,
  });

  function setCredential(
    env: { get: () => LockCredentialStorage },
    credentialIndex: number,
    code: string,
    userIndex: number | null,
    operationType = Add,
    fabric: [number, string] = [1, "fabric-a"],
  ) {
    return applySetCredential(
      env,
      entityId,
      {
        operationType,
        credential: pin(credentialIndex),
        credentialData: new TextEncoder().encode(code),
        userIndex,
        userStatus: null,
        userType: null,
      },
      fabric[0],
      PIN_LENGTHS,
      undefined,
      CAPACITY,
      fabric[1],
    );
  }

  function setUser(
    env: { get: () => LockCredentialStorage },
    userIndex: number,
    operationType = Add,
    userStatus: DoorLock.UserStatus | null = null,
  ) {
    return applySetUser(
      env,
      entityId,
      {
        operationType,
        userIndex,
        userName: null,
        userUniqueId: null,
        userStatus,
        userType: null,
        credentialRule: null,
      },
      1,
      CAPACITY,
      "fabric-a",
    );
  }

  it("gives two parallel index 0 Adds their own slots", async () => {
    const { storage, env } = await setup();
    const [first, second] = await Promise.all([
      setCredential(env, 0, "1111", null),
      setCredential(env, 0, "2222", null),
    ]);
    expect([first.status, second.status]).toEqual([0, 0]);
    expect(first.userIndex).not.toBe(second.userIndex);
    expect(await storage.verifyPin(entityId, "1111")).toBeDefined();
    expect(await storage.verifyPin(entityId, "2222")).toBeDefined();
  });

  it("lets any fabric clear, but only the creator modify", async () => {
    const { storage, env } = await setup();
    const fabricB: [number, string] = [2, "fabric-b"];
    await storage.setCredential({ entityId, pinCode: "1111" });
    expect((await setCredential(env, 2, "2222", null)).userIndex).toBe(2);
    const modify = await setCredential(env, 2, "3333", 2, Modify, fabricB);
    expect(modify.status).toBe(Status.InvalidCommand);
    expect(await storage.verifyPin(entityId, "2222")).toBeDefined();

    await applyClearCredential(
      env,
      entityId,
      { credential: pin(2) },
      undefined,
      CAPACITY,
    );
    expect(await storage.verifyPin(entityId, "2222")).toBeUndefined();

    await setCredential(env, 2, "2222", 2);
    await applyClearUser(env, entityId, { userIndex: 2 }, undefined, CAPACITY);
    expect(storage.getCredential(entityId, 2)).toBeUndefined();

    await setCredential(env, 3, "3333", 3);
    await applyClearCredential(
      env,
      entityId,
      { credential: null },
      undefined,
      CAPACITY,
    );
    expect(storage.getSlots(entityId)).toEqual([]);

    await setUser(env, 4);
    await setCredential(env, 5, "5555", 5);
    await applyClearUser(
      env,
      entityId,
      { userIndex: 0xfffe },
      undefined,
      CAPACITY,
    );
    expect(storage.getSlots(entityId)).toEqual([]);
  });

  it("keeps credential and user index apart", async () => {
    const { storage, env } = await setup();
    await setUser(env, 1);
    await setUser(env, 2);
    const result = await setCredential(env, 1, "4821", 2);
    expect(result.status).toBe(Status.Success);
    expect(result.userIndex).toBe(2);
    expect(
      buildGetCredentialStatusResponse(
        env,
        entityId,
        { credential: pin(1) },
        CAPACITY,
      ).userIndex,
    ).toBe(2);
    expect(
      buildGetUserResponse(env, entityId, 2, CAPACITY).credentials,
    ).toEqual([pin(1)]);
    expect(
      buildGetUserResponse(env, entityId, 1, CAPACITY).credentials,
    ).toEqual([]);
    expect(await storage.verifyPin(entityId, "4821")).toBeDefined();

    await applyClearCredential(
      env,
      entityId,
      { credential: pin(1) },
      undefined,
      CAPACITY,
    );
    expect(storage.getSlots(entityId)).toEqual([1]);
  });

  it("refuses a PIN another index already uses", async () => {
    const { env } = await setup();
    expect((await setCredential(env, 1, "1234", 1)).status).toBe(0);
    expect((await setCredential(env, 2, "1234", 2)).status).toBe(
      DoorLock.StatusCode.Duplicate,
    );
    expect((await setCredential(env, 2, "5678", 2)).status).toBe(0);
    expect((await setCredential(env, 2, "1234", 2, Modify)).status).toBe(
      DoorLock.StatusCode.Duplicate,
    );
    expect((await setCredential(env, 2, "5678", 2, Modify)).status).toBe(0);
  });

  it("allows unchanged owned legacy duplicates but rejects other fabrics and new duplicates", async () => {
    const { storage, env } = await setup();
    await storage.setCredential(
      {
        entityId,
        pinCode: "1234",
        enabled: false,
        creatorFabricIndex: 1,
        creatorFabricId: "fabric-a",
      },
      1,
    );
    await storage.setCredential(
      {
        entityId,
        pinCode: "1234",
        enabled: true,
        creatorFabricIndex: 1,
        creatorFabricId: "fabric-a",
      },
      2,
    );
    expect((await setCredential(env, 2, "1234", 2, Modify)).status).toBe(
      Status.Success,
    );
    expect(storage.getCredential(entityId, 1)?.enabled).toBe(false);
    expect(
      (await setCredential(env, 2, "1234", 2, Modify, [2, "fabric-b"])).status,
    ).toBe(Status.InvalidCommand);
    expect((await setCredential(env, 3, "1234", 3)).status).toBe(
      DoorLock.StatusCode.Duplicate,
    );
  });

  it("only accepts index 0 as SetCredential's credentialIndex", async () => {
    const { storage, env } = await setup();
    await storage.setCredential({ entityId, pinCode: "1111" });
    await expect(
      applyClearUser(env, entityId, { userIndex: 0 }, undefined, CAPACITY),
    ).rejects.toMatchObject({ code: Status.InvalidCommand });
    await expect(
      Promise.resolve().then(() =>
        buildGetUserResponse(env, entityId, 0, CAPACITY),
      ),
    ).rejects.toMatchObject({ code: Status.InvalidCommand });
    await expect(
      applyClearCredential(
        env,
        entityId,
        { credential: pin(0) },
        undefined,
        CAPACITY,
      ),
    ).rejects.toMatchObject({ code: Status.InvalidCommand });
    expect(await storage.verifyPin(entityId, "1111")).toBeDefined();

    const picked = await setCredential(env, 0, "2222", null);
    expect(picked.status).toBe(0);
    expect(picked.userIndex).toBe(2);
  });

  it("answers Occupied, InvalidCommand and the next free index", async () => {
    const { env } = await setup(occupied(1, 2));
    const taken = await setCredential(env, 2, "9999", null);
    expect(taken.status).toBe(DoorLock.StatusCode.Occupied);
    expect(taken.nextCredentialIndex).toBe(3);
    expect((await setCredential(env, 11, "9999", null)).status).toBe(
      Status.InvalidCommand,
    );
    const added = await setCredential(env, 4, "9999", null);
    expect(added.status).toBe(0);
    expect(added.userIndex).toBe(3);
    expect(added.nextCredentialIndex).toBe(5);

    // Controllers can discover later users even if earlier slots are empty.
    const sparse = await setup(occupied(1, 7));
    expect(
      buildGetUserResponse(sparse.env, entityId, 2, CAPACITY).nextUserIndex,
    ).toBe(7);

    const full = await setup(occupied(1, 2, 3, 4, 5, 6, 7, 8, 9, 10));
    const none = await setCredential(full.env, 0, "9999", null);
    expect(none.status).toBe(DoorLock.StatusCode.Occupied);
    expect(none.nextCredentialIndex).toBeNull();
  });

  it("refuses SetUser Add on an occupied slot with Occupied", async () => {
    const { env } = await setup();
    await setUser(env, 3);
    await expect(setUser(env, 3)).rejects.toMatchObject({
      code: Status.Failure,
      clusterCode: DoorLock.StatusCode.Occupied,
    });
    await expect(setUser(env, 11)).rejects.toMatchObject({
      code: Status.InvalidCommand,
    });
  });

  it("reports the creator fabric by this bridge's index", async () => {
    const { storage, env } = await setup();
    await setCredential(env, 1, "1111", 1, Add, [1, "fabric-a"]);
    await storage.setCredential(
      { entityId, pinCode: "2222", creatorFabricIndex: 6 },
      2,
    );
    const fabrics = [
      { fabricIndex: 4, globalId: { toString: () => "fabric-a" } },
    ];
    const here = { ...env, maybeGet: () => ({ fabrics }) as never };
    const user = (index: number, on: typeof env) =>
      buildGetUserResponse(on, entityId, index, CAPACITY).creatorFabricIndex;
    expect(user(1, here)).toBe(4);
    expect(user(1, env)).toBeNull();
    expect(user(2, here)).toBe(6);
    expect(
      buildGetCredentialStatusResponse(
        here,
        entityId,
        { credential: pin(1) },
        CAPACITY,
      ).creatorFabricIndex,
    ).toBe(4);
  });

  it("follows the user status", async () => {
    const { storage, env } = await setup();
    await storage.setCredential({ entityId, pinCode: "1111" });
    await storage.setCredential({ entityId, pinCode: "2222" }, 2);
    await setUser(env, 2, Modify, DoorLock.UserStatus.OccupiedDisabled);
    expect(await storage.verifyPin(entityId, "2222")).toBeUndefined();
    expect(buildGetUserResponse(env, entityId, 2, CAPACITY).userStatus).toBe(
      DoorLock.UserStatus.OccupiedDisabled,
    );
    expect(
      buildGetCredentialStatusResponse(
        env,
        entityId,
        { credential: pin(2) },
        CAPACITY,
      ).credentialExists,
    ).toBe(true);
    expect(storage.hasCredential(entityId)).toBe(true);

    await setUser(env, 2, Modify, DoorLock.UserStatus.OccupiedEnabled);
    expect(await storage.verifyPin(entityId, "2222")).toBeDefined();
  });

  it("modifies the only PIN on index 0 without a user index", async () => {
    const { storage, env } = await setup();
    await setCredential(env, 3, "1111", 2);
    const modified = await setCredential(env, 0, "2222", null, Modify);
    expect(modified.status).toBe(0);
    expect(modified.userIndex).toBe(2);
    expect(await storage.verifyPin(entityId, "2222")).toBeDefined();
    expect(await storage.verifyPin(entityId, "1111")).toBeUndefined();

    await setCredential(env, 4, "3333", 4);
    expect((await setCredential(env, 0, "4444", null, Modify)).status).toBe(
      Status.InvalidCommand,
    );
    expect(await storage.verifyPin(entityId, "4444")).toBeUndefined();
  });

  it("answers ResourceExhausted to an Add for a user that has a PIN", async () => {
    const { env } = await setup();
    await setCredential(env, 1, "1111", 1);
    for (const credentialIndex of [0, 2]) {
      expect(
        (await setCredential(env, credentialIndex, "2222", 1)).status,
      ).toBe(Status.ResourceExhausted);
    }
  });

  it("clears every PIN of a lock that became a passthrough lock", async () => {
    const { storage, env } = await setup();
    await storage.setCredential({ entityId, pinCode: "2222" }, 2);
    const passthrough = {
      service: "zwave_js.set_lock_usercode",
      slot: 1,
      program: async () => {},
    };
    await applyClearCredential(
      env,
      entityId,
      { credential: pin(0xfffe) },
      [passthrough],
      1,
    );
    expect(storage.getSlots(entityId)).toEqual([]);
  });

  it("puts a PIN without user index on a PIN-less user when no slot is free", async () => {
    for (const credentialIndex of [0, 1]) {
      const { storage, env } = await setup();
      await setUser(env, 1);
      const result = await applySetCredential(
        env,
        entityId,
        {
          operationType: Add,
          credential: pin(credentialIndex),
          credentialData: new TextEncoder().encode("1234"),
          userIndex: null,
          userStatus: null,
          userType: null,
        },
        1,
        PIN_LENGTHS,
        undefined,
        1,
        "fabric-a",
      );
      expect(result.status).toBe(0);
      expect(result.userIndex).toBe(1);
      expect(await storage.verifyPin(entityId, "1234")).toBeDefined();
    }

    const full = await setup(occupied(1, 2, 3, 4, 5, 6, 7, 8, 9, 10));
    expect((await setCredential(full.env, 0, "9999", null)).status).toBe(
      DoorLock.StatusCode.Occupied,
    );
    const foreign = await setup([
      ...occupied(1, 2, 3, 4, 5, 6, 7, 8, 9),
      { ...occupied(10)[0], pinCodeHash: "", creatorFabricId: "fabric-b" },
    ]);
    expect((await setCredential(foreign.env, 0, "9999", null)).status).toBe(
      DoorLock.StatusCode.Occupied,
    );
  });

  it("keeps an explicit disable through a new PIN, a Modify and a reload, not ClearCredential", async () => {
    let data: unknown = { version: 3, credentials: [] };
    const appStorage = {
      createContext: () => ({
        get: async () => data,
        set: async (_key: string, value: unknown) => {
          data = JSON.parse(JSON.stringify(value));
        },
      }),
    } as unknown as ConstructorParameters<typeof LockCredentialStorage>[0];
    const load = async () => {
      const storage = new LockCredentialStorage(appStorage);
      await storage.construction;
      return { storage, env: { get: () => storage } };
    };
    const { OccupiedDisabled, OccupiedEnabled } = DoorLock.UserStatus;

    let { storage, env } = await load();
    await setUser(env, 1, Add, OccupiedDisabled);
    expect(buildGetUserResponse(env, entityId, 1, CAPACITY).userStatus).toBe(
      OccupiedDisabled,
    );
    expect((await setCredential(env, 1, "1234", 1)).status).toBe(0);
    expect(await storage.verifyPin(entityId, "1234")).toBeUndefined();
    expect((await setCredential(env, 1, "5678", 1, Modify)).status).toBe(0);

    ({ storage, env } = await load());
    expect(buildGetUserResponse(env, entityId, 1, CAPACITY).userStatus).toBe(
      OccupiedDisabled,
    );
    expect(await storage.verifyPin(entityId, "5678")).toBeUndefined();

    await setUser(env, 1, Modify, OccupiedEnabled);
    expect(await storage.verifyPin(entityId, "5678")).toBeDefined();
    expect(storage.getCredential(entityId)).not.toHaveProperty("disabled");

    // clearing the last PIN frees the user, a new person gets a working PIN
    await setUser(env, 1, Modify, OccupiedDisabled);
    await applyClearCredential(
      env,
      entityId,
      { credential: pin(1) },
      undefined,
      CAPACITY,
    );
    expect(buildGetUserResponse(env, entityId, 1, CAPACITY).userStatus).toBe(
      DoorLock.UserStatus.Available,
    );
    await setUser(env, 1);
    expect((await setCredential(env, 1, "2468", 1)).status).toBe(0);
    expect(await storage.verifyPin(entityId, "2468")).toBeDefined();
  });

  it("honours the status of a SetCredential that creates the user", async () => {
    // a PIN-less user stored by an older version still gets a working PIN
    const { storage, env } = await setup([
      {
        entityId,
        pinCodeHash: "",
        pinCodeSalt: "",
        enabled: false,
        createdAt: 1,
        updatedAt: 1,
      },
    ]);
    expect((await setCredential(env, 1, "1111", 1)).status).toBe(0);
    expect(await storage.verifyPin(entityId, "1111")).toBeDefined();

    const created = await applySetCredential(
      env,
      entityId,
      {
        operationType: Add,
        credential: pin(0),
        credentialData: new TextEncoder().encode("2222"),
        userIndex: null,
        userStatus: DoorLock.UserStatus.OccupiedDisabled,
        userType: null,
      },
      1,
      PIN_LENGTHS,
      undefined,
      CAPACITY,
      "fabric-a",
    );
    expect(created.status).toBe(0);
    expect(await storage.verifyPin(entityId, "2222")).toBeUndefined();
    expect(
      buildGetUserResponse(env, entityId, created.userIndex ?? 0, CAPACITY)
        .userStatus,
    ).toBe(DoorLock.UserStatus.OccupiedDisabled);
  });

  it("refuses to leave a keypad PIN disabled", async () => {
    const { storage, env } = await setup();
    const program = vi.fn(async () => {});
    const keypad = [
      { service: "zwave_js.set_lock_usercode", slot: 3, program },
    ];
    const { OccupiedDisabled, OccupiedEnabled } = DoorLock.UserStatus;
    const add = (userStatus: DoorLock.UserStatus | null) =>
      applySetCredential(
        env,
        entityId,
        {
          operationType: Add,
          credential: pin(1),
          credentialData: new TextEncoder().encode("1234"),
          userIndex: null,
          userStatus,
          userType: null,
        },
        1,
        PIN_LENGTHS,
        keypad,
        1,
        "fabric-a",
      );
    const status = (
      operationType: DoorLock.DataOperationType,
      userStatus: DoorLock.UserStatus,
    ) =>
      applySetUser(
        env,
        entityId,
        {
          operationType,
          userIndex: 1,
          userName: null,
          userUniqueId: null,
          userStatus,
          userType: null,
          credentialRule: null,
        },
        1,
        1,
        "fabric-a",
        keypad,
      );

    expect((await add(OccupiedDisabled)).status).toBe(Status.InvalidCommand);
    expect(storage.getSlots(entityId)).toEqual([]);
    // a disabled user without a PIN is fine, a PIN for it is not
    await status(Add, OccupiedDisabled);
    expect((await add(null)).status).toBe(Status.InvalidCommand);
    expect(program).not.toHaveBeenCalled();

    await status(Modify, OccupiedEnabled);
    expect((await add(null)).status).toBe(0);
    expect(program).toHaveBeenCalledTimes(1);
    await expect(status(Modify, OccupiedDisabled)).rejects.toMatchObject({
      code: Status.InvalidCommand,
    });
    expect(await storage.verifyPin(entityId, "1234")).toBeDefined();
    expect(program).toHaveBeenCalledTimes(1);
  });

  it("still renames a user whose older keypad PIN is disabled", async () => {
    const { storage, env } = await setup([
      {
        entityId,
        pinCodeHash: "aa",
        pinCodeSalt: "bb",
        enabled: false,
        createdAt: 1,
        updatedAt: 1,
      },
    ]);
    const program = vi.fn(async () => {});
    const keypad = [
      { service: "zwave_js.set_lock_usercode", slot: 3, program },
    ];
    const user = (userStatus: DoorLock.UserStatus | null) =>
      applySetUser(
        env,
        entityId,
        {
          operationType: Modify,
          userIndex: 1,
          userName: "Guest",
          userUniqueId: null,
          userStatus,
          userType: null,
          credentialRule: null,
        },
        1,
        1,
        "fabric-a",
        keypad,
      );
    await user(null);
    expect(storage.getCredential(entityId)?.userName).toBe("Guest");
    await expect(
      user(DoorLock.UserStatus.OccupiedDisabled),
    ).rejects.toMatchObject({ code: Status.InvalidCommand });
    expect(program).not.toHaveBeenCalled();
  });

  it("answers Failure without calling Home Assistant while it is unreachable", async () => {
    const { storage, env } = await setup();
    const callAction = vi.fn(async () => {});
    const keypad = keypadsOf(
      [{ lockUsercodeService: "zwave_js.set_lock_usercode" }],
      entityId,
      { available: false, callAction } as never,
    );
    const added = await applySetCredential(
      env,
      entityId,
      {
        operationType: Add,
        credential: pin(1),
        credentialData: new TextEncoder().encode("1234"),
        userIndex: 1,
        userStatus: null,
        userType: null,
      },
      1,
      PIN_LENGTHS,
      keypad,
      1,
      "fabric-a",
    );
    expect(added.status).toBe(Status.Failure);
    expect(storage.getSlots(entityId)).toEqual([]);

    await storage.setCredential({ entityId, pinCode: "1234" });
    await expect(
      applyClearCredential(env, entityId, { credential: pin(1) }, keypad, 1),
    ).rejects.toMatchObject({ code: Status.Failure });
    expect(await storage.verifyPin(entityId, "1234")).toBeDefined();
    expect(callAction).not.toHaveBeenCalled();
  });

  it("clears the keypad only for a stored PIN within the capacity", async () => {
    const { storage, env } = await setup();
    const program = vi.fn(async () => {});
    const keypad = [
      { service: "zwave_js.set_lock_usercode", slot: 3, program },
    ];
    await applyClearCredential(
      env,
      entityId,
      { credential: pin(1) },
      keypad,
      1,
    );
    await applyClearCredential(env, entityId, { credential: null }, keypad, 1);
    await applyClearUser(env, entityId, { userIndex: 0xfffe }, keypad, 1);
    expect(program).not.toHaveBeenCalled();

    // a stale PIN above the capacity is deleted but was never on the keypad
    await storage.setCredential({ entityId, pinCode: "5555" }, 5);
    await applyClearUser(env, entityId, { userIndex: 0xfffe }, keypad, 1);
    expect(storage.getSlots(entityId)).toEqual([]);
    await storage.setCredential({ entityId, pinCode: "5555" }, 5);
    await applyClearCredential(
      env,
      entityId,
      { credential: pin(0xfffe) },
      keypad,
      1,
    );
    expect(storage.getSlots(entityId)).toEqual([]);
    expect(program).not.toHaveBeenCalled();

    await storage.setCredential({ entityId, pinCode: "1111" });
    await storage.setCredential({ entityId, pinCode: "5555" }, 5);
    await applyClearCredential(env, entityId, { credential: null }, keypad, 1);
    expect(program).toHaveBeenCalledTimes(1);
    expect(storage.getSlots(entityId)).toEqual([]);
  });

  it("still answers Duplicate to an Add on a legacy duplicate PIN", async () => {
    const { storage, env } = await setup();
    await storage.setCredential({ entityId, pinCode: "1234" }, 1);
    await storage.setCredential({ entityId, pinCode: "1234" }, 2);
    expect((await setCredential(env, 2, "1234", null)).status).toBe(
      DoorLock.StatusCode.Duplicate,
    );
  });
});

describe("credential status schema", () => {
  it("includes both global and DoorLock statuses without mutating upstream", () => {
    const schema = credentialResponseSchema(DoorLockServer.schema);
    const status = schema.commands
      .find((c) => c.name === "SetCredentialResponse")!
      .fields.find((f) => f.id === 0)!;
    expect(status.type).toBe("enum8");
    for (const code of [
      Status.Success,
      Status.Failure,
      Status.InvalidCommand,
      DoorLock.StatusCode.Duplicate,
      DoorLock.StatusCode.Occupied,
    ])
      expect(status.children.some((f) => f.id === code)).toBe(true);
    expect(
      DoorLockServer.schema.commands
        .find((c) => c.name === "SetCredentialResponse")!
        .fields.find((f) => f.id === 0)!.type,
    ).toBe("status");
  });

  it("passes matter.js response validation with Duplicate and Occupied", () => {
    const config = {} as Parameters<typeof LockServerWithPin>[0];
    for (const server of [
      LockServerWithPin(config),
      LockServerWithPinAndUnbolt(config),
    ]) {
      const response = server.schema.commands.find(
        (c) => c.name === "SetCredentialResponse",
      )!;
      const validate = server.supervisor.get(response).validate!;
      for (const status of [
        DoorLock.StatusCode.Duplicate,
        DoorLock.StatusCode.Occupied,
      ]) {
        expect(() =>
          validate(
            { status, userIndex: null, nextCredentialIndex: 2 },
            {} as never,
            { path: new DataModelPath(response.path) },
          ),
        ).not.toThrow();
      }
    }
  });
});

describe("controller source from lock command context", () => {
  it.each([
    [0x6006, 1, "Google"],
    [0xfff0, 1, "Matter controller (vendor 65520)"],
    [0x6006, undefined, undefined],
  ])("forwards vendor %s with fabric %s as %s", (vendor, fabric, expected) => {
    const action = { action: "lock.unlock", data: { code: "1234" } };
    const callAction = vi.fn();
    const config = {
      lock: () => action,
      unlock: () => action,
      getLockState: () => DoorLock.LockState.Locked,
    };
    const Behavior = LockServer(config);
    const fake = {
      context: { fabric, subject: { kind: "node", id: 1n } },
      env: { maybeGet: () => ({ maybeFor: () => ({ rootVendorId: vendor }) }) },
      agent: { get: () => ({ callAction }) },
      state: { config },
      internal: {},
    };
    Behavior.prototype.unlockDoor.call(fake as never);
    expect(callAction).toHaveBeenCalledExactlyOnceWith(
      expected === undefined ? action : { ...action, source: expected },
    );
    expect(action).not.toHaveProperty("source");
  });
});
