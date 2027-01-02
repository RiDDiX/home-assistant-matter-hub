import type {
  BridgeData,
  BridgeFeatureFlags,
  EntityMappingConfig,
  HomeAssistantEntityRegistry,
} from "@home-assistant-matter-hub/common";
import { Logger, StorageBackendMemory, StorageContext } from "@matter/general";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IdentityResolver } from "../bridges/identity-resolver.js";
import type { HomeAssistantEntities } from "../home-assistant/home-assistant-registry.js";
import type { AppStorage } from "../storage/app-storage.js";
import {
  EntityIdentityStorage,
  type IdentityRecord,
} from "../storage/entity-identity-storage.js";
import { EntityMappingStorage } from "../storage/entity-mapping-storage.js";
import {
  buildPresentIdentityKeys,
  stampIdentityPresence,
} from "../storage/orphan-cleanup.js";
import { checkSavedDevices } from "./restore-check.js";

// identity keys of the lights with unique_id 1, 2 and 4
const KEY_1 = "hue\u0000light\u00001";
const KEY_2 = "hue\u0000light\u00002";
const KEY_4 = "hue\u0000light\u00004";

const A: IdentityRecord = {
  endpointId: "light_a",
  anchorEntityId: "light.a",
  lastEntityId: "light.a",
};
const B: IdentityRecord = {
  endpointId: "light_b",
  anchorEntityId: "light.b",
  lastEntityId: "light.b",
};
const C: IdentityRecord = {
  endpointId: "light_c",
  anchorEntityId: "light.c",
  lastEntityId: "light.c",
};
const RENAMED: IdentityRecord = { ...A, lastEntityId: "light.new" };
// the next light.a after that
const SECOND: IdentityRecord = {
  endpointId: "light_a_2",
  anchorEntityId: "light.a#2",
  lastEntityId: "light.a",
};
const GONE = { missingSince: "2026-12-01T00:00:00.000Z" };
const GONE_ON_A = { ...B, ...GONE, lastEntityId: "light.a" };
// light.a before it was replaced there
const OLD: IdentityRecord = { ...A, ...GONE, lastEntityId: "light.old" };
const LAMP = [{ entityId: "light.a", customName: "Lamp" }];

const bridge = (flags?: BridgeFeatureFlags) =>
  ({
    id: "b",
    featureFlags: { stableIdentity: true, ...flags },
  }) as BridgeData;

const light = (
  entity_id: string,
  unique_id?: string,
  off?: { disabled_by?: string; hidden_by?: string },
): HomeAssistantEntityRegistry => ({
  entity_id,
  device_id: entity_id,
  ...(unique_id && { unique_id, platform: "hue" }),
  disabled_by: null,
  hidden_by: null,
  ...off,
});

const registry = (
  ...entities: HomeAssistantEntityRegistry[]
): HomeAssistantEntities =>
  Object.fromEntries(entities.map((e) => [e.entity_id, e]));

const numberFile = (endpointId: string, parent = "aggregator.parts.") =>
  `identity/b/root.parts.${parent}${encodeURIComponent(endpointId)}.__number__`;

// What the resolver gives the same entities after a restore, so that a change
// of its rules shows up here.
async function resolvedHere(
  records: Record<string, IdentityRecord>,
  mappings: EntityMappingConfig[],
  entities: HomeAssistantEntities,
  flags: BridgeFeatureFlags,
): Promise<string[]> {
  const backend = new StorageBackendMemory();
  backend.initialize();
  const storage = {
    createContext: (name: string) => new StorageContext(backend, [name]),
  } as AppStorage;
  const identities = new EntityIdentityStorage(storage);
  const mappingStorage = new EntityMappingStorage(storage);
  await Promise.all([identities.construction, mappingStorage.construction]);
  for (const [key, r] of Object.entries(records)) {
    identities.setIdentity("b", key, { ...r });
  }
  for (const mapping of mappings) {
    await mappingStorage.setMapping({ ...mapping, bridgeId: "b" });
  }
  const returned = stampIdentityPresence(
    identities,
    "b",
    buildPresentIdentityKeys(entities),
  );
  const resolved = await new IdentityResolver(
    identities,
    mappingStorage,
  ).resolveIdentities(
    "b",
    // BridgeRegistry leaves the others out
    Object.values(entities)
      .filter(
        (e) =>
          e.disabled_by == null &&
          (e.hidden_by == null || flags.includeHiddenEntities),
      )
      .map((e) => ({ entity_id: e.entity_id, registry: e })),
    (entityId) => mappingStorage.getMapping("b", entityId),
    flags.stableIdentity === true,
    Logger.get("test"),
    undefined,
    returned,
  );
  await Promise.all([identities.dispose(), mappingStorage.dispose()]);
  return [...resolved]
    .filter(([id]) => !mappingStorage.getMapping("b", id)?.disabled)
    .map(([, r]) => `${r.endpointId} ${r.anchorEntityId}`);
}

