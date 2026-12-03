// Matter string limits count UTF-8 bytes, so CJK names must be cut by bytes (#518)
export function trimToLength(
  value: string | number | null | undefined,
  maxLength: number,
  suffix: string,
): string | undefined {
  const stringValue = value?.toString();
  if (!stringValue?.trim().length) {
    return undefined;
  }
  if (Buffer.byteLength(stringValue) <= maxLength) {
    return stringValue;
  }
  const suffixLength = Buffer.byteLength(suffix);
  if (suffixLength > maxLength) {
    return cutToBytes(stringValue, maxLength);
  }
  return cutToBytes(stringValue, maxLength - suffixLength) + suffix;
}

// Longest prefix within maxBytes UTF-8 bytes, never splitting a code point.
export function cutToBytes(value: string, maxBytes: number): string {
  let room = maxBytes;
  let trimmed = "";
  for (const char of value) {
    room -= Buffer.byteLength(char);
    if (room < 0) break;
    trimmed += char;
  }
  return trimmed;
}

// Matter wants these labels unique per scope (a list, a map), and the cut can
// make two equal, so a repeat gets " 2", " 3" within maxBytes.
export function uniqueLabels(
  values: readonly string[],
  maxBytes: number,
  scopes?: readonly string[],
): string[] {
  const used = new Map<string, Set<string>>();
  return values.map((value, index) => {
    const scope = scopes?.[index] ?? "";
    const taken = used.get(scope) ?? new Set<string>();
    used.set(scope, taken);
    const base = trimToLength(value, maxBytes, "") ?? value;
    let label = base;
    for (let n = 2; taken.has(label); n++) {
      const suffix = ` ${n}`;
      label = cutToBytes(base, maxBytes - Buffer.byteLength(suffix)) + suffix;
    }
    taken.add(label);
    return label;
  });
}
