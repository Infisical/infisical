// The longest proper prefix of each prefix of `secret` that is also its suffix (the Knuth-Morris-Pratt table).
const borderTable = (secret: string): Int32Array => {
  const borders = new Int32Array(secret.length);
  for (let index = 1, length = 0; index < secret.length;) {
    if (secret[index] === secret[length]) {
      length += 1;
      borders[index] = length;
      index += 1;
    } else if (length > 0) length = borders[length - 1];
    else index += 1;
  }
  return borders;
};

// Adds the ranges `secret` covers in `text` to `ranges`, joining overlapping matches as they are found so a long run of
// them (a value of `aaaa` in text full of `a`) is one range rather than one entry per match. Restarting `indexOf` one
// character past each match would compare the whole secret again at every position of a repetitive one, so the native
// search only finds the first match and the table is built only for text that has one.
const addRangesOf = (text: string, secret: string, ranges: [number, number][]) => {
  const first = text.indexOf(secret);
  if (first === -1) return;
  let last: [number, number] = [first, first + secret.length];
  ranges.push(last);
  const borders = borderTable(secret);
  for (let index = first + secret.length, matched = borders[secret.length - 1]; index < text.length;) {
    if (text[index] === secret[matched]) {
      matched += 1;
      index += 1;
      if (matched === secret.length) {
        const at = index - matched;
        if (at < last[1]) last[1] = index;
        else {
          last = [at, index];
          ranges.push(last);
        }
        matched = borders[matched - 1];
      }
    } else if (matched > 0) matched = borders[matched - 1];
    else index += 1;
  }
};

// Every occurrence of every secret is found in the original text first, and overlapping ones are replaced as one, so a
// secret that overlaps another is hidden whole instead of left partly showing once the other is replaced. An empty
// secret would match between every character, so it is skipped.
export const maskSecretsInText = (text: string, secrets: string[], replacement: string): string => {
  const ranges: [number, number][] = [];
  for (const secret of secrets) {
    if (secret.length > 0) addRangesOf(text, secret, ranges);
  }
  if (ranges.length === 0) return text;
  ranges.sort((a, b) => a[0] - b[0]);
  let masked = "";
  let cursor = 0;
  for (let index = 0; index < ranges.length;) {
    const [start] = ranges[index];
    let [, end] = ranges[index];
    for (index += 1; index < ranges.length && ranges[index][0] < end; index += 1) {
      end = Math.max(end, ranges[index][1]);
    }
    masked += text.slice(cursor, start) + replacement;
    cursor = end;
  }
  return masked + text.slice(cursor);
};

// For text that holds values in quoted, escaped form: a resource address (`aws_x.y["a\"b"]`), or a JSON value already
// turned into text. A secret with a quote, backslash or newline appears there only escaped, so its escaped form is
// masked as well as its plain one. The forms are built once and the returned function is reused for every field, since
// a summary or review masks tens of thousands of them against the same secrets.
export const createEscapedTextMasker = (secrets: string[], replacement: string): ((text: string) => string) => {
  if (secrets.length === 0) return (text) => text;
  const forms = new Set(secrets);
  for (const secret of secrets) forms.add(JSON.stringify(secret).slice(1, -1));
  const all = [...forms];
  return (text) => maskSecretsInText(text, all, replacement);
};

// Replaces every occurrence of a sensitive value inside a decoded JSON value with `replacement`. It runs on the parsed
// value, not the raw bytes, so a value that was JSON-escaped in the document (a newline in a PEM key, an embedded
// quote) still matches.
// Keys are masked too, since a secret used in `for_each` or as a map key becomes one, and a number is replaced whole
// when its digits hold a secret, since a sensitive variable's value can be numeric.
export const maskSecretsInValue = (value: unknown, secrets: string[], replacement: string): unknown => {
  if (secrets.length === 0) return value;
  if (typeof value === "string") return maskSecretsInText(value, secrets, replacement);
  if (typeof value === "number") {
    const text = String(value);
    return maskSecretsInText(text, secrets, replacement) === text ? value : replacement;
  }
  if (Array.isArray(value)) return value.map((item) => maskSecretsInValue(item, secrets, replacement));
  if (value && typeof value === "object") {
    // No prototype, so a `__proto__` key in the document stays an entry instead of setting the object's prototype.
    const masked = Object.create(null) as Record<string, unknown>;
    const nextSuffix = new Map<string, number>();
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const base = maskSecretsInText(key, secrets, replacement);
      // A key masked to the same text as another, including a key that already reads as the replacement, would
      // otherwise overwrite that entry and drop it from what a reviewer sees.
      // Each base resumes from its last suffix, since restarting at 2 would recheck every earlier one per key.
      let maskedKey = base;
      let suffix = nextSuffix.get(base) ?? 2;
      for (; Object.hasOwn(masked, maskedKey); suffix += 1) maskedKey = `${base} (${suffix})`;
      if (maskedKey !== base) nextSuffix.set(base, suffix);
      masked[maskedKey] = maskSecretsInValue(item, secrets, replacement);
    }
    return masked;
  }
  return value;
};
