import { DataModelPath } from "@matter/main/model";
import { describe, expect, it } from "vitest";
import { AppleThermostatServerBase } from "./apple-adaptive-temperature.js";

// Apple Home writes every preset with a coolingSetpoint, also for thermostats
// without the Cooling feature. The schema must accept it there, otherwise the
// whole Presets atomic write fails and preset edits never save.
function validatePresets(
  features: ("Heating" | "Cooling")[],
  cooling: boolean,
  attributeName = "Presets",
) {
  const behavior = AppleThermostatServerBase.with(
    ...features,
    "Presets",
  ) as unknown as {
    schema: { children: { name: string }[] };
    supervisor: {
      get(model: unknown): {
        validate(value: unknown, session: unknown, location: unknown): void;
      };
    };
  };
  const attribute = behavior.schema.children.find(
    (a) => a.name === attributeName,
  );
  const preset = {
    presetHandle: new Uint8Array([1]),
    presetScenario: 1,
    name: "",
    heatingSetpoint: 2050,
    builtIn: true,
    ...(cooling ? { coolingSetpoint: 2600 } : {}),
  };
  behavior.supervisor.get(attribute).validate([preset], undefined, {
    path: new (DataModelPath as unknown as new (id: string) => unknown)(
      "presets",
    ),
    siblings: {},
    owner: undefined,
    choices: {},
  });
}

describe("Apple adaptive Thermostat Presets schema", () => {
  it("accepts a coolingSetpoint on a heating-only thermostat", () => {
    expect(() => validatePresets(["Heating"], true)).not.toThrow();
  });

  it("accepts the same presets when matter.js reloads the stored copy", () => {
    expect(() =>
      validatePresets(["Heating"], true, "PersistedPresets"),
    ).not.toThrow();
  });

  it("accepts presets without a coolingSetpoint on a heating-only thermostat", () => {
    expect(() => validatePresets(["Heating"], false)).not.toThrow();
  });

  it("keeps every Apple command and a single Presets attribute", () => {
    const schema = (
      AppleThermostatServerBase as unknown as {
        schema: {
          commands: { id: number }[];
          attributes: { name: string }[];
        };
      }
    ).schema;
    const ids = schema.commands.map((c) => c.id);
    for (let id = 0x134900f3; id <= 0x134900f9; id++) {
      expect(ids).toContain(id);
    }
    expect(schema.attributes.filter((a) => a.name === "Presets")).toHaveLength(
      1,
    );
  });
});
