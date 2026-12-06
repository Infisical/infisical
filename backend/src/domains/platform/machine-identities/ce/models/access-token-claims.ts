import jwt from "jsonwebtoken";

import { IdentityAuthMethod } from "@app/db/schemas";
import { AuthenticationRefusedError, RuleViolationError } from "@app/domains/lib/errors";
import { AuthTokenType } from "@app/lib/auth/actor-types";
import { extractX509CertFromChain } from "@app/lib/certificates/extract-certificate";
import { crypto } from "@app/lib/crypto";

import { AccessToken } from "./access-token";
import { AccessTokenPolicy } from "./access-token-policy";
import { TRevocationCheckedToken, TRevocationDenyMessagePrefix } from "./revocation-marker";

export const CERTIFICATE_THUMBPRINT_CLAIM = "x5t#S256";

export type TCertificateConfirmation = {
  [CERTIFICATE_THUMBPRINT_CLAIM]: string;
};

export type TOidcAuthDetails = {
  claims: Record<string, string>;
};

export type TAWSAuthDetails = {
  accountId: string;
  arn: string;
  userId: string;
  // Derived from the ARN.
  partition: string;
  service: string;
  resourceType: string;
  resourceName: string;
};

export type TKubernetesAuthDetails = {
  namespace: string;
  name: string;
};

// The claims an identity access token JWT carries. accessTokenTTL, accessTokenMaxTTL and accessTokenPeriod are copied
// into every renewed JWT so a renewal can recompute its caps without a token row, which only Token Auth writes.
export type TIdentityAccessTokenJwtPayload = {
  jti?: string;
  iat?: number;
  exp?: number;
  identityId: string;
  identityName?: string;
  authMethod?: IdentityAuthMethod;
  orgId?: string;
  rootOrgId?: string;
  parentOrgId?: string;
  numUsesLimit?: number;
  ipRestrictionEnabled?: boolean;
  clientSecretId: string;
  identityAccessTokenId: string;
  authTokenType: string;
  accessTokenTTL?: number;
  accessTokenMaxTTL?: number;
  accessTokenPeriod?: number;
  creationEpoch?: number;
  identityAuth: {
    oidc?: TOidcAuthDetails;
    kubernetes?: TKubernetesAuthDetails;
    aws?: TAWSAuthDetails;
  };
  cnf?: TCertificateConfirmation;
};

// Claims every accepted JWT carries. Tokens signed before JWTs had a jti always carried identityAccessTokenId, so that
// is the token id across both formats.
export type TCoreTokenClaims = TIdentityAccessTokenJwtPayload & {
  iat: number;
  identityId: string;
  identityAccessTokenId: string;
};

// A JWT signed with every claim it needs to authenticate and renew without reading Postgres.
export type TRenewableClaims = TCoreTokenClaims & {
  jti: string;
  authMethod: IdentityAuthMethod;
  orgId: string;
  rootOrgId: string;
  parentOrgId: string;
  accessTokenTTL: number;
  accessTokenMaxTTL: number;
  accessTokenPeriod: number;
  creationEpoch: number;
};

export type TAccessTokenClaimsRecord = {
  // The JWT jti; tokens signed before JWTs carried one fall back to identityAccessTokenId.
  tokenId: string;
  identityAccessTokenId: string;
  identityId: string;
  identityName: string;
  authMethod: IdentityAuthMethod;
  orgId: string;
  rootOrgId: string;
  parentOrgId: string;
  clientSecretId: string;
  numUsesLimit: number;
  ipRestrictionEnabled: boolean;
  // The configured TTL, not the capped one the JWT expires by, so a renewal re-applies the caps.
  accessTokenTTL: number;
  accessTokenMaxTTL: number;
  accessTokenPeriod: number;
  // Anchors the max TTL across renewals; iat is restamped on every renewal and cannot.
  creationEpoch: number;
  identityAuth: TIdentityAccessTokenJwtPayload["identityAuth"];
  cnf: TCertificateConfirmation | null;
  // Null for claims not signed yet.
  issuedAtSeconds: number | null;
  // Null for claims not signed yet and for tokens signed without an exp.
  expiresAtSeconds: number | null;
};

// The legacy token row and its scope org, for a token signed before JWTs carried every claim.
export type TLegacyTokenSource = {
  token: AccessToken;
  identityName: string | null;
  scopeOrgId: string;
  rootOrgId: string;
  parentOrgId: string;
};

