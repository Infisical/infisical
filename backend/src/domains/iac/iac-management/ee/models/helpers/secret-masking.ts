// Replaces every occurrence of a sensitive value inside a decoded JSON value with `replacement`. It runs on the parsed
// value, not the raw bytes, so a value that was JSON-escaped in the document (a newline in a PEM key, an embedded
// quote) still matches. The caller orders `secrets` longest first so a value that contains another is replaced whole.
export const maskSecretsInValue = (value: unknown, secrets: string[], replacement: string): unknown => {
  if (secrets.length === 0) return value;
  if (typeof value === "string") {
    let masked = value;
    for (const secret of secrets) {
      if (masked.includes(secret)) masked = masked.split(secret).join(replacement);
    }
    return masked;
  }
  if (Array.isArray(value)) return value.map((item) => maskSecretsInValue(item, secrets, replacement));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [
        key,
        maskSecretsInValue(item, secrets, replacement)
      ])
    );
  }
  return value;
};