interface Case {
  name: string;
  records: Record<string, IdentityRecord>;
  mappings?: EntityMappingConfig[];
  flags?: BridgeFeatureFlags;
  here: HomeAssistantEntityRegistry[];
  // the endpoint id that never had a device
  unused?: string;
  missing: string[];
}

afterEach(() => vi.restoreAllMocks());

describe("checkSavedDevices", () => {
  it.each<Case>([
    {
      name: "same key with another entity_id",
      records: { [KEY_1]: A },
      here: [light("light.x", "1")],
      missing: [],
    },
    {
      name: "other key on the same entity_id",
      records: { [KEY_1]: A },
      here: [light("light.a", "3")],
      missing: [],
    },
    {
      name: "other key and other entity_id",
      records: { [KEY_2]: B, [KEY_1]: A },
      here: [light("light.x", "3")],
      missing: ["light.a", "light.b"],
    },
    {
      name: "no unique_id on the same entity_id",
      records: { [KEY_1]: A },
      here: [light("light.a")],
      missing: [],
    },
    {
      name: "renamed, replacement on the new name",
      records: { [KEY_1]: RENAMED },
      here: [light("light.new", "3")],
      missing: [],
    },
    {
      name: "renamed, replacement on the first name",
      records: { [KEY_1]: RENAMED },
      here: [light("light.a", "3")],
      missing: [],
    },
    {
      name: "the same, but that one replaces the next device there",
      records: { [KEY_1]: RENAMED, [KEY_2]: SECOND },
      here: [light("light.a", "3")],
      missing: ["light.new"],
    },
    {
      name: "the same, and the next one was gone before",
      records: { [KEY_1]: RENAMED, [KEY_2]: { ...SECOND, ...GONE } },
      here: [light("light.a", "3")],
      missing: ["light.new"],
    },
    {
      name: "the same, and two were gone before",
      records: {
        [KEY_2]: { ...SECOND, missingSince: "2026-12-02T00:00:00.000Z" },
        [KEY_4]: { ...A, ...GONE },
        [KEY_1]: RENAMED,
      },
      here: [light("light.a", "3")],
      missing: ["light.new"],
    },
    {
      name: "the same, but the next one is here too",
      records: { [KEY_1]: RENAMED, [KEY_2]: SECOND },
      here: [light("light.a", "3"), light("light.x", "2")],
      missing: [],
    },
    {
      name: "others that were gone before had the entity_id too",
      records: { [KEY_2]: GONE_ON_A, [KEY_1]: A, [KEY_4]: GONE_ON_A },
      here: [light("light.a", "3")],
      missing: [],
    },
    {
      name: "paired again on the source, the old one is here",
      records: { [KEY_1]: { ...A, ...GONE }, [KEY_2]: A },
      here: [light("light.x", "1")],
      missing: [],
    },
    {
      name: "replaced on the source, the old one is off there and back here",
      records: { [KEY_1]: OLD, [KEY_2]: A },
      mappings: [{ entityId: "light.old", disabled: true }],
      here: [light("light.a", "1")],
      missing: ["light.a"],
    },
    {
      name: "the same, and the new one is here too",
      records: { [KEY_2]: A, [KEY_1]: OLD },
      mappings: [{ entityId: "light.old", disabled: true }],
      here: [light("light.a", "2"), light("light.old", "1")],
      missing: [],
    },
    {
      name: "the same, but the new one is turned off here",
      records: { [KEY_2]: A, [KEY_1]: OLD },
      mappings: [{ entityId: "light.x", disabled: true }],
      here: [light("light.x", "2"), light("light.a", "1")],
      missing: ["light.a"],
    },
    {
      name: "the same, but the new one is disabled here",
      records: { [KEY_1]: OLD, [KEY_2]: A },
      here: [
        light("light.a", "1"),
        light("light.x", "2", { disabled_by: "user" }),
      ],
      missing: [],
    },
    {
      name: "renamed, no unique_id on the new name",
      records: { [KEY_1]: RENAMED },
      here: [light("light.new")],
      missing: ["light.new"],
    },
    {
      name: "renamed, replacement on neither name",
      records: { [KEY_1]: RENAMED },
      here: [light("light.x", "3")],
      missing: ["light.new"],
    },
    {
      name: "custom name given later, replacement",
      records: { [KEY_1]: A },
      mappings: LAMP,
      here: [light("light.a", "3")],
      missing: [],
    },
    {
      name: "custom name given later, no unique_id",
      records: { [KEY_1]: A },
      mappings: LAMP,
      here: [light("light.a")],
      missing: ["light.a"],
    },
    {
      name: "custom name from the start, no unique_id",
      records: { [KEY_1]: { ...A, endpointId: "Lamp" } },
      mappings: LAMP,
      here: [light("light.a")],
      missing: [],
    },
    {
      name: "renamed with its custom name, no unique_id on the new name",
      records: { [KEY_1]: { ...RENAMED, endpointId: "Lamp" } },
      mappings: [{ entityId: "light.new", customName: "Lamp" }],
      here: [light("light.new")],
      missing: ["light.new"],
    },
    {
      name: "another entity with the same custom name",
      records: { [KEY_1]: { ...A, endpointId: "Lamp" } },
      mappings: [...LAMP, { entityId: "light.b", customName: "Lamp" }],
      here: [light("light.b")],
      missing: ["light.a"],
    },
    {
      name: "the entity there has a device of its own",
      records: { [KEY_1]: A, [KEY_2]: B },
      here: [light("light.a", "2")],
      missing: ["light.a"],
    },
    {
      name: "a mapping turns off the entity_id that it has here",
      records: { [KEY_1]: A },
      mappings: [{ entityId: "light.x", disabled: true }],
      here: [light("light.x", "1")],
      missing: ["light.a"],
    },
    {
      name: "the same, with another entity on the old entity_id",
      records: { [KEY_1]: A },
      mappings: [{ entityId: "light.x", disabled: true }],
      here: [light("light.x", "1"), light("light.a")],
      missing: ["light.a"],
    },
    {
      name: "the same, paired again on the source before",
      records: { [KEY_1]: { ...A, ...GONE }, [KEY_2]: A },
      mappings: [{ entityId: "light.x", disabled: true }],
      here: [light("light.x", "2"), light("light.a", "3")],
      missing: ["light.a"],
    },
    {
      name: "turned off on the source, entity_ids swapped here",
      records: { [KEY_1]: A, [KEY_2]: B },
      mappings: [{ entityId: "light.a", disabled: true }],
      here: [light("light.a", "2"), light("light.b", "1")],
      missing: [],
    },
    {
      name: "the same, but a mapping stays on the other entity_id",
      records: { [KEY_1]: A, [KEY_2]: B },
      mappings: [
        { entityId: "light.a", disabled: true },
        { entityId: "light.x", customName: "Lamp" },
      ],
      here: [light("light.a", "2"), light("light.x", "1")],
      missing: ["light.b"],
    },
    {
      name: "two with the same last entity_id, both here",
      records: { [KEY_1]: A, [KEY_2]: { ...B, lastEntityId: "light.a" } },
      here: [light("light.x", "1"), light("light.a", "2")],
      missing: [],
    },
    {
      name: "the same, the older one is not here",
      records: { [KEY_1]: A, [KEY_2]: { ...B, lastEntityId: "light.a" } },
      here: [light("light.a", "2")],
      missing: ["light.a"],
    },
    {
      name: "the same, the newer one is not here",
      records: { [KEY_1]: A, [KEY_2]: { ...B, lastEntityId: "light.a" } },
      here: [light("light.a", "1")],
      missing: ["light.a"],
    },
    {
      name: "the same, neither is here, the newer one counts",
      records: {
        [KEY_2]: {
          ...B,
          lastEntityId: "light.a",
          createdAt: "2026-01-01T00:00:00.000Z",
        },
        [KEY_1]: { ...A, createdAt: "2026-02-01T00:00:00.000Z" },
      },
      unused: "light_a",
      here: [light("light.a", "3")],
      missing: ["light.a"],
    },
    {
      name: "the same, both as old, the first one counts",
      records: { [KEY_1]: A, [KEY_2]: { ...B, lastEntityId: "light.a" } },
      unused: "light_a",
      here: [light("light.a", "3")],
      missing: ["light.a"],
    },
    {
      name: "mappings that move on with a chain of renames",
      records: { [KEY_1]: A, [KEY_2]: B, [KEY_4]: C },
      mappings: [
        { entityId: "light.a", disabled: true },
        { entityId: "light.b", customName: "Lamp" },
      ],
      here: [
        light("light.b", "1"),
        light("light.x", "2"),
        light("light.a", "4"),
      ],
      missing: [],
    },
    {
      name: "the same, the first one turned off and its device shared",
      records: {
        [KEY_1]: A,
        [KEY_2]: B,
        [KEY_4]: { ...A, lastEntityId: "light.c" },
      },
      mappings: [
        { entityId: "light.a", disabled: true },
        { entityId: "light.b", customName: "Lamp" },
      ],
      here: [light("light.b", "1"), light("light.x", "2")],
      missing: ["light.c"],
    },
    {
      name: "disabled here",
      records: { [KEY_1]: A },
      here: [light("light.a", "1", { disabled_by: "user" })],
      missing: ["light.a"],
    },
    {
      name: "disabled here, another entity on its entity_id",
      records: { [KEY_1]: A },
      here: [
        light("light.x", "1", { disabled_by: "user" }),
        light("light.a", "3"),
      ],
      missing: ["light.a"],
    },
    {
      name: "the same, paired again on the source before that",
      records: { [KEY_1]: { ...A, ...GONE }, [KEY_2]: A },
      here: [
        light("light.x", "2", { disabled_by: "user" }),
        light("light.a", "3"),
      ],
      missing: ["light.a"],
    },
    {
      name: "disabled here, the bridge takes hidden ones",
      records: { [KEY_1]: A },
      flags: { includeHiddenEntities: true },
      here: [light("light.a", "1", { disabled_by: "user" })],
      missing: ["light.a"],
    },
    {
      name: "hidden here",
      records: { [KEY_1]: A },
      here: [light("light.a", "1", { hidden_by: "user" })],
      missing: ["light.a"],
    },
    {
      name: "hidden here, but the bridge takes hidden ones",
      records: { [KEY_1]: A },
      flags: { includeHiddenEntities: true },
      here: [light("light.a", "1", { hidden_by: "user" })],
      missing: [],
    },
    {
      name: "turned off on the source and hidden here, another on its entity_id",
      records: { [KEY_1]: A, [KEY_2]: B },
      mappings: [{ entityId: "light.b", disabled: true }],
      here: [
        light("light.b", "1"),
        light("light.a", "2", { hidden_by: "user" }),
      ],
      missing: ["light.a"],
    },
    {
      name: "flag off, same key with another entity_id",
      records: { [KEY_1]: A },
      flags: { stableIdentity: undefined },
      here: [light("light.x", "1")],
      missing: ["light.a"],
    },
    {
      name: "flag off, two that swapped entity_ids",
      records: { [KEY_1]: A, [KEY_2]: B },
      flags: { stableIdentity: undefined },
      here: [light("light.a", "2"), light("light.b", "1")],
      missing: [],
    },
  ])("$name", async ({
    records,
    mappings = [],
    flags,
    here,
    unused,
    missing,
  }) => {
    const off = mappings.filter((m) => m.disabled).map((m) => m.entityId);
    const saved = Object.values(records).filter(
      (r) =>
        !r.missingSince &&
        !off.includes(r.lastEntityId as string) &&
        r.endpointId !== unused,
    );
    const entities = registry(...here);
    expect(
      checkSavedDevices(
        bridge(flags),
        records,
        mappings,
        saved.map((r) => numberFile(r.endpointId)),
        entities,
      ),
    ).toEqual({ total: saved.length, missing });

    const resolved = await resolvedHere(
      records,
      mappings,
      entities,
      bridge(flags).featureFlags as BridgeFeatureFlags,
    );
    expect(
      saved
        .filter(
          (r) => !resolved.includes(`${r.endpointId} ${r.anchorEntityId}`),
        )
        .map((r) => r.lastEntityId)
        .sort(),
    ).toEqual(missing);
  });

  const check = (
    records: unknown,
    options: { mappings?: unknown; files?: string[]; here?: string[] } = {},
  ) =>
    checkSavedDevices(
      bridge(),
      records as Record<string, IdentityRecord>,
      options.mappings as EntityMappingConfig[],
      options.files ?? [numberFile("light_a"), numberFile("light_b")],
      registry(...(options.here ?? ["light.x"]).map((id) => light(id, "3"))),
    );

  it("leaves out what was no device on the source", () => {
    const disabled = [{ entityId: "light.b", disabled: true }];
    const gone = { ...B, ...GONE };
    const sensor = { ...B, endpointId: "never_mounted" };
    const old = { ...A, lastEntityId: undefined };

    expect(check({ [KEY_1]: old, [KEY_2]: B })).toEqual({
      total: 2,
      missing: ["light.a", "light.b"],
    });
    const both = { [KEY_1]: RENAMED, [KEY_2]: B };
    expect(check(both, { mappings: disabled })).toEqual({
      total: 1,
      missing: ["light.new"],
    });
    const renamedOff = [{ entityId: "light.new", disabled: true }];
    expect(check(both, { mappings: renamedOff })).toEqual({
      total: 1,
      missing: ["light.b"],
    });
    expect(check({ [KEY_1]: A, [KEY_2]: gone })?.total).toBe(1);
    expect(check({ [KEY_1]: A, [KEY_2]: sensor })?.total).toBe(1);
    expect(check({ [KEY_2]: sensor })).toBeUndefined();
  });

  it("finds the endpoint numbers of server mode and of special names", () => {
    const named = { ...A, endpointId: "Lamp_(left)_&_ä" };
    expect(
      check({ [KEY_1]: A }, { files: [numberFile("light_a", "")] }),
    ).toEqual({ total: 1, missing: ["light.a"] });
    expect(
      check(
        { [KEY_1]: named },
        {
          files: [
            "identity/b/root.parts.aggregator.parts.Lamp_%28left%29_%26_%C3%A4.__number__",
          ],
        },
      )?.total,
    ).toBe(1);
    const other = [
      numberFile("light_a").replace("/b/", "/c/"),
      numberFile("light_a").replace("number", "other_"),
    ];
    expect(check({ [KEY_1]: A }, { files: other })).toBeUndefined();
  });

  // left behind by an entity that was renamed outside the bridge, flag off
  it("counts a device with two records once", () => {
    const count = (...here: HomeAssistantEntityRegistry[]) =>
      checkSavedDevices(
        { id: "b" } as BridgeData,
        { [KEY_1]: A, [KEY_2]: A },
        undefined,
        [numberFile("light_a")],
        registry(...here),
      );
    expect(count(light("light.a", "2"))).toEqual({ total: 1, missing: [] });
    expect(count(light("light.x", "2"))).toEqual({
      total: 1,
      missing: ["light.a"],
    });
  });

  it("knows nothing while Home Assistant is not loaded", () => {
    expect(check({ [KEY_1]: A }, { here: [] })).toBeUndefined();
  });

  it("leaves out broken records", () => {
    for (const record of [
      null,
      "light_a",
      { ...A, endpointId: 5 },
      { ...B, lastEntityId: {} },
    ]) {
      expect(
        check({ [KEY_2]: record, [KEY_1]: A }, { here: ["light.a"] }),
      ).toEqual({ total: 1, missing: [] });
    }
  });

  it("works out the device of an entity only once", () => {
    const customName = vi.fn(() => "Lamp");
    const mapping = { entityId: "light.a" };
    Object.defineProperty(mapping, "customName", { get: customName });
    check(
      { [KEY_1]: RENAMED, [KEY_2]: RENAMED },
      { mappings: [mapping], here: ["light.a"] },
    );
    expect(customName).toHaveBeenCalledTimes(1);
  });

  it("never throws on a strange file", () => {
    const warn = vi
      .spyOn(Logger.prototype, "warn")
      .mockImplementation(() => {});
    const files = [numberFile("light_a"), numberFile("").replace("..", ".%.")];
    expect(check({ [KEY_1]: A }, { files })).toBeUndefined();
    expect(check({ [KEY_1]: A }, { mappings: [null] })).toBeUndefined();
    expect(check(null)).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(3);
  });
});
