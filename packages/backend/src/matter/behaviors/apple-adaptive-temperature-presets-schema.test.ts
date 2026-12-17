import { DataModelPath } from "@matter/main/model";
import { describe, expect, it } from "vitest";
import { AppleThermostatServerBase } from "./apple-adaptive-temperature.js";

// Apple Home writes every preset with both setpoints, also for thermostats
// without Heating or Cooling. The schema must accept them there, otherwise the
// whole Presets atomic write fails and preset edits never save.
const both = { heatingSetpoint: 2050, coolingSetpoint: 2600 };

function validatePresets(
  features: ("Heating" | "Cooling")[],
  setpoints: { heatingSetpoint?: number; coolingSetpoint?: number },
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
    builtIn: true,
    ...setpoints,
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
    expect(() => validatePresets(["Heating"], both)).not.toThrow();
  });

  it("accepts the same presets when matter.js reloads the stored copy", () => {
    expect(() =>
      validatePresets(["Heating"], both, "PersistedPresets"),
    ).not.toThrow();
  });

  it("accepts a heatingSetpoint on a cooling-only thermostat", () => {
    expect(() => validatePresets(["Cooling"], both)).not.toThrow();
    expect(() =>
      validatePresets(["Cooling"], both, "PersistedPresets"),
    ).not.toThrow();
  });

  it("accepts presets without a coolingSetpoint on a heating-only thermostat", () => {
    expect(() =>
      validatePresets(["Heating"], { heatingSetpoint: 2050 }),
    ).not.toThrow();
  });

  it("still requires the setpoint of a feature the thermostat has", () => {
    expect(() =>
      validatePresets(["Heating"], { coolingSetpoint: 2600 }),
    ).toThrow(/heatingSetpoint: Conformance/);
    expect(() =>
      validatePresets(["Cooling"], { heatingSetpoint: 2050 }),
    ).toThrow(/coolingSetpoint: Conformance/);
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