// Kept past a JWT's own expiry so the uses counter outlives a request in flight: a counter that vanishes mid-request
// reads as lost, and a lost counter is reseeded with a fresh budget.
const USES_COUNTER_GRACE_SECONDS = 300;

const INVALID_CLAIMS_MESSAGE = "Invalid identity access token claims, please re-authenticate";
const MAX_AGE_MESSAGE = "Identity access token exceeded max age, please re-authenticate";

const parsePresentedLeafCertificate = (clientCertificate: string): Buffer | null => {
  try {
    const [leaf] = extractX509CertFromChain(decodeURIComponent(clientCertificate));
    return new crypto.nativeCrypto.X509Certificate(leaf).raw;
  } catch {
    return null;
  }
};

// What an identity access token JWT carries, signed or presented. Immutable.
export class AccessTokenClaims {
  private constructor(
    private readonly jti: string,
    private readonly accessTokenId: string,
    private readonly claimsIdentityId: string,
    private readonly claimsIdentityName: string,
    private readonly claimsAuthMethod: IdentityAuthMethod,
    private readonly claimsOrgId: string,
    private readonly claimsRootOrgId: string,
    private readonly claimsParentOrgId: string,
    private readonly claimsClientSecretId: string,
    private readonly usesLimit: number,
    private readonly isIpRestricted: boolean,
    private readonly ttl: number,
    private readonly maxTtl: number,
    private readonly period: number,
    private readonly createdAtEpoch: number,
    private readonly authInfo: TIdentityAccessTokenJwtPayload["identityAuth"],
    private readonly confirmation: TCertificateConfirmation | null,
    private readonly issuedAt: number | null,
    private readonly expiresAt: number | null
  ) {}

  static restore(record: TAccessTokenClaimsRecord): AccessTokenClaims {
    return new AccessTokenClaims(
      record.tokenId,
      record.identityAccessTokenId,
      record.identityId,
      record.identityName,
      record.authMethod,
      record.orgId,
      record.rootOrgId,
      record.parentOrgId,
      record.clientSecretId,
      record.numUsesLimit,
      record.ipRestrictionEnabled,
      record.accessTokenTTL,
      record.accessTokenMaxTTL,
      record.accessTokenPeriod,
      record.creationEpoch,
      record.identityAuth ?? {},
      record.cnf ?? null,
      record.issuedAtSeconds,
      record.expiresAtSeconds
    );
  }

  // The claims of a token being issued: the policy's configured TTLs, the token's id and creation time.
  static forIssue({
    token,
    policy,
    identityName,
    orgId,
    rootOrgId,
    parentOrgId,
    identityAuth,
    cnf
  }: {
    token: AccessToken;
    policy: AccessTokenPolicy;
    identityName: string;
    orgId: string;
    rootOrgId: string;
    parentOrgId: string;
    identityAuth?: TIdentityAccessTokenJwtPayload["identityAuth"];
    cnf?: TCertificateConfirmation;
  }): AccessTokenClaims {
    const { requestedTTL, requestedMaxTTL } = policy.requestedTtls();
    return AccessTokenClaims.restore({
      tokenId: token.id,
      identityAccessTokenId: token.id,
      identityId: token.identityId,
      identityName,
      authMethod: token.authMethod,
      orgId,
      rootOrgId,
      parentOrgId,
      clientSecretId: token.identityUAClientSecretId ?? "",
      numUsesLimit: token.accessTokenNumUsesLimit,
      ipRestrictionEnabled: policy.restrictsIps(),
      accessTokenTTL: requestedTTL,
      accessTokenMaxTTL: requestedMaxTTL,
      accessTokenPeriod: token.accessTokenPeriod,
      creationEpoch: Math.floor(token.createdAt.getTime() / 1000),
      identityAuth: identityAuth ?? {},
      cnf: cnf ?? null,
      issuedAtSeconds: null,
      expiresAtSeconds: null
    });
  }

  // Refuses a token of another kind (a user or gateway JWT signed with the same secret).
  static assertIdentityAccessToken(payload: { authTokenType?: string }): void {
    if (payload.authTokenType !== AuthTokenType.IDENTITY_ACCESS_TOKEN) {
      throw new RuleViolationError({ message: "Token is not an identity access token" });
    }
  }

  // Every accepted JWT, legacy or not, carries iat, identityId and identityAccessTokenId.
  static assertCoreClaims(payload: TIdentityAccessTokenJwtPayload): TCoreTokenClaims {
    if (typeof payload.iat !== "number" || !payload.identityId || !payload.identityAccessTokenId) {
      throw new AuthenticationRefusedError({ message: INVALID_CLAIMS_MESSAGE });
    }
    return payload as TCoreTokenClaims;
  }

