/**
 * Retrieves a raw value from a nested object using dot notation, arrays
 * included, so a claim like `groups: ["devs"]` is reachable. Only an absent
 * path yields `undefined`; `null`, `false`, `0` and `""` are values.
 */
export const getRawValueByDot = (obj: Record<string, unknown> | null | undefined, path: string): unknown => {
  if (!obj) {
    return undefined;
  }

  const parts = path.split(".");
  let current: unknown = obj;

  for (const part of parts) {
    const isObject = typeof current === "object" && !Array.isArray(current) && current !== null;
    if (!isObject || !Object.hasOwn(current as object, part)) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[part];
  }

  return current;
};

/**
 * Safely retrieves a value from a nested object using dot notation path
 */
export const getValueByDot = (
  obj: Record<string, unknown> | null | undefined,
  path: string,
  defaultValue?: string | number | boolean
): string | number | boolean | undefined => {
  // Handle null or undefined input
  if (!obj) {
    return defaultValue;
  }

  const parts = path.split(".");
  let current: unknown = obj;

  for (const part of parts) {
    const isObject = typeof current === "object" && !Array.isArray(current) && current !== null;
    if (!isObject) {
      return defaultValue;
    }
    if (!Object.hasOwn(current as object, part)) {
      // Check if the property exists as an own property
      return defaultValue;
    }
    current = (current as Record<string, unknown>)[part];
  }

  if (typeof current !== "string" && typeof current !== "number" && typeof current !== "boolean") {
    return defaultValue;
  }

  return current;
};
