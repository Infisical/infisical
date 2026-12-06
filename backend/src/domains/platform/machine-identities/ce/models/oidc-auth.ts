import picomatch from "picomatch";

import { RuleViolationError } from "@app/domains/lib/errors";
import { getValueByDot } from "@app/lib/template/dot-access";

import { AccessTokenPolicy } from "./access-token-policy";
import { newAuthMethodConfigRecord, policyOf, TAuthMethodConfigRecord } from "./auth-method-config";
import { splitCommaSeparatedPolicyValues } from "./policy-values";

export type TOidcAuthRecord = TAuthMethodConfigRecord & {
  oidcDiscoveryUrl: string;
  // Under the identity's org data key. The retired encryptedCaCert, caCertIV and caCertTag columns are carried as read.
  encryptedCaCertificate?: Buffer | null;
  encryptedCaCert?: string | null;
  caCertIV?: string | null;
  caCertTag?: string | null;
  boundIssuer: string;
  // Comma separated globs; empty does not restrict.
  boundAudiences: string;
  // Claim path to comma separated globs.
  boundClaims: Record<string, string>;
  // Token metadata key to the claim path it is copied from.
  claimMetadataMapping?: Record<string, string> | null;
  boundSubject?: string | null;
  // The auth template the discovery URL, issuer, audiences and CA cert were copied from.
  templateId?: string | null;
};

export type TOidcAuthSettings = Omit<TOidcAuthRecord, keyof TAuthMethodConfigRecord>;

export type TOidcTokenClaims = Record<string, string>;

// Why a verified token may not log in. forbidden refusals are the frozen 403 that carries no detail and is not audited;
// the rest are 401s with a frozen reasonCode (THROW-SITES.md).
export type TOidcClaimsRefusal =
  | { forbidden: true; message: string }
  | { forbidden: false; message: string; reasonCode: string };

export const OIDC_TEMPLATE_BINDING_REQUIRED_MESSAGE =
  "When using an auth template, set a subject or at least one claim binding to restrict which workloads can authenticate as this identity.";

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

// Buffers come back from structuredClone as plain Uint8Arrays.
const toBuffer = (value: Uint8Array | null | undefined) =>
  value && !Buffer.isBuffer(value) ? Buffer.from(value) : value;

// An identity's OIDC Auth config: the provider whose tokens it accepts and which of their claims may log in.
export class OidcAuth {
  private constructor(private record: TOidcAuthRecord) {}

  static create(
    { identityId, policy, ...settings }: TOidcAuthSettings & { identityId: string; policy: AccessTokenPolicy },
    now: Date = new Date()
  ): OidcAuth {
    return new OidcAuth({
      ...newAuthMethodConfigRecord(identityId, policy, now),
      encryptedCaCert: null,
      caCertIV: null,
      caCertTag: null,
      ...settings
    });
  }

  static restore(record: TOidcAuthRecord): OidcAuth {
    return new OidcAuth({
      ...record,
      encryptedCaCertificate: toBuffer(record.encryptedCaCertificate),
      boundClaims: { ...(record.boundClaims ?? {}) },
      claimMetadataMapping: record.claimMetadataMapping
        ? { ...record.claimMetadataMapping }
        : record.claimMetadataMapping,
      accessTokenTrustedIps: [...(record.accessTokenTrustedIps ?? [])]
    });
  }

  // A template's settings identify the issuer, not a workload: without a binding of its own, any token that issuer
  // signs could log in as the identity.
  static assertTemplateBinding({
    boundSubject,
    boundClaims
  }: {
    boundSubject: string | null | undefined;
    boundClaims: Record<string, string>;
  }): void {
    if (!boundSubject && Object.keys(boundClaims).length === 0) {
      throw new RuleViolationError({ message: OIDC_TEMPLATE_BINDING_REQUIRED_MESSAGE });
    }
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

  get oidcDiscoveryUrl(): string {
    return this.record.oidcDiscoveryUrl;
  }

  get boundIssuer(): string {
    return this.record.boundIssuer;
  }

  get boundSubject(): string {
    return this.record.boundSubject ?? "";
  }

  get boundClaims(): Record<string, string> {
    return { ...this.record.boundClaims };
  }

  get templateId(): string | null {
    return this.record.templateId ?? null;
  }

  get encryptedCaCertificate(): Buffer | null {
    return this.record.encryptedCaCertificate ?? null;
  }

  // A setting left out keeps its value; a null templateId unlinks the template.
  update(settings: Partial<TOidcAuthSettings>, policy: AccessTokenPolicy): void {
    const changes = Object.fromEntries(Object.entries(settings).filter(([, value]) => value !== undefined));
    this.record = { ...this.record, ...changes, ...policy.toJSON() };
  }

  // In legacy order; null when the token may log in.
  findClaimsRefusal(tokenData: TOidcTokenClaims): TOidcClaimsRefusal | null {
    const { boundSubject, boundAudiences, boundClaims } = this.record;
    if (boundSubject && !doesFieldValueMatchOidcPolicy(tokenData.sub, boundSubject)) {
      return { forbidden: true, message: "Access denied: OIDC subject not allowed." };
    }

    if (boundAudiences) {
      const isAllowed = splitCommaSeparatedPolicyValues(boundAudiences).some((policyValue) =>
        doesAudValueMatchOidcPolicy(tokenData.aud, policyValue)
      );
      if (!isAllowed) {
        return {
          forbidden: false,
          message: "Access denied: OIDC audience not allowed.",
          reasonCode: "audience_not_allowed"
        };
      }
    }

    for (const [claimKey, claimValue] of Object.entries(boundClaims ?? {})) {
      const value = getValueByDot(tokenData, claimKey) as string | number | boolean | undefined;
      if (!value) {
        return {
          forbidden: false,
          message: `Access denied: token has no ${claimKey} field`,
          reasonCode: "missing_claim"
        };
      }
      // A claim may hold one value or several.
      const isAllowed = splitCommaSeparatedPolicyValues(claimValue).some((claimEntry) =>
        doesFieldValueMatchOidcPolicy(value, claimEntry)
      );
      if (!isAllowed) {
        return { forbidden: false, message: "Access denied: OIDC claim not allowed.", reasonCode: "claim_not_allowed" };
      }
    }

    return null;
  }

  // The token metadata the claim mapping copies, or the refusal for the first claim the token lacks.
  mapClaimMetadata(
    tokenData: TOidcTokenClaims
  ): { claims: Record<string, string> } | { refusal: { message: string; reasonCode: string } } {
    const claims: Record<string, string> = {};
    for (const [permissionKey, claimKey] of Object.entries(this.record.claimMetadataMapping ?? {})) {
      const value = getValueByDot(tokenData, claimKey);
      if (!value) {
        return {
          refusal: { message: `Access denied: token has no ${claimKey} field`, reasonCode: "missing_metadata_claim" }
        };
      }
      claims[permissionKey] = value.toString();
    }
    return { claims };
  }

  toJSON(): TOidcAuthRecord {
    return {
      ...this.record,
      boundClaims: { ...this.record.boundClaims },
      claimMetadataMapping: this.record.claimMetadataMapping
        ? { ...this.record.claimMetadataMapping }
        : this.record.claimMetadataMapping,
      accessTokenTrustedIps: [...this.record.accessTokenTrustedIps]
    };
  }
}
