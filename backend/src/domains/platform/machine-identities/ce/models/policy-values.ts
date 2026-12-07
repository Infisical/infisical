import picomatch from "picomatch";

import { getValueByDot } from "@app/lib/template/dot-access";

// Bound claim and audience fields are comma separated lists of glob patterns. Bash brace globs like
// `{s,org/.github/}` hold commas that do not separate entries.
export const splitCommaSeparatedPolicyValues = (value: string): string[] => {
  const parts: string[] = [];
  let current = "";
  let braceDepth = 0;

  for (const char of value) {
    if (char === "{") {
      braceDepth += 1;
    } else if (char === "}" && braceDepth > 0) {
      braceDepth -= 1;
    }

    if (char === "," && braceDepth === 0) {
      const trimmed = current.trim();
      if (trimmed) parts.push(trimmed);
      current = "";
    } else {
      current += char;
    }
  }

  const trimmed = current.trim();
  if (trimmed) parts.push(trimmed);
  return parts;
};

export const formatCommaSeparatedPolicyValues = (value: string) => {
  if (value === "") return "";
  return splitCommaSeparatedPolicyValues(value).join(", ");
};

// A claim matches a bound value when it equals it, or, for a string claim, when it matches it as a glob.
export const doesClaimValueMatchPolicy = (fieldValue: string | number | boolean, policyValue: string) => {
  if (typeof fieldValue === "boolean") {
    return fieldValue === (policyValue === "true");
  }

  if (typeof fieldValue === "number") {
    return fieldValue === parseInt(policyValue, 10);
  }

  return policyValue === fieldValue || picomatch.isMatch(fieldValue, policyValue, { bash: true });
};

// The first bound claim the token fails: missing when the token has no value there, mismatch when none of the
// claim's comma separated values matches. A claim may hold one value or several.
export const findBoundClaimFailure = (
  tokenData: Record<string, unknown>,
  boundClaims: Record<string, string> | null | undefined
): { claimKey: string; failure: "missing" | "mismatch" } | null => {
  for (const [claimKey, claimValue] of Object.entries(boundClaims ?? {})) {
    const value = getValueByDot(tokenData, claimKey) as string | number | boolean | undefined;
    if (!value) return { claimKey, failure: "missing" };
    const isAllowed = splitCommaSeparatedPolicyValues(claimValue).some((claimEntry) =>
      doesClaimValueMatchPolicy(value, claimEntry)
    );
    if (!isAllowed) return { claimKey, failure: "mismatch" };
  }
  return null;
};
