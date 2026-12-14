import picomatch from "picomatch";

import { KeyStorePrefixes, TKeyStoreFactory } from "@app/keystore/keystore";
import { crypto } from "@app/lib/crypto";

// shortcut: a token with no exp never expires, so its jti is only remembered this long
export const OIDC_TOKEN_REPLAY_FALLBACK_TTL_SECONDS = 24 * 60 * 60;

// Keeps the replay key past exp, so a pod whose clock runs behind still finds it while it accepts the token.
export const OIDC_TOKEN_REPLAY_MARGIN_SECONDS = 60;

// replayKey is set when the claim wrote one: delete it to let the token log in again.
export type TOidcTokenClaim =
  | { status: "claimed"; replayKey?: string }
  | { status: "already-used" }
  | { status: "expired" };

// A token with no jti has nothing to remember it by (SPIRE JWT-SVIDs carry none), so it is claimed every time.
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
}): Promise<TOidcTokenClaim> => {
  const { jti, exp } = tokenData;
  if (typeof jti !== "string" || !jti) return { status: "claimed" };

  let ttlSeconds = OIDC_TOKEN_REPLAY_FALLBACK_TTL_SECONDS;
  if (typeof exp === "number") {
    // A login that passed verification just before exp can get here after it, when the replay key of an earlier
    // login may be gone. Claiming the token again would issue a second access token.
    if (exp <= now / 1000) return { status: "expired" };
    ttlSeconds = Math.ceil(exp - now / 1000) + OIDC_TOKEN_REPLAY_MARGIN_SECONDS;
  }
  // The issuer is part of the key because two identity providers can issue the same jti.
  const tokenIdHash = crypto.nativeCrypto
    .createHash("sha256")
    .update(JSON.stringify([issuer, jti]))
    .digest("hex");

  const replayKey = KeyStorePrefixes.IdentityOidcTokenReplay(rootOrgId, tokenIdHash);

  return (await keyStore.setItemWithExpiryNX(replayKey, ttlSeconds, "1"))
    ? { status: "claimed", replayKey }
    : { status: "already-used" };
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
