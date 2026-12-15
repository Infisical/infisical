import { IncomingHttpHeaders } from "node:http";

import jwt from "jsonwebtoken";

import { AuthTokenType } from "@app/lib/auth/actor-types";
import { extractX509CertFromChain } from "@app/lib/certificates/extract-certificate";
import { getConfig } from "@app/lib/config/env";
import { crypto } from "@app/lib/crypto";
import { generateCacheKeyFromData } from "@app/lib/crypto/cache";
import { BadRequestError, UnauthorizedError } from "@app/lib/errors";
import { TIp } from "@app/lib/ip";

import {
  CERTIFICATE_THUMBPRINT_CLAIM,
  TCertificateConfirmation,
  TComputeIssuedTtlInput,
  TCoreTokenClaims,
  TIdentityAccessTokenJwtPayload,
  TMinimalRenewClaims,
  TRenewableClaims,
  TRevocableClaims,
  TRevocationDenyReason,
  TRevocationMarker,
  TSignIdentityAccessTokenInput,
  TSignIdentityAccessTokenOutput
} from "./identity-access-token-types";

export const hasNonWildcardTrustedIps = (trustedIps: TIp[] | null | undefined): boolean => {
  if (!trustedIps || trustedIps.length === 0) {
    return false;
  }
  return trustedIps.some((ip) => ip.ipAddress !== "0.0.0.0/0" && ip.ipAddress !== "::/0");
};

// Parse the per-token uses-remaining hash field. Returns null when absent or
// unparseable (treated as "no constraint"); callers reject on values <= 0.
export const parseUsesRemaining = (raw: string | null): number | null => {
  if (raw === null) {
    return null;
  }
  const parsed = parseInt(raw, 10);
  return Number.isNaN(parsed) ? null : parsed;
};

// Resolve TTL inputs into the (requestedTTL, requestedMaxTTL) pair that
// computeIssuedTtl expects. Periodic mode (period > 0) uses period as the
// effective TTL with no per-token max; standard mode passes the inputs through.
export const resolveTtlInputs = (period: number, ttl: number, maxTTL: number) => {
  if (period > 0) {
    return { requestedTTL: period, requestedMaxTTL: 0 };
  }
  return { requestedTTL: ttl, requestedMaxTTL: maxTTL };
};

// Verify the JWT signature and assert it carries the IDENTITY_ACCESS_TOKEN type
// claim. Caller still asserts the per-flow required claims via the helpers below.
export const verifyAccessTokenJwt = (accessToken: string): TIdentityAccessTokenJwtPayload => {
  const decoded = crypto.jwt().verify(accessToken, getConfig().AUTH_SECRET) as TIdentityAccessTokenJwtPayload;
  if (decoded.authTokenType !== AuthTokenType.IDENTITY_ACCESS_TOKEN) {
    throw new BadRequestError({ message: "Token is not an identity access token" });
  }
  return decoded;
};

// Pre-redesign JWTs were signed without `jti`, so `identityAccessTokenId` is the
// stable id we can rely on across both formats. Callers that need the live token
// id read `decoded.jti ?? decoded.identityAccessTokenId`.
const hasCoreTokenClaims = (decoded: TIdentityAccessTokenJwtPayload): decoded is TCoreTokenClaims =>
  typeof decoded.iat === "number" && Boolean(decoded.identityId) && Boolean(decoded.identityAccessTokenId);

// Baseline assertion shared by every JWT-consuming entry point (auth, renew,
// revoke). Per-flow predicates narrow further.
export const assertMinimalRenewClaims = (decoded: TIdentityAccessTokenJwtPayload): TMinimalRenewClaims => {
  if (!hasCoreTokenClaims(decoded)) {
    throw new UnauthorizedError({ message: "Invalid identity access token claims, please re-authenticate" });
  }
  return decoded;
};

// True when the JWT carries every claim needed to auth/renew without a PG read:
// jti + org claims + TTL/period/creationEpoch budget anchors. Legacy tokens fail
// this and fall through to loadLegacyTokenSource.
export const hasFullRenewClaims = (decoded: TMinimalRenewClaims): decoded is TRenewableClaims =>
  Boolean(decoded.jti) &&
  Boolean(decoded.orgId) &&
  Boolean(decoded.rootOrgId) &&
  Boolean(decoded.parentOrgId) &&
  Boolean(decoded.authMethod) &&
  typeof decoded.accessTokenTTL === "number" &&
  typeof decoded.accessTokenMaxTTL === "number" &&
  typeof decoded.accessTokenPeriod === "number" &&
  typeof decoded.creationEpoch === "number";

