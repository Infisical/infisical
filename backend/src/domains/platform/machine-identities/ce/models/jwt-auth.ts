import picomatch from "picomatch";

import { getValueByDot } from "@app/lib/template/dot-access";

import { AccessTokenPolicy } from "./access-token-policy";
import { newAuthMethodConfigRecord, policyOf, TAuthMethodConfigRecord } from "./auth-method-config";
import { splitCommaSeparatedPolicyValues } from "./policy-values";

// Frozen: the values the identity_jwt_auths.configurationType column holds.
export enum JwtConfigurationType {
  JWKS = "jwks",
  STATIC = "static"
}

export type TJwtAuthRecord = TAuthMethodConfigRecord & {
  configurationType: string;
  jwksUrl: string;
  // Both under the identity's org data key; the public keys are one comma separated PEM list.
  encryptedJwksCaCert: Buffer;
  encryptedPublicKeys: Buffer;
  boundIssuer: string;
  // Comma separated globs; empty does not restrict.
  boundAudiences: string;
  // Claim path to comma separated globs.
  boundClaims: Record<string, string>;
  boundSubject: string;
};

export type TJwtAuthSettings = Omit<TJwtAuthRecord, keyof TAuthMethodConfigRecord>;

export type TJwtTokenClaims = Record<string, string | boolean | number>;

// Why a verified token may not log in. forbidden refusals are the frozen 403s that carry no detail and are not
// audited; the rest are 401s with a frozen reasonCode (THROW-SITES.md).
export type TJwtClaimsRefusal =
  | { forbidden: true; message: string }
  | { forbidden: false; message: string; reasonCode: string };

export const doesFieldValueMatchJwtPolicy = (fieldValue: string | boolean | number, policyValue: string) => {
  if (typeof fieldValue === "boolean") {
    return fieldValue === (policyValue === "true");
  }

  if (typeof fieldValue === "number") {
    return fieldValue === parseInt(policyValue, 10);
  }

  return policyValue === fieldValue || picomatch.isMatch(fieldValue, policyValue, { bash: true });
};

// Buffers come back from structuredClone as plain Uint8Arrays.
const toBuffer = (value: Uint8Array) => (Buffer.isBuffer(value) ? value : Buffer.from(value));

// An identity's JWT Auth config: where its tokens' signing keys come from and which claims they must carry.
export class JwtAuth {
  private constructor(private record: TJwtAuthRecord) {}

  static create(
    { identityId, policy, ...settings }: TJwtAuthSettings & { identityId: string; policy: AccessTokenPolicy },
    now: Date = new Date()
  ): JwtAuth {
    return new JwtAuth({ ...newAuthMethodConfigRecord(identityId, policy, now), ...settings });
  }

  static restore(record: TJwtAuthRecord): JwtAuth {
    return new JwtAuth({
      ...record,
      encryptedJwksCaCert: toBuffer(record.encryptedJwksCaCert),
      encryptedPublicKeys: toBuffer(record.encryptedPublicKeys),
      boundClaims: { ...(record.boundClaims ?? {}) },
      accessTokenTrustedIps: [...(record.accessTokenTrustedIps ?? [])]
    });
  }

  get id(): string {
    return this.record.id;
  }

  get identityId(): string {
    return this.record.identityId;
  }

  get policy(): AccessTokenPolicy {
    return policyOf(this.record);
  }

  get isJwks(): boolean {
    return this.record.configurationType === JwtConfigurationType.JWKS;
  }

  get jwksUrl(): string {
    return this.record.jwksUrl;
  }

  get encryptedJwksCaCert(): Buffer {
    return this.record.encryptedJwksCaCert;
  }

  get encryptedPublicKeys(): Buffer {
    return this.record.encryptedPublicKeys;
  }

  // A setting left out keeps its value.
  update(settings: Partial<TJwtAuthSettings>, policy: AccessTokenPolicy): void {
    const changes = Object.fromEntries(Object.entries(settings).filter(([, value]) => value !== undefined));
    this.record = { ...this.record, ...changes, ...policy.toJSON() };
  }

  // In legacy order; null when the token may log in.
  findClaimsRefusal(tokenData: TJwtTokenClaims): TJwtClaimsRefusal | null {
    const { boundIssuer, boundSubject, boundAudiences, boundClaims } = this.record;
    if (boundIssuer && tokenData.iss !== boundIssuer) {
      return { forbidden: true, message: "Access denied: issuer mismatch" };
    }

    if (boundSubject) {
      if (!tokenData.sub) {
        return {
          forbidden: false,
          message: "Access denied: token has no subject field",
          reasonCode: "missing_subject"
        };
      }
      if (!doesFieldValueMatchJwtPolicy(tokenData.sub, boundSubject)) {
        return { forbidden: true, message: "Access denied: subject not allowed" };
      }
    }

    if (boundAudiences) {
      if (!tokenData.aud) {
        return {
          forbidden: false,
          message: "Access denied: token has no audience field",
          reasonCode: "missing_audience"
        };
      }
      const isAllowed = splitCommaSeparatedPolicyValues(boundAudiences).some((policyValue) =>
        doesFieldValueMatchJwtPolicy(tokenData.aud, policyValue)
      );
      if (!isAllowed) {
        return {
          forbidden: false,
          message: "Access denied: token audience not allowed",
          reasonCode: "audience_not_allowed"
        };
      }
    }

    for (const [claimKey, claimValue] of Object.entries(boundClaims ?? {})) {
      const value = getValueByDot(tokenData, claimKey) as string | boolean | number | undefined;
      if (!value) {
        return {
          forbidden: false,
          message: `Access denied: token has no ${claimKey} field`,
          reasonCode: "missing_claim"
        };
      }
      // A claim may hold one value or several.
      const isAllowed = splitCommaSeparatedPolicyValues(claimValue).some((claimEntry) =>
        doesFieldValueMatchJwtPolicy(value, claimEntry)
      );
      if (!isAllowed) {
        return {
          forbidden: false,
          message: `Access denied: claim mismatch for field ${claimKey}`,
          reasonCode: "claim_mismatch"
        };
      }
    }

    return null;
  }

  toJSON(): TJwtAuthRecord {
    return {
      ...this.record,
      boundClaims: { ...this.record.boundClaims },
      accessTokenTrustedIps: [...this.record.accessTokenTrustedIps]
    };
  }
}
