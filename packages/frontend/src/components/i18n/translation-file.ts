import { flattenObject, unflattenObject } from "../../i18n/index.ts";

type Texts = Record<string, string>;

export interface TranslationTexts {
  english: Texts;
  shipped: Texts;
  overrides: Texts;
}

// Untranslated keys carry the English text, so the file is complete.
export function buildTranslationFile(texts: TranslationTexts): string {
  const { english, shipped, overrides } = texts;
  const merged: Texts = {};
  for (const key of Object.keys(english)) {
    merged[key] = overrides[key] || shipped[key] || english[key];
  }
  return JSON.stringify(unflattenObject(merged), null, 2);
}

// Throws when the text isn't a JSON object.
export function readTranslationFile(
  json: string,
  { english, shipped, overrides }: TranslationTexts,
): Texts {
  const parsed = JSON.parse(json);
  if (typeof parsed !== "object" || parsed === null) throw new Error();
  const known = new Set(Object.keys(english));
  const imported: Texts = {};
  for (const [key, value] of Object.entries(flattenObject(parsed))) {
    if (!value || !known.has(key)) continue;
    // an export's English filler must not come back as a translation
    const translated = overrides[key] || shipped[key];
    if (value === english[key] && !translated) continue;
    imported[key] = value;
  }
  return imported;
}