// Revoke only needs the core claims — `assertMinimalRenewClaims` is the same
// check; this alias preserves intent at the call site.
export const assertRevocableClaims = assertMinimalRenewClaims as (
  decoded: TIdentityAccessTokenJwtPayload
) => TRevocableClaims;

export const hasLegacyTokenWithoutExpExceededMaxAge = ({
  exp,
  enforcedAt,
  maxAgeSeconds,
  nowMs = Date.now()
}: {
  exp?: number;
  enforcedAt: Date;
  maxAgeSeconds: number;
  nowMs?: number;
}) => typeof exp !== "number" && nowMs > enforcedAt.getTime() + maxAgeSeconds * 1000;

// Compute the TTL (seconds) to sign the JWT with.
//
// Three caps:
//   - requestedTTL: per-issuance lifetime requested by the caller (0 = no cap).
//   - ceiling: env-enforced maximum age for any single JWT (always positive).
//     A token may live past this *via renewals* — each new JWT gets a fresh
//     ceiling-bounded exp; the ceiling does not bound total token lifetime.
//   - maxTTL: total lifetime budget across all renewals, anchored at
//     creationEpoch. At first issuance creationEpoch === nowSeconds so the
//     remaining budget equals maxTTL; on renew it shrinks as time elapses.
//     0 = no budget cap.
//
// Returns possibly <= 0 when the budget is exhausted (renew callers must
// reject this as a re-auth signal; issuance can never reach 0 because the
// ceiling is always positive and remainingBudget at issuance == maxTTL).
export const computeIssuedTtl = ({
  requestedTTL,
  maxTTL,
  creationEpoch,
  nowSeconds
}: TComputeIssuedTtlInput): number => {
  const { MAX_MACHINE_IDENTITY_TOKEN_AGE: ceiling } = getConfig();

  let requestedCap = Infinity;
  if (requestedTTL > 0) {
    requestedCap = requestedTTL;
  }

  let remainingBudget = Infinity;
  // this handles tokens with a maxTTL for renewal cases
  if (maxTTL > 0) {
    remainingBudget = creationEpoch + maxTTL - nowSeconds;
  }

  // this essentially says, give us the value that expires the soonest of:
  //  - the TTL in the token config
  //  - The remaining time that the token as a whole can be renewed for
  //  - The maximum TTL for any single token issuance (defined by env var)
  return Math.min(requestedCap, remainingBudget, ceiling);
};

// Extra 5 minutes added to when a revocation record expires. Guards against
// small clock differences between servers and a slightly stale database replica
// so a revoked token can't slip through by dropping the record too early.
export const IDENTITY_REVOCATION_MARKER_SKEW_SECONDS = 300;

// For a JWT that was verified earlier in the request and has expired since. Throws the same error
// jwt.verify throws, so the caller gets the response any other expired token gets.
export const assertJwtNotExpired = ({
  exp,
  nowSeconds = Math.floor(Date.now() / 1000)
}: {
  exp?: number;
  nowSeconds?: number;
}): void => {
  if (typeof exp === "number" && nowSeconds >= exp) {
    throw new jwt.TokenExpiredError("jwt expired", new Date(exp * 1000));
  }
};

// The uses-remaining counter is read after the JWT is verified, so it has to outlive the JWT by
// enough to cover a request in flight. A counter that vanishes mid-request reads as lost, and a lost
// counter is reseeded with a fresh budget.
export const computeUsesRemainingTtl = (jwtTtlSeconds: number): number =>
  jwtTtlSeconds + IDENTITY_REVOCATION_MARKER_SKEW_SECONDS;

// A reseed rebuilds the one counter that every JWT for the token id shares (renewal keeps the id), so
// it has to last until the latest of them could still be presented, not just the one in hand:
//   - the presented JWT authenticates until its exp, or, for a legacy JWT with no exp, until the end of
//     the legacy window (legacyEnforcedAt + ceiling). maxTTL does not bound that legacy window, it only
//     bounds renewal.
//   - a renewed JWT never outlives creationEpoch + maxTTL when there is one.
//   - nothing outlives now + ceiling, since every JWT is issued no later than now with at most the ceiling.
export const computeReseededUsesRemainingTtl = ({
  exp,
  accessTokenMaxTTL,
  creationEpoch,
  legacyEnforcedAt,
  nowSeconds = Math.floor(Date.now() / 1000)
}: {
  exp?: number;
  accessTokenMaxTTL: number;
  creationEpoch: number;
  legacyEnforcedAt: Date;
  nowSeconds?: number;
}): number => {
  const { MAX_MACHINE_IDENTITY_TOKEN_AGE: ceiling } = getConfig();
  const presentedJwtDeadline = typeof exp === "number" ? exp : Math.floor(legacyEnforcedAt.getTime() / 1000) + ceiling;
  const renewedJwtDeadline = accessTokenMaxTTL > 0 ? creationEpoch + accessTokenMaxTTL : nowSeconds + ceiling;
  const latest = Math.min(Math.max(presentedJwtDeadline, renewedJwtDeadline) - nowSeconds, ceiling);
  return computeUsesRemainingTtl(Math.max(latest, 1));
};

