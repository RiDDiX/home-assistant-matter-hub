import { describe, expect, it } from "vitest";
import { flattenObject } from "../../i18n/index.ts";
import de from "../../i18n/locales/de.json";
import en from "../../i18n/locales/en.json";
import {
  buildTranslationFile,
  readTranslationFile,
} from "./translation-file.ts";

const texts = {
  english: { "a.one": "One", "a.two": "Two", "b.three": "Three" },
  shipped: { "a.one": "Eins", "b.three": "" },
  overrides: { "a.two": "Zwei" },
};

describe("buildTranslationFile", () => {
  it("holds every key, in English where there is no translation", () => {
    expect(JSON.parse(buildTranslationFile(texts))).toEqual({
      a: { one: "Eins", two: "Zwei" },
      b: { three: "Three" },
    });
  });

  it("prefers a local edit to the shipped text", () => {
    const file = buildTranslationFile({
      ...texts,
      overrides: { "a.one": "1" },
    });
    expect(JSON.parse(file).a).toEqual({ one: "1", two: "Two" });
  });

  it("completes the shipped German file", () => {
    const english = flattenObject(en);
    const file = buildTranslationFile({
      english,
      shipped: flattenObject(de),
      overrides: {},
    });
    expect(Object.keys(flattenObject(JSON.parse(file)))).toEqual(
      Object.keys(english),
    );
  });
});

describe("readTranslationFile", () => {
  it("leaves untouched English text of an export untranslated", () => {
    const file = JSON.parse(buildTranslationFile(texts));
    expect(readTranslationFile(JSON.stringify(file), texts)).toEqual({
      "a.one": "Eins",
      "a.two": "Zwei",
    });

    file.b.three = "Drei";
    expect(readTranslationFile(JSON.stringify(file), texts)).toMatchObject({
      "b.three": "Drei",
    });
  });

  it("can set a translated key back to the English text", () => {
    expect(readTranslationFile('{"a":{"one":"One"}}', texts)).toEqual({
      "a.one": "One",
    });
  });

  it("ignores empty values and unknown keys", () => {
    const json = '{"a":{"one":""},"x":"y","toString":"z"}';
    expect(readTranslationFile(json, texts)).toEqual({});
  });

  it("throws on anything but a JSON object", () => {
    expect(() => readTranslationFile("null", texts)).toThrow();
    expect(() => readTranslationFile("{", texts)).toThrow();
  });
});
