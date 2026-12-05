import { randomUUID } from "node:crypto";

import { TOidcConfigs } from "@app/db/schemas";
import { asDate } from "@app/lib/fn/dates";
import { isPatchValueChanged } from "@app/lib/fn/undefined";
import { matchesAllowedEmailDomain, normalizeAllowedEmailDomains } from "@app/lib/validator/email-domain-matcher";

export type TOidcConfigRecord = TOidcConfigs;

// What an admin sets. The client ID and secret arrive encrypted under the org's data key.
export type TOidcConfigSettings = {
  configurationType: string;
  discoveryURL?: string | null;
  issuer?: string | null;
  authorizationEndpoint?: string | null;
  tokenEndpoint?: string | null;
  userinfoEndpoint?: string | null;
  jwksUri?: string | null;
  allowedEmailDomains?: string | null;
  isActive: boolean;
  manageGroupMemberships?: boolean;
  jwtSignatureAlgorithm?: string;
  mfaClaimName?: string;
  mfaAmrValues?: string[] | null;
  encryptedOidcClientId: Buffer;
  encryptedOidcClientSecret: Buffer;
};

// The order domains are listed in doesn't change who may sign in, so it doesn't count as a change.
const canonicalDomains = (domains?: string | null) =>
  normalizeAllowedEmailDomains(domains ?? "")
    .split(", ")
    .sort()
    .join(", ");

// An org's OpenID Connect sign-in. One per org; at most one SSO method of an org is active at a time.
export class OidcConfig {
  private lastUsedReset = false;

  private constructor(private record: TOidcConfigRecord) {}

  static create({ orgId, ...settings }: { orgId: string } & TOidcConfigSettings, now: Date = new Date()): OidcConfig {
    return new OidcConfig({
      id: randomUUID(),
      orgId,
      configurationType: settings.configurationType,
      discoveryURL: settings.discoveryURL ?? null,
      issuer: settings.issuer ?? null,
      authorizationEndpoint: settings.authorizationEndpoint ?? null,
      tokenEndpoint: settings.tokenEndpoint ?? null,
      userinfoEndpoint: settings.userinfoEndpoint ?? null,
      jwksUri: settings.jwksUri ?? null,
      allowedEmailDomains: settings.allowedEmailDomains ?? null,
      isActive: settings.isActive,
      manageGroupMemberships: settings.manageGroupMemberships ?? false,
      jwtSignatureAlgorithm: settings.jwtSignatureAlgorithm ?? "RS256",
      mfaClaimName: settings.mfaClaimName ?? "amr",
      mfaAmrValues: settings.mfaAmrValues ?? null,
      encryptedOidcClientId: settings.encryptedOidcClientId,
      encryptedOidcClientSecret: settings.encryptedOidcClientSecret,
      encryptedClientId: null,
      clientIdIV: null,
      clientIdTag: null,
      encryptedClientSecret: null,
      clientSecretIV: null,
      clientSecretTag: null,
      lastUsed: null,
      createdAt: now,
      updatedAt: now
    });
  }

  static restore(record: TOidcConfigRecord): OidcConfig {
    return new OidcConfig({
      ...record,
      lastUsed: asDate(record.lastUsed),
      createdAt: asDate(record.createdAt),
      updatedAt: asDate(record.updatedAt)
    });
  }

  get id(): string {
    return this.record.id;
  }

  get orgId(): string {
    return this.record.orgId;
  }

  get isActive(): boolean {
    return this.record.isActive;
  }

  get lastUsed(): Date | null {
    return this.record.lastUsed ?? null;
  }

  // Enforcing SSO needs a sign-in through this config first, so a broken config can't lock everyone out.
  get hasBeenUsed(): boolean {
    return Boolean(this.record.lastUsed);
  }

  get encryptedClientId(): Buffer {
    return this.record.encryptedOidcClientId;
  }

  get encryptedClientSecret(): Buffer {
    return this.record.encryptedOidcClientSecret;
  }

  // Members of the org's groups then change only in the identity provider.
  get managesGroupMemberships(): boolean {
    return this.record.isActive && this.record.manageGroupMemberships;
  }

  // No allowed domains means any email may sign in.
  allowsEmail(email: string): boolean {
    return matchesAllowedEmailDomain(email, this.record.allowedEmailDomains ?? "");
  }

  get isLastUsedReset(): boolean {
    return this.lastUsedReset;
  }

  // Unset fields keep their value. secretsChanged says whether the client ID or secret differ from the stored ones,
  // which only the caller can tell after decrypting. A changed connection must be signed in through again before SSO
  // can be enforced, and enforcement already on has to be turned off so nobody is locked out by a broken config.
  reconfigure(
    patch: Partial<TOidcConfigSettings>,
    { secretsChanged }: { secretsChanged: boolean }
  ): { connectionChanged: boolean; enforcementMustBeDisabled: boolean } {
    const current = this.record;
    const connectionChanged =
      secretsChanged ||
      (
        [
          [patch.configurationType, current.configurationType],
          [patch.discoveryURL, current.discoveryURL],
          [patch.issuer, current.issuer],
          [patch.authorizationEndpoint, current.authorizationEndpoint],
          [patch.tokenEndpoint, current.tokenEndpoint],
          [patch.userinfoEndpoint, current.userinfoEndpoint],
          [patch.jwksUri, current.jwksUri],
          [patch.jwtSignatureAlgorithm, current.jwtSignatureAlgorithm],
          [patch.isActive, current.isActive],
          [
            patch.allowedEmailDomains === undefined ? undefined : canonicalDomains(patch.allowedEmailDomains),
            canonicalDomains(current.allowedEmailDomains)
          ]
        ] as [unknown, unknown][]
      ).some(([next, now]) => isPatchValueChanged(next, now));

    const defined = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined));
    this.record = { ...current, ...defined, ...(connectionChanged ? { lastUsed: null } : {}) };
    this.lastUsedReset = this.lastUsedReset || connectionChanged;
    return { connectionChanged, enforcementMustBeDisabled: connectionChanged && current.isActive };
  }

  recordUse(now: Date = new Date()): void {
    this.record = { ...this.record, lastUsed: now };
  }

  toJSON(): TOidcConfigRecord {
    return { ...this.record };
  }
}