// Longest lifetime (seconds) a single token can be handed out with the
// requested lifetime, but never above the configured maximum. Periodic tokens
// use their period as the lifetime.
export const computeSingleIssuanceTtlCap = ({
  requestedTTL,
  accessTokenPeriod
}: {
  requestedTTL: number;
  accessTokenPeriod: number;
}): number => {
  const { MAX_MACHINE_IDENTITY_TOKEN_AGE: ceiling } = getConfig();
  const effectiveRequested = accessTokenPeriod > 0 ? accessTokenPeriod : requestedTTL;
  if (effectiveRequested > 0) {
    return Math.min(effectiveRequested, ceiling);
  }
  return ceiling;
};

// Latest time an old-style token (one with no built-in expiry) could still be
// accepted. Used as the fallback record expiry when the token carries no expiry.
const computeLegacyMarkerUpperSeconds = ({
  accessTokenMaxTTL,
  creationEpoch,
  nowSeconds
}: {
  accessTokenMaxTTL: number;
  creationEpoch: number;
  nowSeconds: number;
}): number => {
  const { MAX_MACHINE_IDENTITY_TOKEN_AGE: ceiling } = getConfig();
  return accessTokenMaxTTL > 0 ? creationEpoch + accessTokenMaxTTL : nowSeconds + ceiling;
};

// When a token revokes itself, decide how long to keep its revocation record.
// Keep it until just after the token would have expired on its own, plus one
// extra lifetime to catch a renewal that slips in during replica lag, plus the
// skew buffer. If the token has no expiry, fall back to the old-style
// latest-valid time.
export const computePerTokenMarkerExpiry = ({
  exp,
  requestedTTL,
  accessTokenMaxTTL,
  accessTokenPeriod,
  creationEpoch,
  nowSeconds = Math.floor(Date.now() / 1000)
}: {
  exp?: number;
  requestedTTL: number;
  accessTokenMaxTTL: number;
  accessTokenPeriod: number;
  creationEpoch: number;
  nowSeconds?: number;
}): Date => {
  const legacyUpperSeconds = computeLegacyMarkerUpperSeconds({ accessTokenMaxTTL, creationEpoch, nowSeconds });

  if (typeof exp !== "number") {
    return new Date(legacyUpperSeconds * 1000);
  }

  const singleIssuanceTtlCap = computeSingleIssuanceTtlCap({ requestedTTL, accessTokenPeriod });
  const tightenedSeconds = Math.min(exp + singleIssuanceTtlCap, legacyUpperSeconds);
  return new Date((tightenedSeconds + IDENTITY_REVOCATION_MARKER_SKEW_SECONDS) * 1000);
};

// Same idea, but for an admin revoking a token by id with no token in hand.
// Since we can't read the token's own expiry, keep the record for one full
// token lifetime from now, capped at the token's overall lifetime limit, plus
// the skew buffer. The stored token lifetime never changes, so it safely covers
// any future renewal.
export const computeTokenAuthRevokeMarkerExpiry = ({
  accessTokenTTL,
  accessTokenMaxTTL,
  accessTokenPeriod,
  createdAtMs,
  nowSeconds = Math.floor(Date.now() / 1000)
}: {
  accessTokenTTL: number;
  accessTokenMaxTTL: number;
  accessTokenPeriod: number;
  createdAtMs: number;
  nowSeconds?: number;
}): Date => {
  const createdAtSeconds = Math.floor(createdAtMs / 1000);
  const singleIssuanceTtlCap = computeSingleIssuanceTtlCap({ requestedTTL: accessTokenTTL, accessTokenPeriod });
  const nowPlusCap = nowSeconds + singleIssuanceTtlCap;
  const tightenedSeconds =
    accessTokenMaxTTL > 0 ? Math.min(createdAtSeconds + accessTokenMaxTTL, nowPlusCap) : nowPlusCap;
  return new Date((tightenedSeconds + IDENTITY_REVOCATION_MARKER_SKEW_SECONDS) * 1000);
};

