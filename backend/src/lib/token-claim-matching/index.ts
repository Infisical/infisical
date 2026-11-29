import picomatch from "picomatch";

/**
 * Whether one token claim value satisfies one policy entry.
 *
 * Claims reach the policy check as raw JWT payload values: `aud` may be an
 * array (RFC 7519; Kubernetes ServiceAccount tokens always carry one), and a
 * hostile or broken issuer can put anything in a claim. A multi-valued claim
 * matches when any entry does, and a malformed entry never matches instead of
 * throwing, so login denies rather than errors.
 */
export const doesClaimValueMatchPolicy = (claimValue: unknown, policyValue: string): boolean => {
  if (Array.isArray(claimValue)) {
    return claimValue.some((entry) => doesClaimValueMatchPolicy(entry, policyValue));
  }

  if (typeof claimValue === "boolean") {
    return claimValue === (policyValue === "true");
  }

  if (typeof claimValue === "number") {
    return claimValue === parseInt(policyValue, 10);
  }

  if (typeof claimValue !== "string") {
    return false;
  }

  return policyValue === claimValue || picomatch.isMatch(claimValue, policyValue, { bash: true });
};
