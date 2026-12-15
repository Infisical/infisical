export const maskSecretsInText = (text: string, secrets: string[], replacement: string): string => {
  let masked = text;
  for (const secret of secrets) {
    if (masked.includes(secret)) masked = masked.split(secret).join(replacement);
  }
  return masked;
};

// Replaces every occurrence of a sensitive value inside a decoded JSON value with `replacement`. It runs on the parsed
// value, not the raw bytes, so a value that was JSON-escaped in the document (a newline in a PEM key, an embedded
// quote) still matches. The caller orders `secrets` longest first so a value that contains another is replaced whole.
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
    const masked: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      let maskedKey = maskSecretsInText(key, secrets, replacement);
      // Two keys masked to the same text would otherwise drop one of the entries from what a reviewer sees.
      for (let suffix = 2; maskedKey !== key && Object.hasOwn(masked, maskedKey); suffix += 1) {
        maskedKey = `${maskSecretsInText(key, secrets, replacement)} (${suffix})`;
      }
      masked[maskedKey] = maskSecretsInValue(item, secrets, replacement);
    }
    return masked;
  }
  return value;
};
