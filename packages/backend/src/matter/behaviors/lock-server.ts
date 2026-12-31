import {
  classifyController,
  type EntityMappingConfig,
  type HomeAssistantEntityInformation,
  type LockCredential,
} from "@home-assistant-matter-hub/common";
import { Logger, Seconds, Time, type Timer, Timestamp } from "@matter/general";
import type { ClusterBehavior } from "@matter/main";
import {
  DoorLockServer as Base,
  type DoorLockBaseServer,
} from "@matter/main/behaviors";
import { DoorLock } from "@matter/main/clusters";
import {
  type ClusterModel,
  CommandModel,
  FieldModel,
} from "@matter/main/model";
import { FabricManager } from "@matter/main/protocol";
import {
  FabricIndex,
  type NodeId,
  Status,
  StatusCode,
  StatusResponseError,
} from "@matter/main/types";
import { EntityStateProvider } from "../../services/bridges/entity-state-provider.js";
import {
  type HomeAssistantAction,
  HomeAssistantActions,
} from "../../services/home-assistant/home-assistant-actions.js";
import { BridgeStorage } from "../../services/storage/bridge-storage.js";
import { EntityMappingStorage } from "../../services/storage/entity-mapping-storage.js";
import {
  LockCredentialStorage,
  MAX_PIN_SLOTS,
  pinStartsEnabled,
} from "../../services/storage/lock-credential-storage.js";
import { applyPatchState } from "../../utils/apply-patch-state.js";
import { trimToLength } from "../../utils/trim-to-length.js";
import { HomeAssistantEntityBehavior } from "./home-assistant-entity-behavior.js";
import type { ValueGetter, ValueSetter } from "./utils/cluster-config.js";

import LockState = DoorLock.LockState;

const logger = Logger.get("LockServer");

/** DoorLock response status permits global AND cluster-specific status values. */
export function credentialResponseSchema(base: ClusterModel): ClusterModel {
  const schema = base.clone();
  const response = schema.commands.find(
    (command) => command.name === "SetCredentialResponse",
  );
  const status = response?.fields.find((field) => field.id === 0);
  if (!status) throw new Error("Missing SetCredentialResponse status schema");
  const patchedStatus = new FieldModel(status);
  patchedStatus.type = "enum8";
  patchedStatus.children = [
    ...Object.entries(Status)
      .filter(([, value]) => typeof value === "number")
      .map(
        ([name, id]) =>
          new FieldModel({ name, id: id as number, conformance: "M" }),
      ),
    new FieldModel({
      name: "Duplicate",
      id: DoorLock.StatusCode.Duplicate,
      conformance: "M",
    }),
    new FieldModel({
      name: "Occupied",
      id: DoorLock.StatusCode.Occupied,
      conformance: "M",
    }),
  ];
  const patchedResponse = new CommandModel(response!.valueOf());
  patchedResponse.children = response!.fields.map((field) =>
    field.id === 0 ? patchedStatus : new FieldModel(field),
  );
  const ownIndex = schema.children.findIndex(
    (child) => child.name === "SetCredentialResponse",
  );
  if (ownIndex >= 0) schema.children.splice(ownIndex, 1, patchedResponse);
  else schema.children.push(patchedResponse);
  return schema;
}

export interface LockServerConfig {
  getLockState: ValueGetter<LockState>;
  lock: ValueSetter<void>;
  unlock: ValueSetter<void>;
  unlatch?: ValueSetter<void>;
}

// Keypad passthrough programs one configured physical slot. Bridge-managed
// users have independent PIN slots in Matter Hub.
export const SUPPORTED_SLOT = 1;

export function normalizeSupportedIndex(
  index: number | null | undefined,
  capacity = SUPPORTED_SLOT,
): number | null {
  return index != null &&
    Number.isInteger(index) &&
    index >= 1 &&
    index <= capacity
    ? index
    : null;
}

/**
 * Opt-in passthrough that also programs the physical lock slot via an
 * integration-specific HA service when the PIN credential changes (#418).
 */
export interface UsercodePassthrough {
  service: string;
  slot: number;
  /**
   * Programs the physical lock and settles with it. The debounced fire and
   * forget path reported success to the controller while the lock had rejected
   * the code, which for a clear leaves a working keypad code behind.
   */
  program: (action: HomeAssistantAction) => Promise<void>;
}

// zha names the PIN field user_code, z-wave calls it usercode.
export function buildUsercodeSetAction(
  service: string,
  slot: number,
  pin: string,
): HomeAssistantAction {
  const pinKey = service.split(".")[0] === "zha" ? "user_code" : "usercode";
  return { action: service, data: { code_slot: slot, [pinKey]: pin } };
}

export function buildUsercodeClearAction(
  service: string,
  slot: number,
): HomeAssistantAction {
  return {
    action: service.replace(".set_", ".clear_"),
    data: { code_slot: slot },
  };
}

// Reads the passthrough config off an entity mapping. Undefined = feature off.
export function usercodePassthroughFrom(
  mapping:
    | Pick<EntityMappingConfig, "lockUsercodeService" | "lockUsercodeSlot">
    | undefined,
  entityId: string,
  actions: HomeAssistantActions,
): UsercodePassthrough | undefined {
  const service = mapping?.lockUsercodeService?.trim();
  if (!service) {
    return undefined;
  }
  return {
    service,
    slot: mapping?.lockUsercodeSlot ?? 1,
    program: async (action) => {
      // Optional call: test stubs define neither member.
      if (
        actions.available === false ||
        actions.isTargetBlocked?.(entityId) === true
      ) {
        throw new Error("Home Assistant is not reachable");
      }
      const [domain, name] = action.action.split(".");
      await actions.callAction(domain, name, action.data, {
        entity_id: entityId,
      });
    },
  };
}

// Several bridges can map one lock, each keypad slot is programmed once.
export function keypadsOf(
  mappings: Partial<EntityMappingConfig>[],
  entityId: string,
  actions: HomeAssistantActions,
): UsercodePassthrough[] {
  const all = mappings.flatMap(
    (mapping) => usercodePassthroughFrom(mapping, entityId, actions) ?? [],
  );
  return all.filter(
    (keypad, index) =>
      all.findIndex(
        (other) =>
          other.service === keypad.service && other.slot === keypad.slot,
      ) === index,
  );
}

export function mappingsOnAllBridges(
  { bridges }: BridgeStorage,
  mappings: EntityMappingStorage,
  entityId: string,
): EntityMappingConfig[] {
  return bridges.flatMap((b) => mappings.getMapping(b.id, entityId) ?? []);
}

// All bridges share the stored PINs of a lock, so a PIN changed on this one
// also has to reach a keypad that only another bridge maps.
function passthroughsOf(homeAssistant: HomeAssistantEntityBehavior) {
  const { entityId, env } = homeAssistant;
  const bridges = env.maybeGet(BridgeStorage);
  const mappings = env.maybeGet(EntityMappingStorage);
  return keypadsOf(
    [
      homeAssistant.state.mapping ?? {},
      ...(bridges && mappings
        ? mappingsOnAllBridges(bridges, mappings, entityId)
        : []),
    ],
    entityId,
    env.get(HomeAssistantActions),
  );
}

