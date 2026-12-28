import { afterEach, describe, expect, it } from "vitest";
import i18n, {
  applyTranslationOverrides,
  bundledResources,
  flattenObject,
  unflattenObject,
} from "./index.ts";

describe("unflattenObject", () => {
  it("never writes through __proto__, constructor or prototype", () => {
    const result = unflattenObject({
      "__proto__.polluted": "x",
      "a.constructor.prototype.polluted": "x",
      "common.save": "Save",
    });

    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect("polluted" in Object.prototype).toBe(false);
    expect(result).toEqual({ common: { save: "Save" } });
  });
});

describe("German plurals", () => {
  it.each([
    "dashboard",
    "devices",
  ])("counts %s in singular and plural", (ns) => {
    const t = i18n.getFixedT("de");

    expect(t(`${ns}.deviceCount`, { count: 1 })).toBe("1 Gerät");
    expect(t(`${ns}.deviceCount`, { count: 2 })).toBe("2 Geräte");
    expect(t(`${ns}.fabricCount`, { count: 1 })).toBe("1 Fabric");
  });

  it("counts network check warnings, other languages keep the base text", () => {
    const warning = (lng: string, count: number) =>
      i18n.t("health.checksWarning", { lng, count });

    expect(warning("de", 1)).toBe("Warnung");
    expect(warning("de", 2)).toBe("Warnungen");
    expect(warning("en", 1)).toBe("warning");
    expect(warning("en", 2)).toBe("warnings");
    expect(warning("es", 1)).toBe("advertencias");
  });
});

describe("bundled locales", () => {
  const flat = (lng: string) =>
    flattenObject(bundledResources[lng]?.translation ?? {});
  const placeholders = (text: string) =>
    [...new Set(text.match(/{{.*?}}/g))].sort();
  const en = flat("en");

  it("has exactly the English keys in German", () => {
    expect(Object.keys(flat("de")).sort()).toEqual(Object.keys(en).sort());
  });

  it.each(
    Object.keys(bundledResources),
  )("keeps the English placeholders in %s", (lng) => {
    const texts = Object.entries(flat(lng)).filter(
      ([key, text]) => text && key in en,
    );

    expect(texts.length).toBeGreaterThan(0);
    for (const [key, text] of texts) {
      expect(placeholders(text), key).toEqual(placeholders(en[key]));
    }
  });
});

describe("applyTranslationOverrides", () => {
  afterEach(() => {
    applyTranslationOverrides("de", {});
  });

  it("applies an edit without touching the shipped texts", () => {
    const shipped = i18n.t("common.save", { lng: "de" });

    applyTranslationOverrides("de", { "common.save": "Sichern" });

    expect(i18n.t("common.save", { lng: "de" })).toBe("Sichern");
    expect(
      (bundledResources.de?.translation.common as Record<string, string>).save,
    ).toBe(shipped);
  });

  it("puts the shipped text back on reset", () => {
    const shipped = i18n.t("common.save", { lng: "de" });
    applyTranslationOverrides("de", { "common.save": "Sichern" });

    applyTranslationOverrides("de", {});

    expect(i18n.t("common.save", { lng: "de" })).toBe(shipped);
  });

  it("falls back to English after a reset in a custom language", () => {
    i18n.addResourceBundle("eo", "translation", {});
    applyTranslationOverrides("eo", { "common.save": "Konservi" });
    expect(i18n.t("common.save", { lng: "eo" })).toBe("Konservi");

    applyTranslationOverrides("eo", {});

    expect(i18n.t("common.save", { lng: "eo" })).toBe("Save");
  });
});