export const computeRevocationVerdictFingerprint = ({
  tokenId,
  issuedAtMs,
  clientSecretId,
  authMethod
}: {
  tokenId: string;
  issuedAtMs: number;
  clientSecretId?: string;
  authMethod?: string;
}): string => generateCacheKeyFromData([tokenId, issuedAtMs, clientSecretId ?? "", authMethod ?? ""]);

// Checks a token against its revocation records and returns why it's blocked,
// or null if it's still valid. Has no side effects, so the cached path and the
// direct-database path always agree.
export const evaluateRevocationMarkers = ({
  markers,
  tokenId,
  identityId,
  issuedAtMs,
  clientSecretId,
  authMethod,
  orgId
}: {
  markers: TRevocationMarker[];
  tokenId: string;
  identityId: string;
  issuedAtMs: number;
  clientSecretId?: string;
  authMethod?: string;
  orgId?: string;
}): TRevocationDenyReason | null => {
  for (const revocation of markers) {
    // A record with no scope either targets this exact token, or (when the whole
    // identity was revoked) blocks every token issued before the revocation.
    if (revocation.scope === null || revocation.scope === undefined) {
      if (revocation.id === tokenId) {
        return "token";
      }
      if (revocation.id === identityId) {
        const revokedAtMs = (revocation.revokedAt ?? revocation.createdAt).getTime();
        if (issuedAtMs < revokedAtMs) {
          return "identity";
        }
      }
    } else {
      // A scoped record blocks every token issued before the revocation whose
      // client secret, login method, or org membership matches the scope.
      const revokedAtMs = (revocation.revokedAt ?? revocation.createdAt).getTime();
      if (issuedAtMs < revokedAtMs) {
        if (clientSecretId && revocation.scope === clientSecretId) {
          return "client-secret";
        }
        if (authMethod && revocation.scope === authMethod) {
          return "auth-method";
        }
        if (orgId && revocation.scope === orgId) {
          return "org-membership";
        }
      }
    }
  }
  return null;
};

// Membership-derived denies are reversible (the identity can be re-added to the
// org, reactivated, or regain access through a group)
export const isMembershipDenyReason = (reason: TRevocationDenyReason): boolean =>
  reason === "org-membership" || reason === "org-membership-inactive";

// Denies that end without a new token being issued: restoring the membership or enabling the identity
// lets the same token work again, so their cached verdicts are only trusted while the version matches.
export const isReversibleDenyReason = (reason: TRevocationDenyReason): boolean =>
  isMembershipDenyReason(reason) || reason === "identity-disabled";

const IDENTITY_DISABLED_MESSAGE = "this machine identity is disabled. Ask an admin to enable it.";

export const assertIdentityIsNotDisabled = (identity: {
  id: string;
  name: string;
  orgId: string;
  isDisabled: boolean;
}) => {
  if (!identity.isDisabled) return;
  throw new UnauthorizedError({
    message: `Failed to authenticate: ${IDENTITY_DISABLED_MESSAGE}`,
    detail: {
      reasonCode: "identity_disabled",
      identityId: identity.id,
      orgId: identity.orgId,
      identityName: identity.name
    }
  });
};

export const revocationDenyReasonToMessage = (
  reason: TRevocationDenyReason,
  messagePrefix: "Failed to authorize" | "Cannot renew"
): string => {
  switch (reason) {
    case "token":
      return `${messagePrefix}: token has been revoked`;
    case "identity":
      return `${messagePrefix}: identity tokens have been revoked`;
    case "client-secret":
      return `${messagePrefix}: client secret has been revoked`;
    case "org-membership":
      return `${messagePrefix}: Identity is not a member of the organization`;
    case "org-membership-inactive":
      return `${messagePrefix}: Identity organization membership is inactive`;
    case "identity-disabled":
      return `${messagePrefix}: ${IDENTITY_DISABLED_MESSAGE}`;
    case "auth-method":
    default:
      return `${messagePrefix}: auth method has been revoked`;
  }
};

