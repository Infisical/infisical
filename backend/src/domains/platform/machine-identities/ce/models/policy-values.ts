import picomatch from "picomatch";

import { getRawValueByDot } from "@app/lib/template/dot-access";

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

const doesStringMatchPolicy = (value: string, policyValue: string): boolean =>
  policyValue === value || picomatch.isMatch(value, policyValue, { bash: true });

const isScalar = (value: unknown): value is string | number | boolean =>
  typeof value === "string" || typeof value === "number" || typeof value === "boolean";

// A boolean or number matches only its exact spelling, so false never satisfies a policy like "infisical" and 42
// never matches "42abc" or "042".
const doesScalarMatchPolicy = (claimValue: string | number | boolean, policyValue: string): boolean => {
  if (typeof claimValue === "boolean") {
    if (policyValue === "true") return claimValue;
    if (policyValue === "false") return !claimValue;
    return false;
  }

  if (typeof claimValue === "number") {
    return Number.isFinite(claimValue) && String(claimValue) === policyValue;
  }

  return doesStringMatchPolicy(claimValue, policyValue);
};

// Token payloads are untyped JSON whatever their annotation says, so every matcher takes unknown and refuses a value
// of the wrong shape rather than letting picomatch throw on it (a 500 on login).

// aud is a string or an array of strings (RFC 7519); Kubernetes ServiceAccount tokens always send an array.
export const doesAudienceMatchPolicy = (audience: unknown, policyValue: string): boolean => {
  if (typeof audience === "string") return doesStringMatchPolicy(audience, policyValue);
  if (Array.isArray(audience)) {
    return audience.some((entry) => typeof entry === "string" && doesStringMatchPolicy(entry, policyValue));
  }
  return false;
};

// For claims RFC 7519 defines as one value: an array never matches, even when one of its entries would.
export const doesSingleClaimValueMatchPolicy = (claimValue: unknown, policyValue: string): boolean =>
  isScalar(claimValue) && doesScalarMatchPolicy(claimValue, policyValue);

// A flat array matches when any scalar entry does. Nested arrays are not walked, so a hostile token cannot drive
// recursion.
export const doesClaimValueMatchPolicy = (claimValue: unknown, policyValue: string): boolean => {
  if (Array.isArray(claimValue)) {
    return claimValue.some((entry) => isScalar(entry) && doesScalarMatchPolicy(entry, policyValue));
  }
  return doesSingleClaimValueMatchPolicy(claimValue, policyValue);
};

const SINGLE_VALUED_BOUND_CLAIMS = new Set(["sub", "iss", "jti"]);

export const doesBoundClaimValueMatchPolicy = (claimKey: string, claimValue: unknown, policyValue: string): boolean =>
  SINGLE_VALUED_BOUND_CLAIMS.has(claimKey)
    ? doesSingleClaimValueMatchPolicy(claimValue, policyValue)
    : doesClaimValueMatchPolicy(claimValue, policyValue);

// The first bound claim the token fails: missing when the token has no value there (false, 0 and "" are values),
// mismatch when none of the claim's comma separated values matches.
export const findBoundClaimFailure = (
  tokenData: Record<string, unknown>,
  boundClaims: Record<string, string> | null | undefined
): { claimKey: string; failure: "missing" | "mismatch" } | null => {
  for (const [claimKey, claimValue] of Object.entries(boundClaims ?? {})) {
    const value = getRawValueByDot(tokenData, claimKey);
    if (value === undefined || value === null) return { claimKey, failure: "missing" };
    const isAllowed = splitCommaSeparatedPolicyValues(claimValue).some((claimEntry) =>
      doesBoundClaimValueMatchPolicy(claimKey, value, claimEntry)
    );
    if (!isAllowed) return { claimKey, failure: "mismatch" };
  }
  return null;
};
