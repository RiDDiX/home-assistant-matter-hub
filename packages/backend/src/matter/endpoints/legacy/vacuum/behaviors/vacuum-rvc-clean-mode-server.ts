import type { VacuumDeviceAttributes } from "@home-assistant-matter-hub/common";
import { Logger } from "@matter/general";
import type { Agent } from "@matter/main";
import { RvcCleanMode } from "@matter/main/clusters";
import { EntityStateProvider } from "../../../../../services/bridges/entity-state-provider.js";
import { isSentinelState } from "../../../../../utils/sentinel-state.js";
import { HomeAssistantEntityBehavior } from "../../../../behaviors/home-assistant-entity-behavior.js";
import {
  RvcCleanModeServer,
  type RvcCleanModeServerInitialState,
} from "../../../../behaviors/rvc-clean-mode-server.js";
import {
  isDreameVacuum,
  isEcovacsVacuum,
} from "../utils/parse-vacuum-rooms.js";
import { customAreaModeLabels } from "./vacuum-rvc-run-mode-server.js";

const logger = Logger.get("VacuumRvcCleanModeServer");

// ---------------------------------------------------------------------------
// Mode IDs, flat structure matching the pattern Apple Home expects.
// Cleaning-type modes and fan-speed modes are siblings, NOT cross-products.
// Apple Home groups modes by their tags:
//   • Cleaning types (Vacuum / Mop / Vacuum+Mop / VacuumThenMop) appear
//     in the main mode selector.
//   • Fan-speed modes that share the Vacuum tag but add Quiet / Max
//     appear in the "extra features" panel.
// ---------------------------------------------------------------------------

const MODE_VACUUM = 0;
const MODE_VACUUM_AND_MOP = 1;
const MODE_MOP = 2;
const MODE_VACUUM_THEN_MOP = 3;

/** Base mode value for dynamically generated fan speed modes */
const FAN_SPEED_MODE_BASE = 10;

/** Base mode value for dynamically generated mop intensity modes */
const MOP_INTENSITY_MODE_BASE = 50;

/** Fan speed ids must stay below the mop intensity ids */
const MAX_FAN_SPEED_MODES = MOP_INTENSITY_MODE_BASE - FAN_SPEED_MODE_BASE;

/** Check if a mode value represents a fan speed mode */
function isFanSpeedMode(mode: number): boolean {
  return mode >= FAN_SPEED_MODE_BASE && mode < MOP_INTENSITY_MODE_BASE;
}

/** Check if a mode value represents a mop intensity mode */
function isMopIntensityMode(mode: number): boolean {
  return mode >= MOP_INTENSITY_MODE_BASE;
}

export enum CleanType {
  Sweeping = 0,
  Mopping = 1,
  SweepingAndMopping = 2,
  MoppingAfterSweeping = 3,
}

// ---------------------------------------------------------------------------
// Supported mode lists
// ---------------------------------------------------------------------------

function resolveCleanTypes(cleaningModeOptions?: string[]): Set<CleanType> {
  if (!cleaningModeOptions || cleaningModeOptions.length === 0) {
    return new Set();
  }
  const types = new Set<CleanType>();
  for (const option of cleaningModeOptions) {
    types.add(parseCleanType(option));
  }
  return types;
}

// Mop intensity modes belong to Mop when the vacuum has it, else to Vacuum & Mop.
function mopIntensityCleanType(types: Set<CleanType>): CleanType | undefined {
  if (types.has(CleanType.Mopping)) return CleanType.Mopping;
  if (types.has(CleanType.SweepingAndMopping)) {
    return CleanType.SweepingAndMopping;
  }
  return undefined;
}

