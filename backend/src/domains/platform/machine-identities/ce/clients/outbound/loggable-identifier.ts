import RE2 from "re2";

const LOGGABLE_IDENTIFIER_REGEX = new RE2("^[A-Za-z0-9._:/-]{1,128}$");

// Provider error bodies can echo caller input, so only values shaped like a provider's own error codes and request IDs
// are logged.
export const toLoggableIdentifier = (value: unknown) =>
  typeof value === "string" && LOGGABLE_IDENTIFIER_REGEX.test(value) ? value : undefined;
