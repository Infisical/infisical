import picomatch from "picomatch";

const doesStringMatchPolicy = (value: string, policyValue: string): boolean =>
  policyValue === value || picomatch.isMatch(value, policyValue, { bash: true });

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
    return audience.some(
      (entry) => typeof entry === "string" && doesStringMatchPolicy(entry, policyValue)
    );
  }

  return false;
};

/**
 * Whether one token claim value satisfies one policy entry.
 *
 * Claims reach the policy check as raw JWT payload values: a claim may be
 * multi-valued, and a hostile or broken issuer can put anything in one. A
 * multi-valued claim matches when any entry does, and a malformed entry
 * never matches instead of throwing, so login denies rather than errors.
 * A boolean or number only matches its exact "true"/"false"/number spelling
 * -- a boolean `false` must not satisfy a policy like "infisical", and a
 * number must not match a "42abc" prefix.
 */
export const doesClaimValueMatchPolicy = (claimValue: unknown, policyValue: string): boolean => {
  if (Array.isArray(claimValue)) {
    return claimValue.some((entry) => doesClaimValueMatchPolicy(entry, policyValue));
  }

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

  if (typeof claimValue !== "string") {
    return false;
  }

  return doesStringMatchPolicy(claimValue, policyValue);
};