export function buildSupportedModes(
  fanSpeedList?: string[],
  mopIntensityList?: string[],
  cleaningModeOptions?: string[],
  customFanSpeedTags?: Record<string, number>,
): RvcCleanMode.ModeOption[] {
  const cleanTypes = resolveCleanTypes(cleaningModeOptions);
  const modes: RvcCleanMode.ModeOption[] = [
    {
      label: "Vacuum",
      mode: MODE_VACUUM,
      modeTags: [{ value: RvcCleanMode.ModeTag.Vacuum }],
    },
  ];

  if (cleanTypes.has(CleanType.SweepingAndMopping)) {
    modes.push({
      label: "Vacuum & Mop",
      mode: MODE_VACUUM_AND_MOP,
      modeTags: [
        { value: RvcCleanMode.ModeTag.Vacuum },
        { value: RvcCleanMode.ModeTag.Mop },
      ],
    });
  }

  if (cleanTypes.has(CleanType.Mopping)) {
    modes.push({
      label: "Mop",
      mode: MODE_MOP,
      modeTags: [{ value: RvcCleanMode.ModeTag.Mop }],
    });
  }

  // Fan-speed modes are generated dynamically from fan_speed_list.
  // Apple Home shows them as "extra features" when the Vacuum cleaning
  // type is active (they share the Vacuum tag with an intensity tag).
  if (fanSpeedList && fanSpeedList.length > 0) {
    modes.push(
      ...buildFanSpeedModes(
        fanSpeedList.slice(0, MAX_FAN_SPEED_MODES),
        customFanSpeedTags,
      ),
    );
  }

  // Mop-intensity modes: included when any mopping mode is available
  const mopType = mopIntensityCleanType(cleanTypes);
  if (
    mopType !== undefined &&
    mopIntensityList &&
    mopIntensityList.length > 0
  ) {
    modes.push(
      ...buildMopIntensityModes(
        mopIntensityList,
        mopType === CleanType.SweepingAndMopping,
      ),
    );
  }

  // VacuumThenMop only when the entity actually supports it
  if (cleanTypes.has(CleanType.MoppingAfterSweeping)) {
    modes.push({
      label: "Vacuum Then Mop",
      mode: MODE_VACUUM_THEN_MOP,
      modeTags: [
        { value: RvcCleanMode.ModeTag.DeepClean },
        { value: RvcCleanMode.ModeTag.Vacuum },
        { value: RvcCleanMode.ModeTag.Mop },
      ],
    });
  }

  // Vendor speed names can format to a label already taken or past 64 bytes.
  const labels = customAreaModeLabels(
    modes.map((m) => ({ name: m.label })),
    [],
  );
  return modes.map((mode, i) => ({ ...mode, label: labels[i] }));
}

// Cleaning mode tokens. Classify any vendor phrasing by the words it
// contains instead of maintaining per-vendor alias lists.
const CLEAN_TOKENS = {
  vacuum: /\b(vac|vacuum|vacuuming|sweep|sweeping|suction)\b/i,
  mop: /\b(mop|mopping|wipe|wet|wash|scrub)\b/i,
  sequential:
    /\b(then|after|before|followed|following|first|secondly|sequentially)\b/i,
} as const;

function normalizeCleanLabel(s: string): string {
  return s
    .toLowerCase()
    .replace(/[_\-+&/. ]+/g, " ")
    .replace(/\band\b/g, " ")
    .trim();
}

function classifyCleanOption(option: string): CleanType {
  const s = normalizeCleanLabel(option);
  const hasVac = CLEAN_TOKENS.vacuum.test(s);
  const hasMop = CLEAN_TOKENS.mop.test(s);
  const hasSeq = CLEAN_TOKENS.sequential.test(s);
  if (hasVac && hasMop && hasSeq) return CleanType.MoppingAfterSweeping;
  if (hasVac && hasMop) return CleanType.SweepingAndMopping;
  if (hasMop) return CleanType.Mopping;
  return CleanType.Sweeping;
}

const CLEAN_TYPE_LABELS: Record<CleanType, string> = {
  [CleanType.Sweeping]: "Sweeping",
  [CleanType.Mopping]: "Mopping",
  [CleanType.SweepingAndMopping]: "Sweeping and mopping",
  [CleanType.MoppingAfterSweeping]: "Mopping after sweeping",
};

// ---------------------------------------------------------------------------
// Fan speed tag patterns (regex-based, manufacturer-agnostic)
// ---------------------------------------------------------------------------
// Each pattern matches the FULL fan_speed_list entry (anchored with ^ $).
// Known aliases are candidates for a single representative per intensity.
// Other modes keep their IDs for Matter reporting; do not assume Apple Home
// offers separate controls for modes without a selected intensity tag.

const FAN_TAG_PATTERNS: Array<{ pattern: RegExp; tag: number }> = [
  {
    pattern: /^(quiet|silent|low|eco|gentle|min|leise)$/i,
    tag: RvcCleanMode.ModeTag.Quiet,
  },
  {
    // Apple Home renders the Auto tag as "Automatic".
    // Mid-range names use Auto in the default mapping. Controllers may omit
    // untagged aliases; explicit standard tags can expose other native labels.
    // The Home label describes the tag, not necessarily dynamic fan control.
    pattern: /^(auto|normal|standard|balanced|medium|default|regular|mittel)$/i,
    tag: RvcCleanMode.ModeTag.Auto,
  },
  {
    pattern: /^(turbo|max|strong|boost|power|high|full|stark|max_plus|max\+)$/i,
    tag: RvcCleanMode.ModeTag.Max,
  },
];

