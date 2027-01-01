import {
  type BridgeTemplate,
  type HomeAssistantMatcher,
  HomeAssistantMatcherType,
} from "@home-assistant-matter-hub/common";

// Filter types the wizard offers for the include rule. Pattern keeps the old
// wildcard behaviour, the rest map onto a single matcher type each.
export type WizardFilterType = "pattern" | "domain" | "area" | "label";

// ids picked from a list, one list per filter type
export type PickedValues = Record<
  Exclude<WizardFilterType, "pattern">,
  string[]
>;

interface IncludeInput {
  filterType: WizardFilterType;
  useWildcard: boolean;
  entityPattern: string;
  picked: PickedValues;
}

function splitPatterns(raw: string): HomeAssistantMatcher[] {
  return raw
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean)
    .map((value) => ({ type: HomeAssistantMatcherType.Pattern, value }));
}

// Builds the include matchers for the chosen filter type. Kept pure so the
// mapping is testable on its own.
export function buildIncludeMatchers({
  filterType,
  useWildcard,
  entityPattern,
  picked,
}: IncludeInput): HomeAssistantMatcher[] {
  switch (filterType) {
    // labels sit on the entity or its device, include mode is "any"
    case "label":
      return picked.label.flatMap((value) => [
        { type: HomeAssistantMatcherType.EntityLabel, value },
        { type: HomeAssistantMatcherType.DeviceLabel, value },
      ]);
    case "area":
      return picked.area.map((value) => ({
        type: HomeAssistantMatcherType.Area,
        value,
      }));
    case "domain":
      return picked.domain.map((value) => ({
        type: HomeAssistantMatcherType.Domain,
        value,
      }));
    default:
      return splitPatterns(useWildcard ? entityPattern || "*" : entityPattern);
  }
}

// The filter the wizard previews and sends.
export function buildWizardFilter(
  input: IncludeInput & {
    template?: BridgeTemplate;
    serverMode: boolean;
    excludePattern: string;
  },
): { include: HomeAssistantMatcher[]; exclude: HomeAssistantMatcher[] } {
  const { template, serverMode, filterType, excludePattern } = input;
  if (template && !serverMode) {
    const { include, exclude } = template.filter;
    return { include, exclude };
  }
  return {
    // Server mode always filters by entity id, so it stays on pattern.
    include: buildIncludeMatchers({
      ...input,
      filterType: serverMode ? "pattern" : filterType,
    }),
    exclude: splitPatterns(excludePattern),
  };
}