  // A token signed since JWTs carry every claim needs no row to renew or authenticate.
  static hasFullClaims(payload: TCoreTokenClaims): payload is TRenewableClaims {
    return (
      Boolean(payload.jti) &&
      Boolean(payload.orgId) &&
      Boolean(payload.rootOrgId) &&
      Boolean(payload.parentOrgId) &&
      Boolean(payload.authMethod) &&
      typeof payload.accessTokenTTL === "number" &&
      typeof payload.accessTokenMaxTTL === "number" &&
      typeof payload.accessTokenPeriod === "number" &&
      typeof payload.creationEpoch === "number"
    );
  }

  static fromFullClaims(payload: TRenewableClaims): AccessTokenClaims {
    return AccessTokenClaims.restore({
      tokenId: payload.jti,
      identityAccessTokenId: payload.identityAccessTokenId,
      identityId: payload.identityId,
      identityName: payload.identityName ?? "",
      authMethod: payload.authMethod,
      orgId: payload.orgId,
      rootOrgId: payload.rootOrgId,
      parentOrgId: payload.parentOrgId,
      clientSecretId: payload.clientSecretId,
      numUsesLimit: payload.numUsesLimit ?? 0,
      ipRestrictionEnabled: Boolean(payload.ipRestrictionEnabled),
      accessTokenTTL: payload.accessTokenTTL,
      accessTokenMaxTTL: payload.accessTokenMaxTTL,
      accessTokenPeriod: payload.accessTokenPeriod,
      creationEpoch: payload.creationEpoch,
      identityAuth: payload.identityAuth,
      cnf: payload.cnf ?? null,
      issuedAtSeconds: payload.iat,
      expiresAtSeconds: payload.exp ?? null
    });
  }

  // The token's own claims win over its row; the row anchors the max TTL on its creation, so the old lifetime carries
  // over without a free extension.
  static fromLegacyToken(payload: TCoreTokenClaims, source: TLegacyTokenSource): AccessTokenClaims {
    const { token } = source;
    return AccessTokenClaims.restore({
      tokenId: payload.jti ?? payload.identityAccessTokenId,
      identityAccessTokenId: payload.identityAccessTokenId,
      identityId: payload.identityId,
      identityName: source.identityName ?? payload.identityName ?? "",
      authMethod: token.authMethod,
      orgId: payload.orgId || source.scopeOrgId,
      rootOrgId: payload.rootOrgId ?? source.rootOrgId,
      parentOrgId: payload.parentOrgId ?? source.parentOrgId,
      clientSecretId: payload.clientSecretId ?? "",
      numUsesLimit: payload.numUsesLimit ?? token.accessTokenNumUsesLimit,
      ipRestrictionEnabled: Boolean(payload.ipRestrictionEnabled),
      accessTokenTTL: token.accessTokenTTL,
      accessTokenMaxTTL: token.accessTokenMaxTTL,
      accessTokenPeriod: token.accessTokenPeriod,
      creationEpoch: Math.floor(token.createdAt.getTime() / 1000),
      identityAuth: payload.identityAuth,
      cnf: payload.cnf ?? null,
      issuedAtSeconds: payload.iat,
      expiresAtSeconds: payload.exp ?? null
    });
  }

  // The lifetime of one JWT: the soonest of the configured TTL (0 is uncapped), what is left of the max TTL since
  // creation (0 is uncapped), and the ceiling every JWT is held to. At or below 0 the max TTL is spent.
  static cappedTtl({
    requestedTTL,
    maxTTL,
    creationEpoch,
    nowSeconds,
    ceilingSeconds
  }: {
    requestedTTL: number;
    maxTTL: number;
    creationEpoch: number;
    nowSeconds: number;
    ceilingSeconds: number;
  }): number {
    const requestedCap = requestedTTL > 0 ? requestedTTL : Infinity;
    const remainingBudget = maxTTL > 0 ? creationEpoch + maxTTL - nowSeconds : Infinity;
    return Math.min(requestedCap, remainingBudget, ceilingSeconds);
  }

  // How long a fresh uses counter lives for a JWT that expires in jwtTtlSeconds.
  static usesCounterTtl(jwtTtlSeconds: number): number {
    return jwtTtlSeconds + USES_COUNTER_GRACE_SECONDS;
  }