export const signIdentityAccessToken = (input: TSignIdentityAccessTokenInput): TSignIdentityAccessTokenOutput => {
  const appCfg = getConfig();
  const jti = input.identityAccessTokenId;

  const payload: TIdentityAccessTokenJwtPayload = {
    identityId: input.identityId,
    identityName: input.identityName,
    authMethod: input.authMethod,
    orgId: input.orgId,
    rootOrgId: input.rootOrgId,
    parentOrgId: input.parentOrgId,
    clientSecretId: input.clientSecretId,
    identityAccessTokenId: input.identityAccessTokenId,
    ipRestrictionEnabled: input.ipRestrictionEnabled,
    accessTokenTTL: input.accessTokenTTL,
    accessTokenMaxTTL: input.accessTokenMaxTTL,
    accessTokenPeriod: input.accessTokenPeriod,
    creationEpoch: input.creationEpoch,
    authTokenType: AuthTokenType.IDENTITY_ACCESS_TOKEN,
    identityAuth: input.identityAuth ?? {}
  };

  if (input.numUsesLimit > 0) {
    payload.numUsesLimit = input.numUsesLimit;
  }

  if (input.cnf) {
    payload.cnf = input.cnf;
  }

  const accessToken = crypto.jwt().sign(payload, appCfg.AUTH_SECRET, {
    jwtid: jti,
    expiresIn: input.ttlSeconds
  });

  return { accessToken, jti, expiresIn: input.ttlSeconds };
};

export const computeCertificateThumbprint = (certificateDer: Buffer): string =>
  crypto.nativeCrypto.createHash("sha256").update(certificateDer).digest("base64url");

const parsePresentedLeafCertificate = (clientCertificate: string): Buffer | null => {
  try {
    const [leaf] = extractX509CertFromChain(decodeURIComponent(clientCertificate));
    return new crypto.nativeCrypto.X509Certificate(leaf).raw;
  } catch {
    return null;
  }
};

export const assertCertificateBinding = ({
  cnf,
  clientCertificate,
  messagePrefix
}: {
  cnf?: TCertificateConfirmation;
  clientCertificate?: string;
  messagePrefix: "Failed to authorize" | "Cannot renew";
}) => {
  if (!cnf) return;

  if (!clientCertificate) {
    throw new UnauthorizedError({
      message: `${messagePrefix}: access token is bound to a client certificate, but no client certificate was presented. Send every request through the TLS-terminating proxy with the same client certificate used to log in`
    });
  }

  const leafDer = parsePresentedLeafCertificate(clientCertificate);
  if (!leafDer) {
    throw new UnauthorizedError({
      message: `${messagePrefix}: the client certificate header could not be read. The TLS-terminating proxy must forward the certificate chain URL-encoded or in RFC 9440 form`
    });
  }

  const presented = Buffer.from(computeCertificateThumbprint(leafDer));
  const expected = Buffer.from(cnf[CERTIFICATE_THUMBPRINT_CLAIM] ?? "");
  if (presented.length !== expected.length || !crypto.nativeCrypto.timingSafeEqual(presented, expected)) {
    throw new UnauthorizedError({
      message: `${messagePrefix}: the presented client certificate does not match the certificate the access token is bound to`
    });
  }
};

const RFC9440_BYTE_SEQUENCE = /^:([A-Za-z0-9+/]+={0,2}):$/;

const rfc9440ItemToPem = (item: string): string | null => {
  const base64 = RFC9440_BYTE_SEQUENCE.exec(item.trim())?.[1];
  const lines = base64?.match(/.{1,64}/g);
  if (!lines) return null;
  return `-----BEGIN CERTIFICATE-----\n${lines.join("\n")}\n-----END CERTIFICATE-----`;
};

// Cloudflare forwards RFC 9440 (leaf in one header, intermediates in another) where nginx and AWS ALB
// send a URL-encoded PEM chain. A malformed RFC 9440 value is returned unchanged so it fails like any
// unreadable certificate.
export const readClientCertificateHeader = (headers: IncomingHttpHeaders): string | undefined => {
  const {
    IDENTITY_TLS_CERT_AUTH_CLIENT_CERTIFICATE_HEADER_KEY: leafHeaderKey,
    IDENTITY_TLS_CERT_AUTH_CLIENT_CERTIFICATE_CHAIN_HEADER_KEY: chainHeaderKey
  } = getConfig();

  const leaf = leafHeaderKey ? headers[leafHeaderKey.toLowerCase()] : undefined;
  if (typeof leaf !== "string") return undefined;
  if (!leaf.startsWith(":")) return leaf;

  const chain = chainHeaderKey ? headers[chainHeaderKey.toLowerCase()] : undefined;
  const items = [leaf, ...(typeof chain === "string" && chain.trim() ? chain.split(",") : [])];
  const pems = items.map(rfc9440ItemToPem);
  if (pems.some((pem) => pem === null)) return leaf;
  return pems.join("\n");
};