function getFanSpeedTag(
  name: string,
  customTags?: Record<string, number>,
): number | undefined {
  if (customTags && Object.hasOwn(customTags, name)) {
    return customTags[name];
  }

  const s = name.toLowerCase().trim();
  for (const { pattern, tag } of FAN_TAG_PATTERNS) {
    if (pattern.test(s)) return tag;
  }
  return undefined;
}

function formatFanSpeedLabel(name: string): string {
  return name.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

function buildFanSpeedModes(
  fanSpeedList: string[],
  customTags?: Record<string, number>,
): RvcCleanMode.ModeOption[] {
  // One automatic representative per intensity bucket, independent of profile
  // order or extra off/custom speeds. Explicit overrides retain their semantics.
  const priorities = new Map<number, readonly string[]>([
    [RvcCleanMode.ModeTag.Quiet, ["quiet", "silent"]],
    [RvcCleanMode.ModeTag.Auto, ["auto", "balanced", "normal"]],
    [RvcCleanMode.ModeTag.Max, ["max_plus", "max+", "max", "turbo"]],
  ]);
  const tags = fanSpeedList.map((name) => getFanSpeedTag(name, customTags));
  const explicit = (index: number) =>
    !!customTags && Object.hasOwn(customTags, fanSpeedList[index]);
  const reserved = new Set(tags.filter((_tag, index) => explicit(index)));
  const score = (tag: number, index: number) => {
    const rank = (priorities.get(tag) ?? []).indexOf(
      fanSpeedList[index].toLowerCase().trim(),
    );
    return rank < 0 ? 0 : 100 - rank;
  };
  const winners = new Map<number, number>();
  tags.forEach((tag, index) => {
    if (tag === undefined || explicit(index) || reserved.has(tag)) return;
    const previous = winners.get(tag);
    if (previous === undefined || score(tag, index) > score(tag, previous))
      winners.set(tag, index);
  });
  return fanSpeedList.map((name, index) => {
    const candidate = tags[index];
    const tag =
      explicit(index) ||
      (candidate !== undefined && winners.get(candidate) === index)
        ? candidate
        : undefined;
    const modeTags: { value: number }[] = [
      { value: RvcCleanMode.ModeTag.Vacuum },
    ];
    if (tag !== undefined) {
      modeTags.push({ value: tag });
    }
    return {
      label: formatFanSpeedLabel(name),
      mode: FAN_SPEED_MODE_BASE + index,
      modeTags,
    };
  });
}

// ---------------------------------------------------------------------------
// Mop intensity tag patterns (regex-based, manufacturer-agnostic)
// ---------------------------------------------------------------------------
// Covers Dreame (low/medium/high), Ecovacs (low/medium/high/very_high),
// and other naming conventions for mop pad humidity / water level.

const MOP_TAG_PATTERNS: Array<{ pattern: RegExp; tag: number }> = [
  {
    pattern:
      /^(low|light|gentle|mild|min|slightly_wet|slightly_dry|dry|leicht)$/i,
    tag: RvcCleanMode.ModeTag.Quiet,
  },
  {
    // Apple Home renders the Auto tag as "Automatic".
    // Mid-range names like "medium" and "moderate" use this default tag.
    // The controller chooses its label from the advertised semantic tag.
    pattern: /^(auto|medium|moderate|normal|standard|mittel)$/i,
    tag: RvcCleanMode.ModeTag.Auto,
  },
  {
    pattern: /^(high|intense|strong|max|very_wet|wet|heavy|hoch|stark)$/i,
    tag: RvcCleanMode.ModeTag.Max,
  },
  {
    pattern: /^(deep_clean|deep|ultra|very_high)$/i,
    tag: RvcCleanMode.ModeTag.DeepClean,
  },
];

function getMopIntensityTag(name: string): number | undefined {
  const s = name.toLowerCase().trim();
  for (const { pattern, tag } of MOP_TAG_PATTERNS) {
    if (pattern.test(s)) return tag;
  }
  return undefined;
}

function buildMopIntensityModes(
  mopIntensityList: string[],
  combinedOnly = false,
): RvcCleanMode.ModeOption[] {
  // Assign intensity tags to ALL matching mop intensities so
  // Apple Home shows every recognized option by label.
  return mopIntensityList.map((name, index) => {
    const tag = getMopIntensityTag(name);
    const modeTags: { value: number }[] = combinedOnly
      ? [
          { value: RvcCleanMode.ModeTag.Vacuum },
          { value: RvcCleanMode.ModeTag.Mop },
        ]
      : [{ value: RvcCleanMode.ModeTag.Mop }];
    if (tag !== undefined) {
      modeTags.push({ value: tag });
    }
    return {
      label: `${combinedOnly ? "Vacuum & Mop" : "Mop"} ${formatFanSpeedLabel(name)}`,
      mode: MOP_INTENSITY_MODE_BASE + index,
      modeTags,
    };
  });
}

function mopIntensityToModeId(
  intensity: string | undefined,
  mopIntensityList: string[],
): number | undefined {
  if (!intensity) return undefined;
  const s = intensity.toLowerCase();
  const exactIndex = mopIntensityList.findIndex((f) => f.toLowerCase() === s);
  if (exactIndex >= 0) return MOP_INTENSITY_MODE_BASE + exactIndex;
  const containsIndex = mopIntensityList.findIndex(
    (f) => s.includes(f.toLowerCase()) || f.toLowerCase().includes(s),
  );
  if (containsIndex >= 0) return MOP_INTENSITY_MODE_BASE + containsIndex;
  return undefined;
}

function positionalModeId(
  state: string | undefined,
  options: string[] | undefined,
  list: string[],
  base: number,
): number | undefined {
  if (!state || !options) return undefined;
  const s = state.toLowerCase();
  const idx = options.findIndex((o) => o.toLowerCase() === s);
  return idx >= 0 && idx < list.length ? base + idx : undefined;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export function parseCleanType(modeString: string | undefined): CleanType {
  if (!modeString) return CleanType.Sweeping;
  return classifyCleanOption(modeString);
}

function cleanTypeToModeId(ct: CleanType): number {
  switch (ct) {
    case CleanType.Sweeping:
      return MODE_VACUUM;
    case CleanType.Mopping:
      return MODE_MOP;
    case CleanType.SweepingAndMopping:
      return MODE_VACUUM_AND_MOP;
    case CleanType.MoppingAfterSweeping:
      return MODE_VACUUM_THEN_MOP;
  }
}

function modeIdToCleanType(mode: number): CleanType {
  switch (mode) {
    case MODE_MOP:
      return CleanType.Mopping;
    case MODE_VACUUM_AND_MOP:
      return CleanType.SweepingAndMopping;
    case MODE_VACUUM_THEN_MOP:
      return CleanType.MoppingAfterSweeping;
    default:
      return CleanType.Sweeping;
  }
}

function fanSpeedToModeId(
  speed: string | undefined,
  fanSpeedList: string[],
): number | undefined {
  if (!speed) return undefined;
  const s = speed.toLowerCase();
  // Exact match
  const exactIndex = fanSpeedList.findIndex((f) => f.toLowerCase() === s);
  if (exactIndex >= 0) return FAN_SPEED_MODE_BASE + exactIndex;
  // Contains match
  const containsIndex = fanSpeedList.findIndex(
    (f) => s.includes(f.toLowerCase()) || f.toLowerCase().includes(s),
  );
  if (containsIndex >= 0) return FAN_SPEED_MODE_BASE + containsIndex;
  return undefined;
}

// Fallback: when no direct match, try semantically similar clean types.
// "Vacuum Then Mop" falls back to "Vacuum & Mop" when the entity
// doesn't expose a dedicated option (e.g. Roborock template selects).
const CLEAN_TYPE_FALLBACK: Partial<Record<CleanType, CleanType>> = {
  [CleanType.Mopping]: CleanType.SweepingAndMopping,
  [CleanType.MoppingAfterSweeping]: CleanType.SweepingAndMopping,
};

function findMatchingCleanOption(
  ct: CleanType,
  availableOptions: string[] | undefined,
  unavailable?: boolean,
  missing?: boolean,
): string | undefined {
  if (missing) {
    logger.warn(`No ${CLEAN_TYPE_LABELS[ct]} sent, the select has no state`);
    return undefined;
  }
  if (!availableOptions || availableOptions.length === 0) {
    if (!unavailable) return CLEAN_TYPE_LABELS[ct];
    logger.warn(`No ${CLEAN_TYPE_LABELS[ct]} sent, the select is unavailable`);
    return undefined;
  }

  const typesToTry: CleanType[] = [ct];
  const fallback = CLEAN_TYPE_FALLBACK[ct];
  if (fallback !== undefined) typesToTry.push(fallback);

  // Labels without a vacuum or mop word classify as Sweeping by default,
  // so one naming the type wins over them.
  const recognized = (o: string) => {
    const s = normalizeCleanLabel(o);
    return CLEAN_TOKENS.vacuum.test(s) || CLEAN_TOKENS.mop.test(s);
  };
  for (const type of typesToTry) {
    const ofType = availableOptions.filter(
      (o) => classifyCleanOption(o) === type,
    );
    const match = ofType.find(recognized) ?? ofType[0];
    if (match) return match;
  }

  logger.warn(
    `No match for ${CLEAN_TYPE_LABELS[ct]} in [${availableOptions.join(", ")}]`,
  );
  return undefined;
}

// The builder always advertises Vacuum, so Sweeping is the last resort.
function registeredCleanType(
  ct: CleanType,
  registered: Set<CleanType>,
): CleanType {
  if (registered.has(ct)) return ct;
  const fallback = CLEAN_TYPE_FALLBACK[ct];
  return fallback !== undefined && registered.has(fallback)
    ? fallback
    : CleanType.Sweeping;
}

/**
 * Build a cleaning mode action for the target type.
 * Returns undefined when no select option matches. The debounce layer
 * ensures rapid switches resolve to the last requested type.
 */
function buildCleaningModeAction(
  targetCleanType: CleanType,
  agent: Agent,
): { action: string; data: { option: string }; target: string } | undefined {
  const selectEntityId = getCleaningModeSelectEntity(agent);
  const { options, unavailable, missing } = readSelectEntity(
    selectEntityId,
    agent,
  );
  const optionToUse = findMatchingCleanOption(
    targetCleanType,
    options,
    unavailable,
    missing,
  );
  if (optionToUse === undefined) return undefined;
  logger.info(
    `Switching cleaning mode to: ${optionToUse} via ${selectEntityId}`,
  );
  return {
    action: "select.select_option",
    data: { option: optionToUse },
    target: selectEntityId,
  };
}

export function matchTaggedOption(
  name: string,
  availableOptions: string[] | undefined,
  tag: number | undefined,
  patterns: Array<{ pattern: RegExp; tag: number }>,
): string | undefined {
  if (!availableOptions || availableOptions.length === 0) return undefined;
  const s = name.toLowerCase();
  // Exact match
  const exact = availableOptions.find((o) => o.toLowerCase() === s);
  if (exact) return exact;
  // Contains match
  const contains = availableOptions.find(
    (o) => o.toLowerCase().includes(s) || s.includes(o.toLowerCase()),
  );
  if (contains) return contains;
  // Alias match via tag category, find sibling names in the same group
  if (tag !== undefined) {
    const group = patterns.find((p) => p.tag === tag);
    if (group) {
      const aliases = group.pattern.source
        .replace(/^\^\(|\)\$$/g, "")
        .replace(/\\/g, "")
        .split("|");
      for (const a of aliases) {
        const m = availableOptions.find(
          (o) => o.toLowerCase() === a || o.toLowerCase().includes(a),
        );
        if (m) return m;
      }
    }
  }
  return undefined;
}

/**
 * Derive the cleaning mode select entity ID from the vacuum entity ID.
 */
function deriveCleaningModeSelectEntity(vacuumEntityId: string): string {
  const vacuumName = vacuumEntityId.replace("vacuum.", "");
  return `select.${vacuumName}_cleaning_mode`;
}

function getCleaningModeSelectEntity(agent: Agent): string {
  const ha = agent.get(HomeAssistantEntityBehavior);
  const mapping = ha.state.mapping;
  if (mapping?.cleaningModeEntity) return mapping.cleaningModeEntity;
  return deriveCleaningModeSelectEntity(ha.entityId);
}

function readSelectEntity(
  entityId: string,
  agent: Agent,
): {
  state?: string;
  options?: string[];
  unavailable?: boolean;
  missing?: boolean;
} {
  const stateProvider = agent.env.get(EntityStateProvider);
  const entityState = stateProvider.getState(entityId);
  if (!entityState) return { missing: true };
  const attrs = entityState.attributes as { options?: string[] } | undefined;
  const state = entityState.state as string | undefined;
  const options = attrs?.options?.filter((o) => !isSentinelState(o));
  const unavailable = isSentinelState(state);
  return {
    state: unavailable ? undefined : state,
    options: options?.length ? options : undefined,
    unavailable,
  };
}

// ---------------------------------------------------------------------------
// Config factory
// ---------------------------------------------------------------------------

export function createCleanModeConfig(
  fanSpeedList?: string[],
  mopIntensityList?: string[],
  cleaningModeOptions?: string[],
  customFanSpeedTags?: Record<string, number>,
) {
  const hasCleanTypes = !!cleaningModeOptions && cleaningModeOptions.length > 0;
  const registered = resolveCleanTypes(cleaningModeOptions);
  return {
    getCurrentMode: (
      entity: { attributes: unknown },
      agent: Agent,
    ): number | undefined => {
      const attributes = entity.attributes as VacuumDeviceAttributes & {
        cleaning_mode?: string;
      };

      // Determine cleaning type from select entity or vacuum attribute.
      // Without cleaning type support, default to Sweeping (fan-speed only).
      let cleanType: CleanType = CleanType.Sweeping;
      if (hasCleanTypes) {
        if (
          attributes.cleaning_mode &&
          !isSentinelState(attributes.cleaning_mode)
        ) {
          cleanType = parseCleanType(attributes.cleaning_mode);
        } else {
          const selectEntityId = getCleaningModeSelectEntity(agent);
          const { state, unavailable } = readSelectEntity(
            selectEntityId,
            agent,
          );
          // Clean type unknown, so the base keeps the current mode.
          if (unavailable) return undefined;
          cleanType = parseCleanType(state);
        }
        cleanType = registeredCleanType(cleanType, registered);
      }

      const mapping = agent.get(HomeAssistantEntityBehavior).state.mapping;

      // Fan-speed intensity: when vacuuming, check suction/fan speed
      if (
        cleanType === CleanType.Sweeping &&
        fanSpeedList &&
        fanSpeedList.length > 0
      ) {
        let speedState: string | undefined;
        let entityOptions: string[] | undefined;
        if (mapping?.suctionLevelEntity) {
          const sel = readSelectEntity(mapping.suctionLevelEntity, agent);
          speedState = sel.state;
          entityOptions = sel.options;
        } else {
          speedState =
            (attributes.fan_speed as string | undefined) ?? undefined;
        }
        // Positional fallback: entity option names may differ from
        // fan_speed_list (e.g. "quiet" vs "Silent"). Match by index.
        const speedMode =
          fanSpeedToModeId(speedState, fanSpeedList) ??
          positionalModeId(
            speedState,
            entityOptions,
            fanSpeedList,
            FAN_SPEED_MODE_BASE,
          );
        if (speedMode !== undefined && isFanSpeedMode(speedMode)) {
          logger.debug(
            `Current mode: Vacuum + fan_speed="${speedState}" -> mode ${speedMode}`,
          );
          return speedMode;
        }
      }

      // Mop intensity: when mopping, check mop intensity entity
      if (
        cleanType === mopIntensityCleanType(registered) &&
        mopIntensityList &&
        mopIntensityList.length > 0 &&
        mapping?.mopIntensityEntity
      ) {
        const { state, options } = readSelectEntity(
          mapping.mopIntensityEntity,
          agent,
        );
        // Positional fallback: entity option names may differ from
        // mopIntensityList (e.g. "moist" vs "medium"). Match by index.
        const mopMode =
          mopIntensityToModeId(state, mopIntensityList) ??
          positionalModeId(
            state,
            options,
            mopIntensityList,
            MOP_INTENSITY_MODE_BASE,
          );
        if (mopMode !== undefined) {
          logger.debug(
            `Current mode: Mop + intensity="${state}" -> mode ${mopMode}`,
          );
          return mopMode;
        }
      }

      return cleanTypeToModeId(cleanType);
    },

    getSupportedModes: () =>
      buildSupportedModes(
        fanSpeedList,
        mopIntensityList,
        cleaningModeOptions,
        customFanSpeedTags,
      ),

    setCleanMode: (mode: number, agent: Agent) => {
      const homeAssistant = agent.get(HomeAssistantEntityBehavior);
      const vacuumEntityId = homeAssistant.entityId;
      const mapping = homeAssistant.state.mapping;

      logger.info(
        `setCleanMode(${mode}) for ${vacuumEntityId}, ` +
          `suctionEntity=${mapping?.suctionLevelEntity ?? "none"}, ` +
          `mopEntity=${mapping?.mopIntensityEntity ?? "none"}, ` +
          `fanSpeedList=${JSON.stringify(fanSpeedList ?? [])}, ` +
          `mopIntensityList=${JSON.stringify(mopIntensityList ?? [])}, ` +
          `customTags=${JSON.stringify(customFanSpeedTags ?? {})}`,
      );

      // Mop-intensity modes: switch to mopping first, then set intensity
      if (
        mopIntensityList &&
        mopIntensityList.length > 0 &&
        isMopIntensityMode(mode)
      ) {
        const mopIndex = mode - MOP_INTENSITY_MODE_BASE;
        const mopName = mopIntensityList[mopIndex];
        if (!mopName) {
          logger.warn(`Invalid mop intensity mode index: ${mopIndex}`);
          return false;
        }

        if (!mapping?.mopIntensityEntity) {
          logger.warn(
            `Mop intensity mode ${mode} requested but no mopIntensityEntity configured`,
          );
          return false;
        }
        const { state, options, unavailable } = readSelectEntity(
          mapping.mopIntensityEntity,
          agent,
        );
        logger.info(
          `Mop intensity entity ${mapping.mopIntensityEntity}: ` +
            `current="${state}", options=${JSON.stringify(options ?? [])}`,
        );
        let option = matchTaggedOption(
          mopName,
          options,
          getMopIntensityTag(mopName),
          MOP_TAG_PATTERNS,
        );
        // Positional fallback: generic names (low/medium/high) may not
        // match entity options (slightly_dry/moist/wet). Use same index.
        if (!option && options && mopIndex < options.length) {
          option = options[mopIndex];
          logger.info(
            `Positional match for mop "${mopName}" -> "${option}" (index ${mopIndex})`,
          );
        }
        if (!option) {
          logger.warn(
            `No match for mop intensity "${mopName}" in options: ` +
              `[${(options ?? []).join(", ")}]`,
          );
          // Real options without a match: send nothing, not half of it.
          if (!unavailable && options?.length) return false;
        }

        // Ensure cleaning mode is mopping before setting intensity.
        // Dreame makes the mop entity unavailable while in vacuum mode,
        // so the cleaning mode must change first.
        const cleanAction = hasCleanTypes
          ? buildCleaningModeAction(
              mopIntensityCleanType(registered) ?? CleanType.SweepingAndMopping,
              agent,
            )
          : undefined;
        if (cleanAction) homeAssistant.callAction(cleanAction);
        if (!option) return cleanAction ? undefined : false;

        logger.info(
          `Setting mop intensity to: ${option} via ${mapping.mopIntensityEntity}`,
        );
        return {
          action: "select.select_option",
          data: { option },
          target: mapping.mopIntensityEntity,
        };
      }

      // Fan-speed modes: set suction/fan speed and switch cleaning mode
      if (fanSpeedList && fanSpeedList.length > 0 && isFanSpeedMode(mode)) {
        const fanSpeedIndex = mode - FAN_SPEED_MODE_BASE;
        const fanSpeedName = fanSpeedList[fanSpeedIndex];
        if (!fanSpeedName) {
          logger.warn(`Invalid fan speed mode index: ${fanSpeedIndex}`);
          return false;
        }

        // Use suctionLevelEntity if configured
        if (mapping?.suctionLevelEntity) {
          const { state, options, unavailable } = readSelectEntity(
            mapping.suctionLevelEntity,
            agent,
          );
          logger.info(
            `Suction entity ${mapping.suctionLevelEntity}: ` +
              `current="${state}", options=${JSON.stringify(options ?? [])}`,
          );
          let option = matchTaggedOption(
            fanSpeedName,
            options,
            getFanSpeedTag(fanSpeedName, customFanSpeedTags),
            FAN_TAG_PATTERNS,
          );
          // Positional fallback: fan_speed_list names (Silent/Strong) may
          // differ from suction entity options (quiet/strong). Use same index.
          if (!option && options && fanSpeedIndex < options.length) {
            option = options[fanSpeedIndex];
            logger.info(
              `Positional match for fan "${fanSpeedName}" -> "${option}" (index ${fanSpeedIndex})`,
            );
          }
          if (!option) {
            logger.warn(
              `No match for fan speed "${fanSpeedName}" in suction options: ` +
                `[${(options ?? []).join(", ")}]`,
            );
            if (!unavailable && options?.length) return false;
          }

          // Ensure cleaning mode is sweeping before setting suction.
          // Dreame makes the suction entity unavailable while in mop mode.
          const cleanAction = hasCleanTypes
            ? buildCleaningModeAction(CleanType.Sweeping, agent)
            : undefined;
          if (cleanAction) homeAssistant.callAction(cleanAction);
          if (!option) return cleanAction ? undefined : false;

          logger.info(
            `Setting suction to: ${option} via ${mapping.suctionLevelEntity}`,
          );
          return {
            action: "select.select_option",
            data: { option },
            target: mapping.suctionLevelEntity,
          };
        }

        // Otherwise use vacuum.set_fan_speed with the original name
        if (hasCleanTypes) {
          const cleanAction = buildCleaningModeAction(
            CleanType.Sweeping,
            agent,
          );
          if (cleanAction) homeAssistant.callAction(cleanAction);
        }
        logger.info(
          `Setting fan speed to: ${fanSpeedName} via vacuum.set_fan_speed`,
        );
        return {
          action: "vacuum.set_fan_speed",
          data: { fan_speed: fanSpeedName },
          target: vacuumEntityId,
        };
      }

      // Cleaning-type modes: set the cleaning mode select entity
      if (!hasCleanTypes) {
        logger.debug(
          `Ignoring cleaning type change (mode=${mode}): no cleaning mode entity`,
        );
        return undefined;
      }

      const cleanType = modeIdToCleanType(mode);
      const selectEntityId = getCleaningModeSelectEntity(agent);
      const {
        options: availableOptions,
        unavailable,
        missing,
      } = readSelectEntity(selectEntityId, agent);
      const optionToUse = findMatchingCleanOption(
        cleanType,
        availableOptions,
        unavailable,
        missing,
      );
      if (optionToUse === undefined) return false;

      logger.info(
        `Setting cleaning mode to: ${optionToUse} (mode=${mode}) via ${selectEntityId}`,
      );

      return {
        action: "select.select_option",
        data: { option: optionToUse },
        target: selectEntityId,
      };
    },
  };
}

/**
 * Create a VacuumRvcCleanModeServer with cleaning modes.
 * Fan-speed modes are generated dynamically from the fanSpeedList.
 * Mop-intensity modes are generated dynamically from the mopIntensityList.
 * Intensity tags choose the representative modes Apple Home can expose.
 */
export function createVacuumRvcCleanModeServer(
  fanSpeedList?: string[],
  mopIntensityList?: string[],
  cleaningModeOptions?: string[],
  customFanSpeedTags?: Record<string, number>,
  directModeChange?: boolean,
) {
  const supportedModes = buildSupportedModes(
    fanSpeedList,
    mopIntensityList,
    cleaningModeOptions,
    customFanSpeedTags,
  );

  logger.info(
    `Creating VacuumRvcCleanModeServer with ${supportedModes.length} modes (fanSpeedList=${JSON.stringify(fanSpeedList ?? [])}, ` +
      `mopIntensityList=${JSON.stringify(mopIntensityList ?? [])}, ` +
      `cleaningModeOptions=${JSON.stringify(cleaningModeOptions ?? [])}, ` +
      `customTags=${JSON.stringify(customFanSpeedTags ?? {})})`,
  );
  logger.info(
    `Modes: ${supportedModes.map((m) => `${m.mode}:${m.label}[${m.modeTags.map((t) => t.value).join(",")}]`).join(", ")}`,
  );

  const initialState: RvcCleanModeServerInitialState = {
    supportedModes,
    currentMode: MODE_VACUUM,
  };

  const server = RvcCleanModeServer(
    createCleanModeConfig(
      fanSpeedList,
      mopIntensityList,
      cleaningModeOptions,
      customFanSpeedTags,
    ),
    initialState,
  );
  // Opt-in (#563): only the user knows the vacuum takes a new fan speed mid-run
  return directModeChange ? server.with("DirectModeChange") : server;
}

/**
 * Create a default RvcCleanMode server with a single "Vacuum" mode.
 * Used for vacuums without fan speeds, cleaning modes or a mop intensity
 * entity. RvcCleanModeServer adds the refused placeholder as second mode.
 *
 * Alexa probes for RvcCleanMode (0x55) during device discovery.
 * Without it, Alexa may fail to complete CASE session establishment
 * and never subscribe, leaving the vacuum undiscoverable.
 */
export function createDefaultRvcCleanModeServer(): ReturnType<
  typeof RvcCleanModeServer
> {
  const defaultConfig = {
    getCurrentMode: () => MODE_VACUUM,
    getSupportedModes: (): RvcCleanMode.ModeOption[] => [
      {
        label: "Vacuum",
        mode: MODE_VACUUM,
        modeTags: [{ value: RvcCleanMode.ModeTag.Vacuum }],
      },
    ],
    setCleanMode: () => undefined,
  };

  return RvcCleanModeServer(defaultConfig, {
    supportedModes: [
      {
        label: "Vacuum",
        mode: MODE_VACUUM,
        modeTags: [{ value: RvcCleanMode.ModeTag.Vacuum }],
      },
    ],
    currentMode: MODE_VACUUM,
  });
}

/**
 * Check if vacuum supports cleaning modes.
 * Dreame and Ecovacs vacuums typically support vacuum/mop/both modes
 * via a separate select entity (e.g., select.vacuum_cleaning_mode).
 */
export function supportsCleaningModes(
  attributes: VacuumDeviceAttributes,
): boolean {
  return isDreameVacuum(attributes) || isEcovacsVacuum(attributes);
}

/**
 * Resolve the fan speed list for vacuum clean mode generation.
 * Uses fan_speed_list from vacuum attributes when available,
 * falls back to generic speeds when suctionLevelEntity is configured.
 */
export function resolveFanSpeedList(
  attributes: VacuumDeviceAttributes,
  suctionLevelEntity?: string,
): string[] | undefined {
  if (attributes.fan_speed_list && attributes.fan_speed_list.length > 1) {
    return attributes.fan_speed_list;
  }
  if (suctionLevelEntity) {
    return ["quiet", "standard", "strong"];
  }
  return undefined;
}

/**
 * Resolve the mop intensity list for vacuum clean mode generation.
 * Returns generic mop intensity options when mopIntensityEntity is configured.
 * At runtime, the actual entity options are read and matched via getMopIntensityTag.
 */
export function resolveMopIntensityList(
  mopIntensityEntity?: string,
): string[] | undefined {
  if (mopIntensityEntity) {
    return ["low", "medium", "high"];
  }
  return undefined;
}
