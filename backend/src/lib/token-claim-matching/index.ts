import picomatch from "picomatch";

const doesStringMatchPolicy = (value: string, policyValue: string): boolean =>
  policyValue === value || picomatch.isMatch(value, policyValue, { bash: true });

const isScalar = (value: unknown): value is string | number | boolean =>
  typeof value === "string" || typeof value === "number" || typeof value === "boolean";

const doesScalarMatchPolicy = (claimValue: string | number | boolean, policyValue: string): boolean => {
  if (typeof claimValue === "boolean") {
    if (policyValue === "true") {
      return claimValue;
    }
    if (policyValue === "false") {
      return !claimValue;
    }
    return false;
  }

  if (typeof claimValue === "number") {
    return Number.isFinite(claimValue) && String(claimValue) === policyValue;
  }

  return doesStringMatchPolicy(claimValue, policyValue);
};

/**
 * Whether an audience claim value satisfies one policy entry.
 *
 * `aud` is a StringOrURI or an array of them (RFC 7519; Kubernetes
 * ServiceAccount tokens always carry an array). Anything else -- a boolean,
 * a number, a nested array, an object -- is malformed and never matches, so
 * login denies rather than accepts or errors.
 */
export const doesAudienceMatchPolicy = (audience: unknown, policyValue: string): boolean => {
  if (typeof audience === "string") {
    return doesStringMatchPolicy(audience, policyValue);
  }

  if (Array.isArray(audience)) {
    return audience.some((entry) => typeof entry === "string" && doesStringMatchPolicy(entry, policyValue));
  }

  return false;
};

/**
 * Whether a single-valued claim satisfies one policy entry.
 *
 * Use this for claims RFC 7519 defines as one value (`sub`, `iss`): an array
 * is malformed and never matches, rather than matching when any entry does.
 */
export const doesSingleClaimValueMatchPolicy = (claimValue: unknown, policyValue: string): boolean =>
  isScalar(claimValue) && doesScalarMatchPolicy(claimValue, policyValue);

/**
 * Whether a multi-valued claim satisfies one policy entry.
 *
 * Claims reach the policy check as raw JWT payload values. The login services
 * annotate them as `Record<string, string>`, but that is unsound: `aud` is an
 * array and bound claims may be arrays or objects, which is why the matchers
 * take `unknown`.
 *
 * A hostile or broken issuer can put anything in one. A flat array matches when
 * any scalar entry does; a nested array or object is malformed and never
 * matches. Only flat arrays are walked, so a deeply nested token cannot drive
 * recursion.
 * A boolean or number only matches its exact "true"/"false"/number spelling
 * -- a boolean `false` must not satisfy a policy like "infisical", and a
 * number must not match a "42abc" prefix.
 */
export const doesClaimValueMatchPolicy = (claimValue: unknown, policyValue: string): boolean => {
  if (Array.isArray(claimValue)) {
    return claimValue.some((entry) => isScalar(entry) && doesScalarMatchPolicy(entry, policyValue));
  }

  return doesSingleClaimValueMatchPolicy(claimValue, policyValue);
};

/**
 * Claims RFC 7519 defines as one string. An array-valued `sub`, `iss` or `jti`
 * is malformed and must never match; every other claim may be multi-valued.
 */
const SINGLE_VALUED_BOUND_CLAIMS = new Set(["sub", "iss", "jti"]);

/**
 * Whether a claim configured through `boundClaims` satisfies one policy entry.
 */
export const doesBoundClaimValueMatchPolicy = (claimKey: string, claimValue: unknown, policyValue: string): boolean => {
  if (SINGLE_VALUED_BOUND_CLAIMS.has(claimKey)) {
    return doesSingleClaimValueMatchPolicy(claimValue, policyValue);
  }

  return doesClaimValueMatchPolicy(claimValue, policyValue);
};