  // The x5t#S256 confirmation that binds a token to the certificate it logged in with.
  static certificateConfirmation(certificateDer: Buffer): TCertificateConfirmation {
    return {
      [CERTIFICATE_THUMBPRINT_CLAIM]: crypto.nativeCrypto
        .createHash("sha256")
        .update(certificateDer)
        .digest("base64url")
    };
  }

  // A token bound to a certificate is refused unless the request presents that certificate.
  static assertCertificateBinding({
    cnf,
    clientCertificate,
    messagePrefix
  }: {
    cnf?: TCertificateConfirmation | null;
    clientCertificate?: string;
    messagePrefix: TRevocationDenyMessagePrefix;
  }): void {
    if (!cnf) return;

    if (!clientCertificate) {
      throw new AuthenticationRefusedError({
        message: `${messagePrefix}: access token is bound to a client certificate, but no client certificate was presented. Send every request through the TLS-terminating proxy with the same client certificate used to log in`
      });
    }

    const leafDer = parsePresentedLeafCertificate(clientCertificate);
    if (!leafDer) {
      throw new AuthenticationRefusedError({
        message: `${messagePrefix}: the client certificate header could not be read. The TLS-terminating proxy must forward the certificate chain URL-encoded or in RFC 9440 form`
      });
    }

    const presented = Buffer.from(AccessTokenClaims.certificateConfirmation(leafDer)[CERTIFICATE_THUMBPRINT_CLAIM]);
    const expected = Buffer.from(cnf[CERTIFICATE_THUMBPRINT_CLAIM] ?? "");
    if (presented.length !== expected.length || !crypto.nativeCrypto.timingSafeEqual(presented, expected)) {
      throw new AuthenticationRefusedError({
        message: `${messagePrefix}: the presented client certificate does not match the certificate the access token is bound to`
      });
    }
  }

  // Tokens signed without an exp start their max age at the enforcement date, which gave their holders a window.
  static assertWithinLegacyMaxAge({
    exp,
    enforcedAt,
    maxAgeSeconds,
    nowMs = Date.now()
  }: {
    exp?: number;
    enforcedAt: Date;
    maxAgeSeconds: number;
    nowMs?: number;
  }): void {
    if (typeof exp !== "number" && nowMs > enforcedAt.getTime() + maxAgeSeconds * 1000) {
      throw new AuthenticationRefusedError({ message: MAX_AGE_MESSAGE });
    }
  }

  get tokenId(): string {
    return this.jti;
  }

  get identityAccessTokenId(): string {
    return this.accessTokenId;
  }

  get identityId(): string {
    return this.claimsIdentityId;
  }

  get identityName(): string {
    return this.claimsIdentityName;
  }

  get authMethod(): IdentityAuthMethod {
    return this.claimsAuthMethod;
  }

  get orgId(): string {
    return this.claimsOrgId;
  }

  get rootOrgId(): string {
    return this.claimsRootOrgId;
  }

  get parentOrgId(): string {
    return this.claimsParentOrgId;
  }

  get numUsesLimit(): number {
    return this.usesLimit;
  }

  get accessTokenMaxTTL(): number {
    return this.maxTtl;
  }

  get identityAuth(): TIdentityAccessTokenJwtPayload["identityAuth"] {
    return this.authInfo;
  }

  hasUsesLimit(): boolean {
    return this.usesLimit > 0;
  }

  // What the revocation markers are matched against.
  revocationCheck(): TRevocationCheckedToken {
    return {
      tokenId: this.jti,
      identityId: this.claimsIdentityId,
      issuedAtMs: (this.issuedAt ?? 0) * 1000,
      clientSecretId: this.claimsClientSecretId,
      authMethod: this.claimsAuthMethod,
      orgId: this.claimsOrgId
    };
  }

  // A JWT verified earlier in the request may have expired since; it gets the error any other expired JWT gets.
  assertNotExpired(nowSeconds: number = Math.floor(Date.now() / 1000)): void {
    if (this.expiresAt !== null && nowSeconds >= this.expiresAt) {
      throw new jwt.TokenExpiredError("jwt expired", new Date(this.expiresAt * 1000));
    }
  }

  // The lifetime of a JWT signed now with these claims.
  ttlAt({ nowSeconds, ceilingSeconds }: { nowSeconds: number; ceilingSeconds: number }): number {
    const periodic = this.period > 0;
    return AccessTokenClaims.cappedTtl({
      requestedTTL: periodic ? this.period : this.ttl,
      maxTTL: periodic ? 0 : this.maxTtl,
      creationEpoch: this.createdAtEpoch,
      nowSeconds,
      ceilingSeconds
    });
  }