// Throws after the first slot that could not be cleared.
export async function clearKeypads(
  entityId: string,
  keypads: UsercodePassthrough[],
) {
  for (const keypad of keypads) {
    try {
      await keypad.program(
        buildUsercodeClearAction(keypad.service, keypad.slot),
      );
    } catch (error) {
      logger.warn(
        `Clearing the PIN on ${entityId} through ${keypad.service} slot ${keypad.slot} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw error;
    }
  }
}

// Undefined once every keypad has the PIN, else how many had taken it before
// one failed. Those hold neither the new code nor the old one.
export async function programKeypads(
  entityId: string,
  keypads: UsercodePassthrough[],
  pin: string,
): Promise<number | undefined> {
  const programmed: UsercodePassthrough[] = [];
  for (const keypad of keypads) {
    try {
      await keypad.program(
        buildUsercodeSetAction(keypad.service, keypad.slot, pin),
      );
      programmed.push(keypad);
    } catch {
      // Home Assistant's error text may echo the service data, the PIN.
      logger.warn(
        `Programming the PIN on ${entityId} through ${keypad.service} slot ${keypad.slot} failed, credential not stored`,
      );
      // Take back only the new codes, the failed slot may hold the old one.
      for (const done of programmed) {
        await clearKeypads(entityId, [done]).catch(() => {});
      }
      if (programmed.length > 0) {
        logger.warn(
          `The keypads of ${entityId} programmed before it no longer hold a PIN, save the PIN again`,
        );
      }
      return programmed.length;
    }
  }
}

// min/maxPinCodeLength are uint8, Matter spec keeps them 1..20.
const DEFAULT_MIN_PIN_LENGTH = 4;
const DEFAULT_MAX_PIN_LENGTH = 8;
const PIN_LENGTH_SPEC_MIN = 1;
const PIN_LENGTH_SPEC_MAX = 20;

function clampPinLength(value: number | undefined): number | undefined {
  if (
    value === undefined ||
    !Number.isInteger(value) ||
    value < PIN_LENGTH_SPEC_MIN ||
    value > PIN_LENGTH_SPEC_MAX
  ) {
    return undefined;
  }
  return value;
}

// Per-entity PIN length override (#418). A lock that wants an exact length sets
// min == max so controllers advertise the right bounds. Falls back to 4/8 when
// unset or inconsistent (min > max). The web API checks its PINs with it too.
export function effectivePinCodeLengths(
  mapping: { lockPinMinLength?: number; lockPinMaxLength?: number } | undefined,
): {
  min: number;
  max: number;
} {
  const min =
    clampPinLength(mapping?.lockPinMinLength) ?? DEFAULT_MIN_PIN_LENGTH;
  const max =
    clampPinLength(mapping?.lockPinMaxLength) ?? DEFAULT_MAX_PIN_LENGTH;
  if (min > max) {
    return { min: DEFAULT_MIN_PIN_LENGTH, max: DEFAULT_MAX_PIN_LENGTH };
  }
  return { min, max };
}

type EnvLike = {
  get: (type: typeof LockCredentialStorage) => LockCredentialStorage;
  maybeGet?: (type: typeof FabricManager) => FabricManager | undefined;
};

function storageOf(env: EnvLike): LockCredentialStorage | undefined {
  try {
    return env.get(LockCredentialStorage);
  } catch {
    return undefined;
  }
}

function indices(capacity: number): number[] {
  return Array.from({ length: capacity }, (_, index) => index + 1);
}

// The user slot, within capacity, whose PIN has this credential index.
function slotOfCredential(
  storage: LockCredentialStorage,
  entityId: string,
  credentialIndex: number,
  capacity: number,
): number | undefined {
  return storage.getSlots(entityId).find((slot) => {
    const credential = storage.getCredential(entityId, slot);
    return (
      slot <= capacity &&
      !!credential?.pinCodeHash &&
      (credential.credentialIndex ?? slot) === credentialIndex
    );
  });
}

// Test stubs provide a bare storage object, so both the lookup and the signal
// are optional here.
function credentialChangesOf(env: EnvLike) {
  return storageOf(env)?.changed;
}

function asFabricIndex(value: number | undefined): FabricIndex | null {
  return value === undefined || value === 0 ? null : FabricIndex(value);
}

// A stored index belongs to the bridge that wrote it, the fabric id does not.
function creatorFabricIndexOf(
  env: EnvLike,
  credential: LockCredential,
): FabricIndex | null {
  if (credential.creatorFabricId === undefined) {
    return asFabricIndex(credential.creatorFabricIndex);
  }
  return (
    env
      .maybeGet?.(FabricManager)
      ?.fabrics.find(
        (fabric) => fabric.globalId.toString() === credential.creatorFabricId,
      )?.fabricIndex ?? null
  );
}

function pinSlotCapacity(homeAssistant: HomeAssistantEntityBehavior): number {
  return homeAssistant.state.mapping?.lockUsercodeService?.trim()
    ? SUPPORTED_SLOT
    : MAX_PIN_SLOTS;
}

/**
 * Whether a remote unlock has to carry a PIN. Read live from storage, not from
 * requirePinForRemoteOperation: that attribute is written by update(), which
 * only runs on a Home Assistant state change, so a PIN added or cleared through
 * a controller or the web API would not have been enforced until the entity
 * happened to change. Every enabled PIN counts, also one of a user beyond the
 * single one a keypad passthrough advertises.
 */
function pinIsRequired(
  env: EnvLike,
  homeAssistant: HomeAssistantEntityBehavior,
): boolean {
  if (homeAssistant.state.mapping?.disableLockPin === true) {
    return false;
  }
  return storageOf(env)?.hasCredential(homeAssistant.entityId) ?? false;
}

async function verifyStoredPinHelper(
  env: EnvLike,
  entityId: string,
  pin: string,
): Promise<number | undefined> {
  try {
    return await storageOf(env)?.verifyPin(entityId, pin);
  } catch {
    return undefined;
  }
}

/** Fabric indices are local to each bridge, whereas the fabric identity is stable. */
function callerFabricId(server: PinLockServer): string | undefined {
  const index = server.context.fabric;
  if (index === undefined) return undefined;
  return server.env
    .maybeGet(FabricManager)
    ?.maybeFor(index)
    ?.globalId.toString();
}

function canManageCredential(
  credential: LockCredential | undefined,
  fabricIndex: number | undefined,
  fabricId: string | undefined,
): boolean {
  if (credential?.creatorFabricId !== undefined) {
    return credential.creatorFabricId === fabricId;
  }
  return (
    credential?.creatorFabricIndex === undefined ||
    credential.creatorFabricIndex === fabricIndex
  );
}

export function buildGetUserResponse(
  env: EnvLike,
  entityId: string,
  userIndex: number,
  capacity = SUPPORTED_SLOT,
): DoorLock.GetUserResponse {
  const slot = normalizeSupportedIndex(userIndex, capacity);
  if (slot === null) {
    throw new StatusResponseError(
      "Invalid user index",
      StatusCode.InvalidCommand,
    );
  }
  const storage = storageOf(env);
  const credential = storage?.getCredential(entityId, slot);
  const nextUserIndex =
    storage
      ?.getSlots(entityId)
      .find((index) => index > slot && index <= capacity) ?? null;
  if (!credential) {
    return {
      userIndex: userIndex,
      userName: null,
      userUniqueId: null,
      userStatus: DoorLock.UserStatus.Available,
      userType: null,
      credentialRule: null,
      credentials: null,
      creatorFabricIndex: null,
      lastModifiedFabricIndex: null,
      nextUserIndex,
    };
  }
  const hasPin = !!credential.pinCodeHash;
  return {
    userIndex: slot,
    // Matter caps userName at 10 bytes, the local name can be longer
    userName:
      credential.userName ??
      trimToLength(credential.name, 10, "") ??
      "PIN User",
    userUniqueId: credential.userUniqueId ?? slot,
    userStatus:
      credential.disabled || (hasPin && !credential.enabled)
        ? DoorLock.UserStatus.OccupiedDisabled
        : DoorLock.UserStatus.OccupiedEnabled,
    userType: DoorLock.UserType.UnrestrictedUser,
    credentialRule: DoorLock.CredentialRule.Single,
    credentials: hasPin
      ? [
          {
            credentialType: DoorLock.CredentialType.Pin,
            credentialIndex: credential.credentialIndex ?? slot,
          },
        ]
      : [],
    creatorFabricIndex: creatorFabricIndexOf(env, credential),
    lastModifiedFabricIndex: asFabricIndex(credential.lastModifiedFabricIndex),
    nextUserIndex,
  };
}

export function buildGetCredentialStatusResponse(
  env: EnvLike,
  entityId: string,
  request: DoorLock.GetCredentialStatusRequest,
  capacity = SUPPORTED_SLOT,
): DoorLock.GetCredentialStatusResponse {
  const { credentialType, credentialIndex } = request.credential;
  const storage = storageOf(env);
  if (credentialType !== DoorLock.CredentialType.Pin || !storage) {
    return {
      credentialExists: false,
      userIndex: null,
      creatorFabricIndex: null,
      lastModifiedFabricIndex: null,
      nextCredentialIndex: null,
    };
  }
  const slot = slotOfCredential(storage, entityId, credentialIndex, capacity);
  const credential =
    slot === undefined ? undefined : storage.getCredential(entityId, slot);
  return {
    credentialExists: !!credential,
    userIndex: slot ?? null,
    creatorFabricIndex: credential
      ? creatorFabricIndexOf(env, credential)
      : null,
    lastModifiedFabricIndex: asFabricIndex(credential?.lastModifiedFabricIndex),
    nextCredentialIndex:
      indices(capacity).find(
        (index) =>
          index > credentialIndex &&
          slotOfCredential(storage, entityId, index, capacity) !== undefined,
      ) ?? null,
  };
}

// Called once the change is stored.
type UserChangeReport = (
  lockDataType: DoorLock.LockDataType,
  dataOperationType: DoorLock.DataOperationType,
  userIndex: number,
  dataIndex?: number,
) => void;

/**
 * Apply Matter SetCredential to storage. The PIN credential index is its own
 * number, independent of the user slot it belongs to, and credentialIndex 0
 * lets the lock pick one (Apple Home). Returns the response payload to forward
 * to the controller.
 */
export async function applySetCredential(
  env: EnvLike,
  entityId: string,
  request: DoorLock.SetCredentialRequest,
  fabricIndex: number | undefined,
  pinLengths: { min: number; max: number },
  passthroughs: UsercodePassthrough[] = [],
  capacity = SUPPORTED_SLOT,
  fabricId?: string,
  report?: UserChangeReport,
): Promise<DoorLock.SetCredentialResponse> {
  const storage = env.get(LockCredentialStorage);
  return storage.exclusive(entityId, async () => {
    const slotOf = (index: number) =>
      slotOfCredential(storage, entityId, index, capacity);
    let index = request.credential.credentialIndex;
    const reply = (
      status: DoorLock.SetCredentialResponse["status"],
      userIndex: number | null = null,
    ): DoorLock.SetCredentialResponse => ({
      status,
      userIndex,
      nextCredentialIndex:
        indices(capacity).find((i) => i > index && slotOf(i) === undefined) ??
        null,
    });
    if (request.credential.credentialType !== DoorLock.CredentialType.Pin) {
      return reply(Status.Failure);
    }
    if (
      index === 0 &&
      request.userIndex === null &&
      request.operationType === DoorLock.DataOperationType.Modify
    ) {
      // Without a user index only a lock with a single PIN says whose PIN to change.
      const pins = storage
        .getSlots(entityId)
        .filter(
          (slot) =>
            slot <= capacity &&
            !!storage.getCredential(entityId, slot)?.pinCodeHash,
        );
      if (pins.length !== 1) {
        return reply(Status.InvalidCommand);
      }
      index =
        storage.getCredential(entityId, pins[0])?.credentialIndex ?? pins[0];
    }
    if (index === 0) {
      // An Add for a user with a PIN must reach ResourceExhausted, not Occupied.
      const own =
        request.userIndex === null ||
        request.operationType !== DoorLock.DataOperationType.Modify
          ? undefined
          : storage.getCredential(entityId, request.userIndex);
      const picked = own?.pinCodeHash
        ? (own.credentialIndex ?? request.userIndex)
        : indices(capacity).find((i) => slotOf(i) === undefined);
      if (picked == null) {
        return reply(DoorLock.StatusCode.Occupied);
      }
      index = picked;
    }
    if (normalizeSupportedIndex(index, capacity) === null) {
      return reply(Status.InvalidCommand);
    }
    // An empty Uint8Array is truthy, so without this a controller could store a
    // zero length PIN. That PIN makes hasCredential true, which turns
    // requirePinForRemoteOperation on, and the empty PIN then satisfies it.
    // Check the octet count against the lengths this lock advertises.
    const length = request.credentialData?.byteLength ?? 0;
    if (length < pinLengths.min || length > pinLengths.max) {
      return reply(Status.InvalidCommand);
    }
    const pinCode = new TextDecoder().decode(request.credentialData);
    if (!/^\d+$/.test(pinCode)) {
      return reply(Status.InvalidCommand);
    }
    const matchingSlots = await storage.matchingSlots(entityId, pinCode);
    // Existing legacy duplicates must not make an unchanged Modify fail.
    // Ownership and user-index checks below still apply; changing a PIN to
    // another user's code remains forbidden.
    const unchanged =
      request.operationType === DoorLock.DataOperationType.Modify &&
      matchingSlots.some(
        (slot) =>
          (storage.getCredential(entityId, slot)?.credentialIndex ?? slot) ===
          index,
      );
    const duplicate = matchingSlots.some(
      (slot) =>
        (storage.getCredential(entityId, slot)?.credentialIndex ?? slot) !==
        index,
    );
    if (duplicate && !unchanged) {
      return reply(DoorLock.StatusCode.Duplicate);
    }
    // Add and Modify were treated the same, so Add silently overwrote an occupied
    // slot and any fabric could replace a PIN another fabric had created while
    // creatorFabricIndex kept naming the original one. Same statuses matter.js
    // uses in its own DoorLockServer.
    const add = request.operationType === DoorLock.DataOperationType.Add;
    let slot: number;
    if (add) {
      if (slotOf(index) !== undefined) {
        return reply(DoorLock.StatusCode.Occupied);
      }
      if (request.userIndex === null) {
        // A full table still takes a PIN on a user SetUser created without one.
        const free =
          indices(capacity).find((i) => !storage.getCredential(entityId, i)) ??
          indices(capacity).find((i) => {
            const user = storage.getCredential(entityId, i);
            return (
              !user?.pinCodeHash &&
              canManageCredential(user, fabricIndex, fabricId)
            );
          });
        if (free === undefined) {
          return reply(DoorLock.StatusCode.Occupied);
        }
        slot = free;
      } else {
        slot = request.userIndex;
        if (normalizeSupportedIndex(slot, capacity) === null) {
          return reply(Status.InvalidCommand);
        }
        const user = storage.getCredential(entityId, slot);
        if (user && !canManageCredential(user, fabricIndex, fabricId)) {
          return reply(Status.InvalidCommand);
        }
        if (user?.pinCodeHash) {
          return reply(Status.ResourceExhausted);
        }
      }
    } else if (request.operationType === DoorLock.DataOperationType.Modify) {
      const owner = slotOf(index);
      if (
        owner === undefined ||
        !canManageCredential(
          storage.getCredential(entityId, owner),
          fabricIndex,
          fabricId,
        ) ||
        (request.userIndex !== null && request.userIndex !== owner)
      ) {
        return reply(Status.InvalidCommand);
      }
      slot = owner;
    } else {
      return reply(Status.InvalidCommand);
    }
    const user = storage.getCredential(entityId, slot);
    // A SetCredential that creates the user carries the user's status.
    const createDisabled =
      !user && request.userStatus === DoorLock.UserStatus.OccupiedDisabled;
    const keypads = slot <= SUPPORTED_SLOT ? passthroughs : [];
    // Only the hash is kept, so a disabled keypad code could not come back.
    if (keypads.length > 0 && (createDisabled || !pinStartsEnabled(user))) {
      return reply(Status.InvalidCommand);
    }
    // Program the physical lock before storing, so a lock that rejects the code
    // fails the command instead of leaving a PIN the keypad does not know.
    if ((await programKeypads(entityId, keypads, pinCode)) !== undefined) {
      return reply(Status.Failure);
    }
    await storage.setCredential(
      {
        entityId,
        pinCode,
        enabled: createDisabled ? false : undefined,
        lastModifiedFabricIndex: fabricIndex,
        creatorFabricIndex: fabricIndex,
        creatorFabricId: fabricId,
        credentialIndex: index,
      },
      slot,
    );
    if (!user) {
      report?.(DoorLock.LockDataType.UserIndex, request.operationType, slot);
    }
    report?.(DoorLock.LockDataType.Pin, request.operationType, slot, index);
    return reply(Status.Success, slot);
  });
}

/**
 * Apply Matter SetUser to storage. Apple Home calls this before SetCredential
 * during access-code setup, so we have to make the slot occupied even before
 * any PIN exists.
 */
export async function applySetUser(
  env: EnvLike,
  entityId: string,
  request: DoorLock.SetUserRequest,
  fabricIndex: number | undefined,
  capacity = SUPPORTED_SLOT,
  fabricId?: string,
  passthroughs: UsercodePassthrough[] = [],
  report?: UserChangeReport,
): Promise<void> {
  const slot = normalizeSupportedIndex(request.userIndex, capacity);
  if (slot === null) {
    throw new StatusResponseError(
      "Invalid user index",
      StatusCode.InvalidCommand,
    );
  }
  const storage = env.get(LockCredentialStorage);
  await storage.exclusive(entityId, async () => {
    const existing = storage.getCredential(entityId, slot);
    if (request.operationType === DoorLock.DataOperationType.Add && existing) {
      throw new DoorLock.OccupiedError("User slot is occupied");
    }
    if (request.operationType === DoorLock.DataOperationType.Modify) {
      if (!existing) {
        throw new StatusResponseError(
          "User slot is available",
          StatusCode.InvalidCommand,
        );
      }
      // Only the fabric that created the slot may rename it, the same rule
      // matter.js applies.
      const renaming =
        (request.userName !== null && request.userName !== undefined) ||
        (request.userUniqueId !== null && request.userUniqueId !== undefined);
      if (renaming && !canManageCredential(existing, fabricIndex, fabricId)) {
        throw new StatusResponseError(
          "Cannot modify a user of a different fabric",
          StatusCode.InvalidCommand,
        );
      }
    }
    // Any fabric may change the status, matter.js limits only name and unique id.
    let enabled: boolean | undefined;
    if (request.userStatus === DoorLock.UserStatus.OccupiedDisabled) {
      enabled = false;
    } else if (request.userStatus === DoorLock.UserStatus.OccupiedEnabled) {
      enabled = true;
    }
    if (
      passthroughs.length > 0 &&
      slot <= SUPPORTED_SLOT &&
      existing?.pinCodeHash &&
      enabled === false
    ) {
      throw new StatusResponseError(
        "A PIN programmed on the keypad cannot be disabled",
        StatusCode.InvalidCommand,
      );
    }
    await storage.setUser(
      {
        entityId,
        userName: request.userName ?? undefined,
        userUniqueId: request.userUniqueId ?? undefined,
        fabricIndex,
        fabricId,
        enabled,
      },
      slot,
    );
    report?.(DoorLock.LockDataType.UserIndex, request.operationType, slot);
  });
}

// Not limited to the creating fabric, as in matter.js, so PINs of a removed fabric stay revocable.
export async function applyClearCredential(
  env: EnvLike,
  entityId: string,
  request: DoorLock.ClearCredentialRequest,
  passthroughs: UsercodePassthrough[] = [],
  capacity = SUPPORTED_SLOT,
  report?: UserChangeReport,
): Promise<void> {
  if (
    request.credential !== null &&
    request.credential.credentialType !== DoorLock.CredentialType.Pin
  )
    return;
  const index = request.credential?.credentialIndex ?? 0xfffe;
  if (index !== 0xfffe && normalizeSupportedIndex(index, capacity) === null) {
    throw new StatusResponseError(
      "Invalid credential index",
      StatusCode.InvalidCommand,
    );
  }
  const storage = env.get(LockCredentialStorage);
  await storage.exclusive(entityId, async () => {
    // A user left without a credential goes back to Available, so the record
    // goes with its PIN.
    const slots = storage
      .getSlots(entityId)
      .filter((slot) =>
        index === 0xfffe
          ? !!storage.getCredential(entityId, slot)?.pinCodeHash
          : slot === slotOfCredential(storage, entityId, index, capacity),
      );
    await clearStoredAndPhysical(env, entityId, passthroughs, slots);
    if (slots.length === 0) return;
    const { Pin, UserIndex } = DoorLock.LockDataType;
    const { Clear } = DoorLock.DataOperationType;
    report?.(Pin, Clear, index === 0xfffe ? index : slots[0], index);
    for (const slot of slots) report?.(UserIndex, Clear, slot);
  });
}

/**
 * Clear the keypad code first and only forget the stored one once that worked.
 * Reporting success on a failed clear leaves a code that still opens the door.
 */
async function clearStoredAndPhysical(
  env: EnvLike,
  entityId: string,
  passthroughs: UsercodePassthrough[],
  slots: number[],
): Promise<void> {
  const storage = env.get(LockCredentialStorage);
  // Only the stored PIN of user 1 is on the keypad, leave other codes.
  const onKeypad = slots.some(
    (slot) =>
      slot <= SUPPORTED_SLOT &&
      !!storage.getCredential(entityId, slot)?.pinCodeHash,
  );
  if (onKeypad) {
    try {
      await clearKeypads(entityId, passthroughs);
    } catch {
      throw new StatusResponseError(
        "Could not clear the PIN on the lock",
        StatusCode.Failure,
      );
    }
  }
  for (const slot of slots) {
    await storage.deleteCredential(entityId, slot);
  }
}

/**
 * Apply Matter ClearUser to one slot or, for 0xfffe, to all of them. When a PIN
 * credential was actually stored we also clear the physical slot, so ClearUser
 * can't leave a working code on the lock.
 */
export async function applyClearUser(
  env: EnvLike,
  entityId: string,
  request: DoorLock.ClearUserRequest,
  passthroughs: UsercodePassthrough[] = [],
  capacity = SUPPORTED_SLOT,
  report?: UserChangeReport,
): Promise<void> {
  const { userIndex } = request;
  if (
    userIndex !== 0xfffe &&
    normalizeSupportedIndex(userIndex, capacity) === null
  ) {
    throw new StatusResponseError(
      "Invalid user index",
      StatusCode.InvalidCommand,
    );
  }
  const storage = env.get(LockCredentialStorage);
  await storage.exclusive(entityId, async () => {
    const slots = storage
      .getSlots(entityId)
      .filter((slot) => userIndex === 0xfffe || slot === userIndex);
    await clearStoredAndPhysical(env, entityId, passthroughs, slots);
    if (slots.length > 0) {
      report?.(
        DoorLock.LockDataType.UserIndex,
        DoorLock.DataOperationType.Clear,
        userIndex,
      );
    }
  });
}

// Who ran a lock operation, under the names the events use.
interface LockOrigin {
  operationSource: DoorLock.OperationSource;
  fabricIndex: FabricIndex | null;
  sourceNode: NodeId | null;
  userIndex: number | null;
  credentials: DoorLock.Credential[] | null;
}

type PinUser = Pick<LockOrigin, "userIndex" | "credentials">;

// A lock call made by HAMH, waiting for the HA state change it causes.
interface PendingLockOperation {
  type: DoorLock.LockOperationType;
  origin: LockOrigin;
  at: number;
  // HA reports locking for this lock call, a slow bolt may take its time
  running?: boolean;
  // lock.open, HA may report the unlock before the latch
  opens?: boolean;
  // its event went out, what is left is the latch
  reported?: boolean;
}

// Kept in matter.js' internal state, the behavior instance is new per interaction.
type LockInternal = {
  autoRelockTimer?: Timer;
  // oldest first
  pendingOperations?: PendingLockOperation[];
  // the state an unavailable, jammed or still moving bolt came from
  lockStateBefore?: LockState | null;
  // undefined until HA reported a known state
  jammed?: boolean;
  // last door opening, cleared once the lock reports Locked
  doorOpenedAt?: number;
  doorRelockTimer?: Timer;
  relockScheduledAt?: number;
};

const PENDING_OPERATION_MS = 30_000;

export const lockOperationTypes: Partial<
  Record<LockState, DoorLock.LockOperationType>
> = {
  [LockState.Locked]: DoorLock.LockOperationType.Lock,
  [LockState.Unlocked]: DoorLock.LockOperationType.Unlock,
  [LockState.Unlatched]: DoorLock.LockOperationType.Unlatch,
};

type LockOperationServer = {
  readonly internal: LockInternal;
  readonly context: Base["context"];
  readonly env: Base["env"];
  readonly agent: Base["agent"];
  readonly events: Pick<
    Base["events"],
    "lockOperation" | "lockOperationError" | "doorLockAlarm"
  >;
  readonly features: { user?: boolean };
  readonly state: { lockState: LockState | null };
};

const nobody = {
  fabricIndex: null,
  sourceNode: null,
  userIndex: null,
  credentials: null,
};

function remoteOrigin({ context }: Pick<LockOperationServer, "context">) {
  return {
    operationSource: DoorLock.OperationSource.Remote,
    fabricIndex: asFabricIndex(context.fabric),
    sourceNode: context.subject?.kind === "node" ? context.subject.id : null,
  };
}

// The credentials field needs the User feature.
function originFields(
  { features }: LockOperationServer,
  { credentials, ...origin }: LockOrigin,
) {
  return { ...origin, ...(features.user ? { credentials } : {}) };
}

function reportLockError(
  server: LockOperationServer,
  type: DoorLock.LockOperationType,
  operationError: DoorLock.OperationError,
  origin: LockOrigin,
) {
  server.events.lockOperationError.emit(
    {
      lockOperationType: type,
      operationError,
      ...originFields(server, origin),
    },
    server.context,
  );
}

function livePendingOperations({ pendingOperations = [] }: LockInternal) {
  return pendingOperations.filter(
    ({ running, at }) => running || Time.nowMs - at <= PENDING_OPERATION_MS,
  );
}

function expectLockOperation(
  internal: LockInternal,
  type: DoorLock.LockOperationType,
  origin: LockOrigin,
  opens = false,
) {
  internal.pendingOperations = [
    ...livePendingOperations(internal),
    { type, origin, opens, at: Time.nowMs },
  ];
}

// Hands a command to HA. The event of the resulting transition then names the
// controller like matter.js does.
function sourcedLockAction(
  server: { context: Base["context"]; env: Base["env"] },
  action: HomeAssistantAction,
): HomeAssistantAction {
  const context = server.context;
  if (
    context.fabric === undefined ||
    !("subject" in context) ||
    context.subject?.kind !== "node"
  ) {
    return action;
  }
  const fabric = server.env.maybeGet(FabricManager)?.maybeFor(context.fabric);
  const vendor = fabric?.rootVendorId;
  const controller =
    vendor === undefined ? undefined : classifyController(vendor);
  const labels = {
    google: "Google",
    alexa: "Alexa",
    apple: "Apple Home",
    aqara: "Aqara Home",
    smartthings: "SmartThings",
  } as const;
  const source = controller
    ? labels[controller]
    : vendor === undefined
      ? "Matter controller"
      : `Matter controller (vendor ${vendor})`;
  return { ...action, source };
}

function callLock(
  server: LockOperationServer,
  action: HomeAssistantAction,
  type: DoorLock.LockOperationType,
  user?: PinUser,
) {
  const origin = { ...nobody, ...remoteOrigin(server), ...user };
  try {
    server.agent
      .get(HomeAssistantEntityBehavior)
      .callAction(sourcedLockAction(server, action));
  } catch (error) {
    reportLockError(server, type, DoorLock.OperationError.Unspecified, origin);
    throw error;
  }
  expectLockOperation(
    server.internal,
    type,
    origin,
    action.action === "lock.open",
  );
}

// #446: a call that failed never gets its HA echo.
function dropPendingOperation(this: LockOperationServer, action: string) {
  if (!action.startsWith("lock.")) {
    return;
  }
  const { internal } = this;
  const { Lock } = DoorLock.LockOperationType;
  const { pendingOperations = [] } = internal;
  const isFailed = ({ type }: PendingLockOperation) =>
    (type === Lock) === (action === "lock.lock");
  const failed = pendingOperations.filter(isFailed).at(-1);
  internal.pendingOperations = pendingOperations.filter((p) => !isFailed(p));
  if (failed && !failed.reported) {
    const { Unspecified } = DoorLock.OperationError;
    reportLockError(this, failed.type, Unspecified, failed.origin);
  }
}

// Not at startup, and a lock that is unavailable in between is still jammed.
function reportJam({ internal, events, context }: LockOperationServer) {
  if (internal.jammed === false) {
    events.doorLockAlarm.emit(
      { alarmCode: DoorLock.AlarmCode.LockJammed },
      context,
    );
  }
  internal.jammed = true;
}

// HA is the only source of lockState, so LockOperation is emitted here on a
// real transition. NotFullyLocked (unavailable, jammed) and the first state
// after startup (null) emit nothing. What follows a jam or an unavailable lock
// counts from the state before it.
function reportLockOperation(
  server: LockOperationServer,
  lastState: LockState | null,
  {
    entity_id: entityId,
    state: { state: haState },
  }: HomeAssistantEntityInformation,
) {
  const { internal } = server;
  const { Lock } = DoorLock.LockOperationType;
  const next = server.state.lockState;
  const previous = internal.lockStateBefore ?? lastState;
  const locking = haState === "locking";
  internal.lockStateBefore =
    locking || next === LockState.NotFullyLocked ? previous : undefined;

  if (haState === "jammed") {
    reportJam(server);
  } else if (haState !== "unavailable" && haState !== "unknown") {
    internal.jammed = false;
  }

  const pending = livePendingOperations(internal);
  for (const operation of pending) {
    // the retry after a jam gets its own 30 s
    if (operation.running && haState === "jammed") operation.at = Time.nowMs;
    operation.running = locking && operation.type === Lock;
  }
  internal.pendingOperations = pending;

  const type = next === null ? undefined : lockOperationTypes[next];
  if (
    type === undefined ||
    previous === null ||
    previous === next ||
    lockOperationTypes[previous] === undefined ||
    // the latch falling back after lock.open, nobody unlocked anything
    (previous === LockState.Unlatched && next === LockState.Unlocked)
  ) {
    return;
  }
  // Unlock and Unlatch match each other, integrations answer lock.open with
  // either state. A newer command still waits for its own transition.
  const index = pending.findIndex((p) => (p.type === Lock) === (type === Lock));
  const operation = pending[index];
  const latchFollows =
    operation?.opens && type === DoorLock.LockOperationType.Unlock;
  internal.pendingOperations = operation
    ? pending.slice(latchFollows ? index : index + 1)
    : [];
  if (operation) operation.reported = true;
  const origin = operation?.origin ?? {
    ...nobody,
    operationSource: DoorLock.OperationSource.Unspecified,
  };
  server.events.lockOperation.emit(
    { lockOperationType: type, ...originFields(server, origin) },
    server.context,
  );
  logger.info(
    `LockOperation event for ${entityId}: ${DoorLock.LockOperationType[type]}, source ${DoorLock.OperationSource[origin.operationSource]}`,
  );
}

type RelockServer = {
  readonly internal: LockInternal;
  readonly env: Base["env"];
  readonly agent: Base["agent"];
  readonly state: {
    config: LockServerConfig;
    lockState: LockState | null;
    doorState?: DoorLock.DoorState | null;
    autoRelockTime?: number;
  };
};

// UnlockWithTimeout relocks through HA once the timeout is up. The timer lives
// in matter.js' autoRelockTimer, which its DoorLockServer stops on close, and
// every later lock command clears or replaces it.
function scheduleRelock(
  server: RelockServer,
  seconds = 0,
  stillWanted: () => boolean = () => true,
) {
  const { internal } = server;
  internal.autoRelockTimer?.stop();
  internal.autoRelockTimer = undefined;
  if (seconds === 0) {
    return;
  }
  const actions = server.env.get(HomeAssistantActions);
  const { entityId } = server.agent.get(HomeAssistantEntityBehavior);
  const lock = server.state.config.lock(void 0, server.agent);
  const relock = () => {
    if (!stillWanted()) {
      return;
    }
    expectLockOperation(internal, DoorLock.LockOperationType.Lock, {
      ...nobody,
      operationSource: DoorLock.OperationSource.Auto,
    });
    actions.call(lock, entityId);
  };
  internal.autoRelockTimer = Time.getTimer(
    `relock of ${entityId}`,
    Seconds(seconds),
    relock,
  ).start();
  internal.relockScheduledAt = Time.nowMs;
  return internal.autoRelockTimer;
}

// With a door contact AutoRelockTime counts from the door closing, and only if
// the door was open since the last lock. Apple writes 1 s, counted from the
// unlock that would relock before anyone gets to open the door.
function relockAfterClosing(server: RelockServer) {
  const { internal, state } = server;
  if (
    !state.autoRelockTime ||
    internal.doorOpenedAt === undefined ||
    state.doorState !== DoorLock.DoorState.DoorClosed ||
    state.lockState !== LockState.Unlocked
  ) {
    internal.doorRelockTimer?.stop();
  } else if (!internal.autoRelockTimer?.isRunning) {
    internal.doorRelockTimer = scheduleRelock(
      server,
      state.autoRelockTime,
      doorRelockCheck(server),
    );
  }
}

// The HA registry sees changes before the Matter endpoint's debounced report,
// so it is asked again right before the lock call.
function doorRelockCheck({ agent, env }: RelockServer) {
  const homeAssistant = agent.get(HomeAssistantEntityBehavior);
  const { entityId } = homeAssistant;
  const contactId = homeAssistant.state.mapping?.doorPositionEntity;
  const states = env.get(EntityStateProvider);
  const actions = env.get(HomeAssistantActions);
  return () => {
    const contact = contactId && states.getState(contactId)?.state;
    const lock = states.getState(entityId)?.state;
    if (contact !== "off" || (lock !== "unlocked" && lock !== "unlocking")) {
      logger.debug(
        `Relock of ${entityId} not needed, contact ${contact}, lock ${lock}`,
      );
      return false;
    }
    const unreachable = actions.available === false;
    if (unreachable || actions.isTargetBlocked?.(entityId)) {
      logger.warn(
        `Could not relock ${entityId} after the door closed, ${unreachable ? "Home Assistant is not reachable" : "its last calls failed"}`,
      );
      return false;
    }
    return true;
  };
}

function doorStateChanged(this: RelockServer, door: DoorLock.DoorState | null) {
  if (door === DoorLock.DoorState.DoorOpen) {
    this.internal.doorOpenedAt = Time.nowMs;
  }
  relockAfterClosing(this);
}

function lockStateChanged(
  this: RelockServer,
  next: LockState | null,
  previous: LockState | null,
) {
  const { internal, state } = this;
  if (next === LockState.Locked) {
    internal.doorOpenedAt = undefined;
  } else if (previous === LockState.Locked) {
    // HA may report the unlock after the door already opened and closed. An
    // older opening went past a locked bolt, like the inside handle of a latch,
    // and must not relock this unlock.
    if (state.doorState === DoorLock.DoorState.DoorOpen) {
      internal.doorOpenedAt = Time.nowMs;
    } else if (
      Time.nowMs - (internal.doorOpenedAt ?? 0) >
      PENDING_OPERATION_MS
    ) {
      internal.doorOpenedAt = undefined;
    }
  }
  relockAfterClosing(this);
}

// Someone locked again, so the timed unlock is over.
function stopRelockOnceLocked(this: RelockServer, next: LockState | null) {
  const { autoRelockTimer, relockScheduledAt = 0 } = this.internal;
  if (
    next === LockState.Locked &&
    // sooner it can be the late echo of a lock call sent before the unlock
    Time.nowMs - relockScheduledAt > PENDING_OPERATION_MS
  ) {
    autoRelockTimer?.stop();
  }
}

function autoRelockTimeChanged(this: RelockServer) {
  this.internal.doorRelockTimer?.stop();
  relockAfterClosing(this);
}

class LockBase extends Base {
  override async initialize() {
    await super.initialize();
    const events = this.events as DoorLockBaseServer["events"];
    this.reactTo(events.lockState$Changed, stopRelockOnceLocked);
    if (!this.features.doorPositionSensor) {
      return;
    }
    this.reactTo(events.doorState$Changed, doorStateChanged);
    this.reactTo(events.lockState$Changed, lockStateChanged);
    this.maybeReactTo(events.autoRelockTime$Changed, autoRelockTimeChanged);
  }

  override async [Symbol.asyncDispose]() {
    const { autoRelockTimer } = this.internal;
    if (
      autoRelockTimer?.isRunning &&
      this.state.lockState !== LockState.Locked
    ) {
      logger.warn(
        `Endpoint closed with a pending ${autoRelockTimer.name}, it stays unlocked`,
      );
    }
    await super[Symbol.asyncDispose]();
  }
}

/** Adds the DoorPositionSensor feature and a writable AutoRelockTime. */
export function withDoorContact<T extends ClusterBehavior.Type>(server: T): T {
  // with() replaces the feature selection, so the present ones are repeated.
  const features = [
    ...server.schema.supportedFeatures,
    "DoorPositionSensor",
  ] as unknown as ["DoorPositionSensor"];
  return (server as unknown as typeof Base)
    .with(...features)
    .enable({ attributes: { autoRelockTime: true } })
    .set({ autoRelockTime: 0 }) as unknown as T;
}

/**
 * DoorLock server without PIN or User, for lockWithoutPin (#418).
 * Plain lock/unlock, no credential workflow.
 */
// The bare matter.js DoorLockServer turns every feature on, PIN and User too.
const PlainBase = LockBase.with();

// biome-ignore lint/correctness/noUnusedVariables: Biome thinks this is unused, but it's used by the function below
class LockServerBase extends PlainBase {
  declare state: LockServerBase.State;

  override async initialize() {
    await super.initialize();
    const homeAssistant = await this.agent.load(HomeAssistantEntityBehavior);
    this.update(homeAssistant.entity);
    this.reactTo(homeAssistant.onChange, this.update, { lock: true });
    this.reactTo(homeAssistant.events.actionFailed, dropPendingOperation);
  }

  private update(entity: HomeAssistantEntityInformation) {
    if (!entity.state || !entity.state.attributes) {
      return;
    }
    const previous = this.state.lockState;
    applyPatchState(this.state, plainLockState(this.state, entity, this.agent));
    reportLockOperation(this, previous, entity);
  }

  override lockDoor() {
    const action = this.state.config.lock(void 0, this.agent);
    callLock(this, action, DoorLock.LockOperationType.Lock);
    scheduleRelock(this);
  }

  override unlockDoor() {
    const action = this.state.config.unlock(void 0, this.agent);
    callLock(this, action, DoorLock.LockOperationType.Unlock);
    scheduleRelock(this);
    relockAfterClosing(this);
  }

  override unlockWithTimeout(request: DoorLock.UnlockWithTimeoutRequest) {
    this.unlockDoor();
    scheduleRelock(this, request.timeout);
    relockAfterClosing(this);
  }
}

namespace LockServerBase {
  export class State extends PlainBase.State {
    config!: LockServerConfig;
  }
}

function plainLockState(
  { config, lockState }: RelockServer["state"],
  entity: HomeAssistantEntityInformation,
  agent: Base["agent"],
) {
  const contactId = agent.get(HomeAssistantEntityBehavior).state.mapping
    ?.doorPositionEntity;
  const contactState = contactId
    ? agent.env.maybeGet(EntityStateProvider)?.getState(contactId)?.state
    : undefined;
  const doorState =
    contactState === "on"
      ? DoorLock.DoorState.DoorOpen
      : contactState === "off"
        ? DoorLock.DoorState.DoorClosed
        : null;
  // The bolt can still jam, so the last state stays until HA confirms the lock.
  const held = entity.state.state === "locking" ? lockState : null;
  return {
    lockState: held ?? config.getLockState(entity.state, agent),
    ...(contactId && { doorState }),
    lockType: DoorLock.LockType.DeadBolt,
    operatingMode: DoorLock.OperatingMode.Normal,
    actuatorEnabled: true,
    // Matter DoorLock bitmap: true = mode NOT supported (inverted semantics)
    supportedOperatingModes: {
      noRemoteLockUnlock: true,
      normal: false,
      passage: true,
      privacy: true,
      vacation: true,
      // AlwaysSet (bits 5-15) is mandatory per the Matter spec; matter.js
      // requires supportedOperatingModes.alwaysSet to be 2047.
      alwaysSet: 2047,
    },
  };
}

// Unbolting without PIN for locks with HA's OPEN feature and lockWithoutPin
// set (#418). Unlock opens the latch and unbolt only unlocks, like the PIN
// variant.
const UnboltBase = LockBase.with("Unbolting");

// biome-ignore lint/correctness/noUnusedVariables: used by the factory below
class LockServerWithUnboltBase extends UnboltBase {
  declare state: LockServerWithUnboltBase.State;

  override async initialize() {
    await super.initialize();
    const homeAssistant = await this.agent.load(HomeAssistantEntityBehavior);
    this.update(homeAssistant.entity);
    this.reactTo(homeAssistant.onChange, this.update, { lock: true });
    this.reactTo(homeAssistant.events.actionFailed, dropPendingOperation);
  }

  private update(entity: HomeAssistantEntityInformation) {
    if (!entity.state || !entity.state.attributes) {
      return;
    }
    const previous = this.state.lockState;
    applyPatchState(this.state, plainLockState(this.state, entity, this.agent));
    reportLockOperation(this, previous, entity);
  }

  override lockDoor() {
    const action = this.state.config.lock(void 0, this.agent);
    callLock(this, action, DoorLock.LockOperationType.Lock);
    scheduleRelock(this);
  }

  override unlockDoor() {
    const unlatch = this.state.config.unlatch;
    const action = unlatch
      ? unlatch(void 0, this.agent)
      : this.state.config.unlock(void 0, this.agent);
    callLock(this, action, DoorLock.LockOperationType.Unlock);
    scheduleRelock(this);
    relockAfterClosing(this);
  }

  override unlockWithTimeout(request: DoorLock.UnlockWithTimeoutRequest) {
    this.unlockDoor();
    scheduleRelock(this, request.timeout);
    relockAfterClosing(this);
  }

  override unboltDoor() {
    const action = this.state.config.unlock(void 0, this.agent);
    callLock(this, action, DoorLock.LockOperationType.Unlock);
    scheduleRelock(this);
    relockAfterClosing(this);
  }
}

namespace LockServerWithUnboltBase {
  export class State extends UnboltBase.State {
    config!: LockServerConfig;
  }
}

/**
 * Extended DoorLock server with PinCredential feature.
 * Sets requirePinForRemoteOperation so Matter controllers (Google Home
 * in particular) prompt for the PIN in-app before unlock.
 *
 * Voice unlock stays disabled by Google policy, not a Matter limitation.
 */
// v2.0.7..v2.0.16 wrote sendPinOverTheAir=true for every lock and matter.js
// persisted it. With the User feature active the attribute is illegal
// (conformance [!USR & PIN]), so the stored leftover fails doorLock init on
// every start (#433). Clearing pre-initialize also deletes the stored key.
function clearStaleSendPinOverTheAir(state: object) {
  const s = state as { sendPinOverTheAir?: boolean };
  if (s.sendPinOverTheAir !== undefined) {
    s.sendPinOverTheAir = undefined;
  }
}

type PinLockServer = LockServerWithPinBase | LockServerWithPinAndUnboltBase;

// Required PinCredential defaults have to be in place before super.initialize(),
// or matter.js fails validation with "Behaviors have errors".
function applyPinDefaults(state: PinLockServer["state"]) {
  clearStaleSendPinOverTheAir(state);
  state.numberOfPinUsersSupported ??= 1;
  state.maxPinCodeLength ??= DEFAULT_MAX_PIN_LENGTH;
  state.minPinCodeLength ??= DEFAULT_MIN_PIN_LENGTH;
  state.requirePinForRemoteOperation ??= false;
  state.numberOfTotalUsersSupported ??= 1;
  state.numberOfCredentialsSupportedPerUser ??= 1;
}

function pinLockState(
  server: PinLockServer,
  entity: HomeAssistantEntityInformation,
) {
  const homeAssistant = server.agent.get(HomeAssistantEntityBehavior);
  const pinLengths = effectivePinCodeLengths(homeAssistant.state.mapping);
  const capacity = pinSlotCapacity(homeAssistant);
  return {
    ...plainLockState(server.state, entity, server.agent),
    numberOfPinUsersSupported: capacity,
    numberOfTotalUsersSupported: capacity,
    numberOfCredentialsSupportedPerUser: 1,
    maxPinCodeLength: pinLengths.max,
    minPinCodeLength: pinLengths.min,
    requirePinForRemoteOperation: pinIsRequired(server.env, homeAssistant),
  };
}

/**
 * The remote PIN gate of unlock, unlockWithTimeout and unbolt. matter.js counts
 * wrong codes and locks out in its private #authorize, which these overrides
 * never reach, so the same internal counter is kept here. Returns the PIN to
 * pass on to Home Assistant and its user, undefined when the lock needs none.
 */
async function assertRemotePin(
  server: PinLockServer,
  pinCode: DoorLock.UnlockDoorRequest["pinCode"],
  operation: string,
): Promise<{ pin: string; user: PinUser } | undefined> {
  const homeAssistant = server.agent.get(HomeAssistantEntityBehavior);
  const { entityId } = homeAssistant;
  if (!pinIsRequired(server.env, homeAssistant)) {
    return undefined;
  }
  const storage = server.env.get(LockCredentialStorage);
  // Stays stored although the throw after it rolls the command back.
  const reportRefusal = () =>
    reportLockError(
      server,
      DoorLock.LockOperationType.Unlock,
      DoorLock.OperationError.InvalidCredential,
      { ...nobody, ...remoteOrigin(server) },
    );
  // Serialized, or parallel wrong codes all pass the lockout check before one is counted.
  return storage.exclusive(entityId, async () => {
    const { internal } = server;
    if (
      internal.lockoutEndsAt !== undefined &&
      Time.nowMs < internal.lockoutEndsAt
    ) {
      logger.info(`${operation} REJECTED for ${entityId} - wrong code lockout`);
      reportRefusal();
      throw new StatusResponseError(
        "Lock operations are ignored during the wrong code lockout",
        StatusCode.Failure,
      );
    }
    const pin = pinCode ? new TextDecoder().decode(pinCode) : undefined;
    const slot =
      pin === undefined
        ? undefined
        : await verifyStoredPinHelper(server.env, entityId, pin);
    if (pin !== undefined && slot !== undefined) {
      internal.wrongCodeCount = 0;
      logger.debug(`${operation} PIN verified for ${entityId}`);
      const credentialIndex =
        storage.getCredential(entityId, slot)?.credentialIndex ?? slot;
      const credentialType = DoorLock.CredentialType.Pin;
      return {
        pin,
        user: {
          userIndex: slot,
          credentials: [{ credentialType, credentialIndex }],
        },
      };
    }
    logger.info(
      `${operation} REJECTED for ${entityId} - ${pin === undefined ? "no PIN provided" : "invalid PIN"}`,
    );
    // A missing PIN counts as a wrong one, as in matter.js.
    const { wrongCodeEntryLimit, userCodeTemporaryDisableTime } = server.state;
    if (
      wrongCodeEntryLimit !== undefined &&
      userCodeTemporaryDisableTime !== undefined &&
      ++internal.wrongCodeCount >= wrongCodeEntryLimit
    ) {
      internal.wrongCodeCount = 0;
      internal.lockoutEndsAt = Timestamp(
        Time.nowMs + Seconds(userCodeTemporaryDisableTime),
      );
      server.events.doorLockAlarm.emit(
        { alarmCode: DoorLock.AlarmCode.WrongCodeEntryLimit },
        server.context,
      );
    }
    reportRefusal();
    throw new StatusResponseError(
      pin === undefined
        ? "PIN code required for remote operation"
        : "Invalid PIN code",
      StatusCode.Failure,
    );
  });
}

function userChangeReport(server: PinLockServer): UserChangeReport {
  return (lockDataType, dataOperationType, userIndex, dataIndex = userIndex) =>
    server.events.lockUserChange.emit(
      {
        lockDataType,
        dataOperationType,
        ...remoteOrigin(server),
        userIndex,
        dataIndex,
      },
      server.context,
    );
}

const PinCredentialBase = LockBase.with(
  "User",
  "PinCredential",
  "CredentialOverTheAirAccess",
).set({
  wrongCodeEntryLimit: 3,
  userCodeTemporaryDisableTime: 10,
  numberOfTotalUsersSupported: 1,
  numberOfCredentialsSupportedPerUser: 1,
  credentialRulesSupport: { single: true, dual: false, tri: false },
});

class LockServerWithPinBase extends PinCredentialBase {
  static override readonly schema = credentialResponseSchema(
    PinCredentialBase.schema,
  );
  declare state: LockServerWithPinBase.State;

  override async initialize() {
    applyPinDefaults(this.state);
    await super.initialize();
    const homeAssistant = await this.agent.load(HomeAssistantEntityBehavior);
    this.update(homeAssistant.entity);
    this.reactTo(homeAssistant.onChange, this.update, { lock: true });
    this.reactTo(homeAssistant.events.actionFailed, dropPendingOperation);
    this.reactToCredentialChanges();
  }

  private reactToCredentialChanges() {
    const changed = credentialChangesOf(this.env);
    if (changed) {
      this.reactTo(changed, this.credentialsChanged, {
        offline: true,
        lock: true,
      });
    }
  }

  private credentialsChanged(entityId: string) {
    const homeAssistant = this.agent.get(HomeAssistantEntityBehavior);
    if (entityId !== homeAssistant.entityId) {
      return;
    }
    applyPatchState(this.state, {
      requirePinForRemoteOperation: pinIsRequired(this.env, homeAssistant),
    });
  }

  private update(entity: HomeAssistantEntityInformation) {
    if (!entity.state || !entity.state.attributes) {
      return;
    }
    const previous = this.state.lockState;
    applyPatchState(this.state, pinLockState(this, entity));
    reportLockOperation(this, previous, entity);
  }

  override lockDoor(request: DoorLock.LockDoorRequest) {
    const homeAssistant = this.agent.get(HomeAssistantEntityBehavior);
    const action = this.state.config.lock(void 0, this.agent);

    // Log the lock request for debugging
    const hasPinProvided = !!request.pinCode;
    logger.debug(
      `lockDoor called for ${homeAssistant.entityId}, PIN provided: ${hasPinProvided}`,
    );

    // Lock does NOT require PIN validation - anyone can lock the door.
    // We accept any PIN (or no PIN) and proceed with the lock action.
    // If a PIN was provided, pass it through to Home Assistant (some locks
    // require it).
    if (request.pinCode) {
      const providedPin = new TextDecoder().decode(request.pinCode);
      action.data = { ...action.data, code: providedPin };
    }

    callLock(this, action, DoorLock.LockOperationType.Lock);
    scheduleRelock(this);
  }

  override async unlockDoor(request: DoorLock.UnlockDoorRequest) {
    const homeAssistant = this.agent.get(HomeAssistantEntityBehavior);
    const action = this.state.config.unlock(void 0, this.agent);

    const hasPinProvided = !!request.pinCode;
    logger.debug(
      `unlockDoor called for ${homeAssistant.entityId}, PIN provided: ${hasPinProvided}, requirePin: ${this.state.requirePinForRemoteOperation}`,
    );

    const verified = await assertRemotePin(this, request.pinCode, "unlockDoor");
    if (verified) {
      action.data = { ...action.data, code: verified.pin };
    }

    callLock(this, action, DoorLock.LockOperationType.Unlock, verified?.user);
    scheduleRelock(this);
    relockAfterClosing(this);
  }

  override async unlockWithTimeout(request: DoorLock.UnlockWithTimeoutRequest) {
    await this.unlockDoor(request);
    scheduleRelock(this, request.timeout);
    relockAfterClosing(this);
  }

  override getUser(request: DoorLock.GetUserRequest): DoorLock.GetUserResponse {
    const homeAssistant = this.agent.get(HomeAssistantEntityBehavior);
    return buildGetUserResponse(
      this.env,
      homeAssistant.entityId,
      request.userIndex,
      pinSlotCapacity(homeAssistant),
    );
  }

  override async setUser(request: DoorLock.SetUserRequest): Promise<void> {
    const homeAssistant = this.agent.get(HomeAssistantEntityBehavior);
    await applySetUser(
      this.env,
      homeAssistant.entityId,
      request,
      this.context.fabric,
      pinSlotCapacity(homeAssistant),
      callerFabricId(this),
      passthroughsOf(homeAssistant),
      userChangeReport(this),
    );
  }

  override async clearUser(request: DoorLock.ClearUserRequest): Promise<void> {
    const homeAssistant = this.agent.get(HomeAssistantEntityBehavior);
    await applyClearUser(
      this.env,
      homeAssistant.entityId,
      request,
      passthroughsOf(homeAssistant),
      pinSlotCapacity(homeAssistant),
      userChangeReport(this),
    );
  }

  override async setCredential(
    request: DoorLock.SetCredentialRequest,
  ): Promise<DoorLock.SetCredentialResponse> {
    const homeAssistant = this.agent.get(HomeAssistantEntityBehavior);
    return applySetCredential(
      this.env,
      homeAssistant.entityId,
      request,
      this.context.fabric,
      effectivePinCodeLengths(homeAssistant.state.mapping),
      passthroughsOf(homeAssistant),
      pinSlotCapacity(homeAssistant),
      callerFabricId(this),
      userChangeReport(this),
    );
  }

  override getCredentialStatus(
    request: DoorLock.GetCredentialStatusRequest,
  ): DoorLock.GetCredentialStatusResponse {
    const homeAssistant = this.agent.get(HomeAssistantEntityBehavior);
    return buildGetCredentialStatusResponse(
      this.env,
      homeAssistant.entityId,
      request,
      pinSlotCapacity(homeAssistant),
    );
  }

  override async clearCredential(
    request: DoorLock.ClearCredentialRequest,
  ): Promise<void> {
    const homeAssistant = this.agent.get(HomeAssistantEntityBehavior);
    await applyClearCredential(
      this.env,
      homeAssistant.entityId,
      request,
      passthroughsOf(homeAssistant),
      pinSlotCapacity(homeAssistant),
      userChangeReport(this),
    );
  }
}

namespace LockServerWithPinBase {
  export class State extends PinCredentialBase.State {
    config!: LockServerConfig;
  }
}

/** Plain lock/unlock without PIN, see LockServerBase. */
export function LockServer(config: LockServerConfig) {
  return LockServerBase.set({ config });
}

/** Unbolting without PIN, see LockServerWithUnboltBase. */
export function LockServerWithUnbolt(config: LockServerConfig) {
  return LockServerWithUnboltBase.set({ config });
}

/**
 * LockServer with PIN credential support. Sets requirePinForRemoteOperation
 * so Matter controllers prompt for the PIN before remote unlock. Voice
 * unlock stays disabled by Google policy for Matter locks.
 */
export function LockServerWithPin(config: LockServerConfig) {
  return LockServerWithPinBase.set({ config });
}

/**
 * DoorLock server with PIN + Unbolting, for HA locks with the OPEN feature.
 * Unlock pulls the latch (lock.open), unbolt just retracts the bolt
 * (lock.unlock). Apple Home only sends unlock, so it always unlatches (#514).
 */
const PinCredentialUnboltBase = LockBase.with(
  "User",
  "PinCredential",
  "CredentialOverTheAirAccess",
  "Unbolting",
).set({
  wrongCodeEntryLimit: 3,
  userCodeTemporaryDisableTime: 10,
  numberOfTotalUsersSupported: 1,
  numberOfCredentialsSupportedPerUser: 1,
  credentialRulesSupport: { single: true, dual: false, tri: false },
});

class LockServerWithPinAndUnboltBase extends PinCredentialUnboltBase {
  static override readonly schema = credentialResponseSchema(
    PinCredentialUnboltBase.schema,
  );
  declare state: LockServerWithPinAndUnboltBase.State;

  override async initialize() {
    applyPinDefaults(this.state);
    await super.initialize();
    const homeAssistant = await this.agent.load(HomeAssistantEntityBehavior);
    this.update(homeAssistant.entity);
    this.reactTo(homeAssistant.onChange, this.update, { lock: true });
    this.reactTo(homeAssistant.events.actionFailed, dropPendingOperation);
    this.reactToCredentialChanges();
  }

  private reactToCredentialChanges() {
    const changed = credentialChangesOf(this.env);
    if (changed) {
      this.reactTo(changed, this.credentialsChanged, {
        offline: true,
        lock: true,
      });
    }
  }

  private credentialsChanged(entityId: string) {
    const homeAssistant = this.agent.get(HomeAssistantEntityBehavior);
    if (entityId !== homeAssistant.entityId) {
      return;
    }
    applyPatchState(this.state, {
      requirePinForRemoteOperation: pinIsRequired(this.env, homeAssistant),
    });
  }

  private update(entity: HomeAssistantEntityInformation) {
    if (!entity.state || !entity.state.attributes) {
      return;
    }
    const previous = this.state.lockState;
    applyPatchState(this.state, pinLockState(this, entity));
    reportLockOperation(this, previous, entity);
  }

  override lockDoor(request: DoorLock.LockDoorRequest) {
    const homeAssistant = this.agent.get(HomeAssistantEntityBehavior);
    const action = this.state.config.lock(void 0, this.agent);
    const hasPinProvided = !!request.pinCode;
    logger.debug(
      `lockDoor called for ${homeAssistant.entityId}, PIN provided: ${hasPinProvided}`,
    );
    if (request.pinCode) {
      const providedPin = new TextDecoder().decode(request.pinCode);
      action.data = { ...action.data, code: providedPin };
    }
    callLock(this, action, DoorLock.LockOperationType.Lock);
    scheduleRelock(this);
  }

  override async unlockDoor(request: DoorLock.UnlockDoorRequest) {
    const homeAssistant = this.agent.get(HomeAssistantEntityBehavior);
    // Use unlatch action if available (lock.open = unlock + unlatch on most
    // locks), Apple Home's unlock then also unlatches, matching Google Home.
    const unlatchConfig = this.state.config.unlatch;
    const action = unlatchConfig
      ? unlatchConfig(void 0, this.agent)
      : this.state.config.unlock(void 0, this.agent);
    const hasPinProvided = !!request.pinCode;
    logger.debug(
      `unlockDoor called for ${homeAssistant.entityId}, PIN provided: ${hasPinProvided}, requirePin: ${this.state.requirePinForRemoteOperation}, usingUnlatch: ${!!unlatchConfig}`,
    );
    const verified = await assertRemotePin(this, request.pinCode, "unlockDoor");
    if (verified) {
      action.data = { ...action.data, code: verified.pin };
    }
    callLock(this, action, DoorLock.LockOperationType.Unlock, verified?.user);
    scheduleRelock(this);
    relockAfterClosing(this);
  }

  override async unlockWithTimeout(request: DoorLock.UnlockWithTimeoutRequest) {
    await this.unlockDoor(request);
    scheduleRelock(this, request.timeout);
    relockAfterClosing(this);
  }

  override async unboltDoor(request: DoorLock.UnboltDoorRequest) {
    const homeAssistant = this.agent.get(HomeAssistantEntityBehavior);
    // Unbolt pulls the bolt but not the latch, so unlock, not open (#397).
    const action = this.state.config.unlock(void 0, this.agent);
    const hasPinProvided = !!request.pinCode;
    logger.debug(
      `unboltDoor called for ${homeAssistant.entityId}, PIN provided: ${hasPinProvided}, requirePin: ${this.state.requirePinForRemoteOperation}`,
    );
    const verified = await assertRemotePin(this, request.pinCode, "unboltDoor");
    if (verified) {
      action.data = { ...action.data, code: verified.pin };
    }
    callLock(this, action, DoorLock.LockOperationType.Unlock, verified?.user);
    scheduleRelock(this);
    relockAfterClosing(this);
  }

  override getUser(request: DoorLock.GetUserRequest): DoorLock.GetUserResponse {
    const homeAssistant = this.agent.get(HomeAssistantEntityBehavior);
    return buildGetUserResponse(
      this.env,
      homeAssistant.entityId,
      request.userIndex,
      pinSlotCapacity(homeAssistant),
    );
  }

  override async setUser(request: DoorLock.SetUserRequest): Promise<void> {
    const homeAssistant = this.agent.get(HomeAssistantEntityBehavior);
    await applySetUser(
      this.env,
      homeAssistant.entityId,
      request,
      this.context.fabric,
      pinSlotCapacity(homeAssistant),
      callerFabricId(this),
      passthroughsOf(homeAssistant),
      userChangeReport(this),
    );
  }

  override async clearUser(request: DoorLock.ClearUserRequest): Promise<void> {
    const homeAssistant = this.agent.get(HomeAssistantEntityBehavior);
    await applyClearUser(
      this.env,
      homeAssistant.entityId,
      request,
      passthroughsOf(homeAssistant),
      pinSlotCapacity(homeAssistant),
      userChangeReport(this),
    );
  }

  override async setCredential(
    request: DoorLock.SetCredentialRequest,
  ): Promise<DoorLock.SetCredentialResponse> {
    const homeAssistant = this.agent.get(HomeAssistantEntityBehavior);
    return applySetCredential(
      this.env,
      homeAssistant.entityId,
      request,
      this.context.fabric,
      effectivePinCodeLengths(homeAssistant.state.mapping),
      passthroughsOf(homeAssistant),
      pinSlotCapacity(homeAssistant),
      callerFabricId(this),
      userChangeReport(this),
    );
  }

  override getCredentialStatus(
    request: DoorLock.GetCredentialStatusRequest,
  ): DoorLock.GetCredentialStatusResponse {
    const homeAssistant = this.agent.get(HomeAssistantEntityBehavior);
    return buildGetCredentialStatusResponse(
      this.env,
      homeAssistant.entityId,
      request,
      pinSlotCapacity(homeAssistant),
    );
  }

  override async clearCredential(
    request: DoorLock.ClearCredentialRequest,
  ): Promise<void> {
    const homeAssistant = this.agent.get(HomeAssistantEntityBehavior);
    await applyClearCredential(
      this.env,
      homeAssistant.entityId,
      request,
      passthroughsOf(homeAssistant),
      pinSlotCapacity(homeAssistant),
      userChangeReport(this),
    );
  }
}

namespace LockServerWithPinAndUnboltBase {
  export class State extends PinCredentialUnboltBase.State {
    config!: LockServerConfig;
  }
}

/**
 * Creates a LockServer with PIN credential + Unbolting support.
 * Used when the HA lock entity supports the OPEN feature (unlatch).
 */
export function LockServerWithPinAndUnbolt(config: LockServerConfig) {
  return LockServerWithPinAndUnboltBase.set({ config });
}
