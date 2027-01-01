import {
  type BridgeTemplate,
  HomeAssistantMatcherType,
} from "@home-assistant-matter-hub/common";
import { describe, expect, it } from "vitest";
import { buildIncludeMatchers, buildWizardFilter } from "./wizard-filter.ts";

const picked = { domain: [], area: [], label: [] };

describe("buildIncludeMatchers", () => {
  it("wraps the wildcard as a single pattern matcher", () => {
    expect(
      buildIncludeMatchers({
        filterType: "pattern",
        useWildcard: true,
        entityPattern: "",
        picked,
      }),
    ).toEqual([{ type: HomeAssistantMatcherType.Pattern, value: "*" }]);
  });

  it("splits several patterns typed with the wildcard switch on", () => {
    expect(
      buildIncludeMatchers({
        filterType: "pattern",
        useWildcard: true,
        entityPattern: "light.*, switch.*",
        picked,
      }),
    ).toEqual([
      { type: HomeAssistantMatcherType.Pattern, value: "light.*" },
      { type: HomeAssistantMatcherType.Pattern, value: "switch.*" },
    ]);
  });

  it("splits comma separated patterns", () => {
    expect(
      buildIncludeMatchers({
        filterType: "pattern",
        useWildcard: false,
        entityPattern: "light.*, , switch.a",
        picked,
      }),
    ).toEqual([
      { type: HomeAssistantMatcherType.Pattern, value: "light.*" },
      { type: HomeAssistantMatcherType.Pattern, value: "switch.a" },
    ]);
  });

  it("maps picked domains to domain matchers", () => {
    expect(
      buildIncludeMatchers({
        filterType: "domain",
        useWildcard: true,
        entityPattern: "*",
        picked: { ...picked, domain: ["light", "switch"] },
      }),
    ).toEqual([
      { type: HomeAssistantMatcherType.Domain, value: "light" },
      { type: HomeAssistantMatcherType.Domain, value: "switch" },
    ]);
  });

  it("passes picked areas through without splitting them", () => {
    expect(
      buildIncludeMatchers({
        filterType: "area",
        useWildcard: true,
        entityPattern: "*",
        picked: { ...picked, area: ["living_room", "a, b"] },
      }),
    ).toEqual([
      { type: HomeAssistantMatcherType.Area, value: "living_room" },
      { type: HomeAssistantMatcherType.Area, value: "a, b" },
    ]);
  });

  it("maps selected labels to entity and device label matchers", () => {
    expect(
      buildIncludeMatchers({
        filterType: "label",
        useWildcard: false,
        entityPattern: "",
        picked: { ...picked, label: ["matter", "kitchen"] },
      }),
    ).toEqual([
      { type: HomeAssistantMatcherType.EntityLabel, value: "matter" },
      { type: HomeAssistantMatcherType.DeviceLabel, value: "matter" },
      { type: HomeAssistantMatcherType.EntityLabel, value: "kitchen" },
      { type: HomeAssistantMatcherType.DeviceLabel, value: "kitchen" },
    ]);
  });
});

describe("buildWizardFilter", () => {
  const template = {
    filter: {
      include: [{ type: HomeAssistantMatcherType.Domain, value: "vacuum" }],
      exclude: [{ type: HomeAssistantMatcherType.Area, value: "garage" }],
    },
  } as BridgeTemplate;
  const input = {
    template,
    filterType: "area" as const,
    useWildcard: false,
    entityPattern: "vacuum.a",
    picked: { ...picked, area: ["kitchen"] },
    excludePattern: "vacuum.b, vacuum.c",
  };

  it("takes the template's filter as it is", () => {
    expect(buildWizardFilter({ ...input, serverMode: false })).toEqual(
      template.filter,
    );
  });

  it("stays on entity patterns in server mode", () => {
    expect(buildWizardFilter({ ...input, serverMode: true })).toEqual({
      include: [{ type: HomeAssistantMatcherType.Pattern, value: "vacuum.a" }],
      exclude: [
        { type: HomeAssistantMatcherType.Pattern, value: "vacuum.b" },
        { type: HomeAssistantMatcherType.Pattern, value: "vacuum.c" },
      ],
    });
  });
});