  // A reseeded counter is shared by every JWT of the token id, so it lasts until the latest of them could be
  // presented: this JWT until its exp (or the end of the legacy window), a renewed one until the max TTL from
  // creation, and nothing past now plus the ceiling.
  reseededUsesCounterTtl({
    legacyEnforcedAt,
    ceilingSeconds,
    nowSeconds = Math.floor(Date.now() / 1000)
  }: {
    legacyEnforcedAt: Date;
    ceilingSeconds: number;
    nowSeconds?: number;
  }): number {
    const presentedJwtDeadline =
      this.expiresAt !== null ? this.expiresAt : Math.floor(legacyEnforcedAt.getTime() / 1000) + ceilingSeconds;
    const renewedJwtDeadline = this.maxTtl > 0 ? this.createdAtEpoch + this.maxTtl : nowSeconds + ceilingSeconds;
    const latest = Math.min(Math.max(presentedJwtDeadline, renewedJwtDeadline) - nowSeconds, ceilingSeconds);
    return AccessTokenClaims.usesCounterTtl(Math.max(latest, 1));
  }

  // When a token revokes itself, its marker lasts until just after the token would expire on its own, plus one
  // issuance for a renewal that slips in during replica lag. A token with no exp falls back to its legacy deadline.
  revocationMarkerExpiry({
    ceilingSeconds,
    nowSeconds = Math.floor(Date.now() / 1000)
  }: {
    ceilingSeconds: number;
    nowSeconds?: number;
  }): Date {
    const legacyUpperSeconds = this.maxTtl > 0 ? this.createdAtEpoch + this.maxTtl : nowSeconds + ceilingSeconds;
    if (this.expiresAt === null) return new Date(legacyUpperSeconds * 1000);

    const singleIssuanceTtlCap = AccessToken.singleIssuanceTtlCap({
      requestedTTL: this.ttl,
      accessTokenPeriod: this.period,
      ceilingSeconds
    });
    return AccessToken.revocationMarkerExpiryAt(Math.min(this.expiresAt + singleIssuanceTtlCap, legacyUpperSeconds));
  }

  // The payload to sign. The id rides along as jwtid, the lifetime as expiresIn.
  toJwtPayload(): TIdentityAccessTokenJwtPayload {
    const payload: TIdentityAccessTokenJwtPayload = {
      identityId: this.claimsIdentityId,
      identityName: this.claimsIdentityName,
      authMethod: this.claimsAuthMethod,
      orgId: this.claimsOrgId,
      rootOrgId: this.claimsRootOrgId,
      parentOrgId: this.claimsParentOrgId,
      clientSecretId: this.claimsClientSecretId,
      identityAccessTokenId: this.accessTokenId,
      ipRestrictionEnabled: this.isIpRestricted,
      accessTokenTTL: this.ttl,
      accessTokenMaxTTL: this.maxTtl,
      accessTokenPeriod: this.period,
      creationEpoch: this.createdAtEpoch,
      authTokenType: AuthTokenType.IDENTITY_ACCESS_TOKEN,
      identityAuth: this.authInfo
    };
    if (this.usesLimit > 0) payload.numUsesLimit = this.usesLimit;
    if (this.confirmation) payload.cnf = this.confirmation;
    return payload;
  }

  toJSON(): TAccessTokenClaimsRecord {
    return {
      tokenId: this.jti,
      identityAccessTokenId: this.accessTokenId,
      identityId: this.claimsIdentityId,
      identityName: this.claimsIdentityName,
      authMethod: this.claimsAuthMethod,
      orgId: this.claimsOrgId,
      rootOrgId: this.claimsRootOrgId,
      parentOrgId: this.claimsParentOrgId,
      clientSecretId: this.claimsClientSecretId,
      numUsesLimit: this.usesLimit,
      ipRestrictionEnabled: this.isIpRestricted,
      accessTokenTTL: this.ttl,
      accessTokenMaxTTL: this.maxTtl,
      accessTokenPeriod: this.period,
      creationEpoch: this.createdAtEpoch,
      identityAuth: this.authInfo,
      cnf: this.confirmation,
      issuedAtSeconds: this.issuedAt,
      expiresAtSeconds: this.expiresAt
    };
  }
}
