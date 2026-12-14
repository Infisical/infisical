import picomatch from "picomatch";

import { KeyStorePrefixes, TKeyStoreFactory } from "@app/keystore/keystore";
import { crypto } from "@app/lib/crypto";

// shortcut: a token with no exp never expires, so its jti is only remembered this long
export const OIDC_TOKEN_REPLAY_FALLBACK_TTL_SECONDS = 24 * 60 * 60;

// Returns false when this token was already used to log in. A token with no jti has nothing to remember it by
// (SPIRE JWT-SVIDs carry none), so it is accepted every time.
export const claimOidcTokenUse = async ({
  keyStore,
  rootOrgId,
  issuer,
  tokenData,
  now = Date.now()
}: {
  keyStore: Pick<TKeyStoreFactory, "setItemWithExpiryNX">;
  rootOrgId: string;
  issuer: string;
  tokenData: Record<string, unknown>;
  now?: number;
}) => {
  const { jti, exp } = tokenData;
  if (typeof jti !== "string" || !jti) return true;

  const ttlSeconds =
    typeof exp === "number" ? Math.max(1, Math.ceil(exp - now / 1000)) : OIDC_TOKEN_REPLAY_FALLBACK_TTL_SECONDS;
  // The issuer is part of the key because two identity providers can issue the same jti.
  const tokenIdHash = crypto.nativeCrypto
    .createHash("sha256")
    .update(JSON.stringify([issuer, jti]))
    .digest("hex");

  return Boolean(
    await keyStore.setItemWithExpiryNX(
      KeyStorePrefixes.IdentityOidcTokenReplay(rootOrgId, tokenIdHash),
      ttlSeconds,
      "1"
    )
  );
};

export const doesFieldValueMatchOidcPolicy = (fieldValue: string | number | boolean, policyValue: string) => {
  if (typeof fieldValue === "boolean") {
    return fieldValue === (policyValue === "true");
  }

  if (typeof fieldValue === "number") {
    return fieldValue === parseInt(policyValue, 10);
  }

  return policyValue === fieldValue || picomatch.isMatch(fieldValue, policyValue, { bash: true });
};

export const doesAudValueMatchOidcPolicy = (fieldValue: string | string[], policyValue: string) => {
  if (Array.isArray(fieldValue)) {
    return fieldValue.some((entry) => entry === policyValue || picomatch.isMatch(entry, policyValue, { bash: true }));
  }

  return policyValue === fieldValue || picomatch.isMatch(fieldValue, policyValue, { bash: true });
};
