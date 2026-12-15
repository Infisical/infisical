import { randomUUID } from "node:crypto";

import { asDate } from "@app/lib/fn/dates";
import { isPatchValueChanged } from "@app/lib/fn/undefined";
import { matchesAllowedEmailDomain, normalizeAllowedEmailDomains } from "@app/lib/validator/email-domain-matcher";

export type TOidcConfigRecord = {
  id: string;
  orgId: string;
  configurationType: string;
  discoveryURL?: string | null;
  issuer?: string | null;
  authorizationEndpoint?: string | null;
  tokenEndpoint?: string | null;
  userinfoEndpoint?: string | null;
  jwksUri?: string | null;
  allowedEmailDomains?: string | null;
  isActive: boolean;
  manageGroupMemberships: boolean;
  jwtSignatureAlgorithm: string;
  mfaClaimName: string;
  mfaAmrValues?: string[] | null;
  trustAssertedEmails: boolean;
  groupsClaimName: string;
  additionalScopes?: string[] | null;
  encryptedOidcClientId: Buffer;
  encryptedOidcClientSecret: Buffer;
  lastUsed?: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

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
  trustAssertedEmails?: boolean;
  groupsClaimName?: string;
  additionalScopes?: string[] | null;
  encryptedOidcClientId: Buffer;
  encryptedOidcClientSecret: Buffer;
};

// The order domains are listed in doesn't change who may sign in, so it doesn't count as a change.
const canonicalDomains = (domains?: string | null) =>
  normalizeAllowedEmailDomains(domains ?? "")
    .split(", ")
    .sort()
    .join(", ");

const BASE_SCOPES = ["profile", "email", "openid"];

const normalizeAdditionalScopes = (scopes?: string[] | null): string[] | null => {
  const extra = [...new Set((scopes ?? []).map((scope) => scope.trim()))].filter(
    (scope) => scope && !BASE_SCOPES.includes(scope)
  );
  return extra.length ? extra : null;
};

const canonicalScopes = (scopes?: string[] | null) => (normalizeAdditionalScopes(scopes) ?? []).sort().join(" ");

// An org's OpenID Connect sign-in. One per org; at most one SSO method of an org is active at a time.
export class OidcConfig {
  private lastUsedReset = false;

  private constructor(
    readonly id: string,
    readonly orgId: string,
    private configurationType: string,
    private discoveryURL: string | null | undefined,
    private issuer: string | null | undefined,
    private authorizationEndpoint: string | null | undefined,
    private tokenEndpoint: string | null | undefined,
    private userinfoEndpoint: string | null | undefined,
    private jwksUri: string | null | undefined,
    private allowedEmailDomains: string | null | undefined,
    private active: boolean,
    private manageGroupMemberships: boolean,
    private jwtSignatureAlgorithm: string,
    private mfaClaimName: string,
    private mfaAmrValues: string[] | null | undefined,
    private trustAssertedEmails: boolean,
    private groupsClaimName: string,
    private additionalScopes: string[] | null | undefined,
    private encryptedOidcClientId: Buffer,
    private encryptedOidcClientSecret: Buffer,
    private lastUsedAt: Date | null | undefined,
    private readonly createdAt: Date,
    private readonly updatedAt: Date
  ) {}

  static create({ orgId, ...settings }: { orgId: string } & TOidcConfigSettings, now: Date = new Date()): OidcConfig {
    return OidcConfig.restore({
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
      trustAssertedEmails: settings.trustAssertedEmails ?? false,
      groupsClaimName: settings.groupsClaimName ?? "groups",
      additionalScopes: normalizeAdditionalScopes(settings.additionalScopes),
      encryptedOidcClientId: settings.encryptedOidcClientId,
      encryptedOidcClientSecret: settings.encryptedOidcClientSecret,
      lastUsed: null,
      createdAt: now,
      updatedAt: now
    });
  }

  static restore(record: TOidcConfigRecord): OidcConfig {
    return new OidcConfig(
      record.id,
      record.orgId,
      record.configurationType,
      record.discoveryURL,
      record.issuer,
      record.authorizationEndpoint,
      record.tokenEndpoint,
      record.userinfoEndpoint,
      record.jwksUri,
      record.allowedEmailDomains,
      record.isActive,
      record.manageGroupMemberships,
      record.jwtSignatureAlgorithm,
      record.mfaClaimName,
      record.mfaAmrValues,
      record.trustAssertedEmails,
      record.groupsClaimName,
      record.additionalScopes,
      record.encryptedOidcClientId,
      record.encryptedOidcClientSecret,
      asDate(record.lastUsed),
      asDate(record.createdAt),
      asDate(record.updatedAt)
    );
  }

  get isActive(): boolean {
    return this.active;
  }

  get lastUsed(): Date | null {
    return this.lastUsedAt ?? null;
  }

  // Enforcing SSO needs a sign-in through this config first, so a broken config can't lock everyone out.
  get hasBeenUsed(): boolean {
    return Boolean(this.lastUsedAt);
  }

  get encryptedClientId(): Buffer {
    return this.encryptedOidcClientId;
  }

  get encryptedClientSecret(): Buffer {
    return this.encryptedOidcClientSecret;
  }

  // Members of the org's groups then change only in the identity provider.
  get managesGroupMemberships(): boolean {
    return this.active && this.manageGroupMemberships;
  }

  // The claim group sync reads the user's groups from.
  get groupsClaim(): string {
    return this.groupsClaimName;
  }

  // The space-separated scopes a sign-in requests.
  get scope(): string {
    return [...BASE_SCOPES, ...(this.additionalScopes ?? [])].join(" ");
  }

  // Whether a sign-in may take the email the identity provider asserts as verified, without sending a code. The caller
  // says whether the instance allows that at all (never on Infisical Cloud).
  trustsAssertedEmails(emailTrustAllowed: boolean): boolean {
    return emailTrustAllowed && this.trustAssertedEmails;
  }

  // First-time sign-ins through an active config are sent a verification code by email, unless it trusts the IdP's
  // emails, so the instance needs working SMTP.
  sendsVerificationCodes(emailTrustAllowed: boolean): boolean {
    return this.active && !this.trustsAssertedEmails(emailTrustAllowed);
  }

  // No allowed domains means any email may sign in.
  allowsEmail(email: string): boolean {
    return matchesAllowedEmailDomain(email, this.allowedEmailDomains ?? "");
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
    const wasActive = this.active;
    const connectionChanged =
      secretsChanged ||
      (
        [
          [patch.configurationType, this.configurationType],
          [patch.discoveryURL, this.discoveryURL],
          [patch.issuer, this.issuer],
          [patch.authorizationEndpoint, this.authorizationEndpoint],
          [patch.tokenEndpoint, this.tokenEndpoint],
          [patch.userinfoEndpoint, this.userinfoEndpoint],
          [patch.jwksUri, this.jwksUri],
          [patch.jwtSignatureAlgorithm, this.jwtSignatureAlgorithm],
          [patch.isActive, this.active],
          [
            patch.allowedEmailDomains === undefined ? undefined : canonicalDomains(patch.allowedEmailDomains),
            canonicalDomains(this.allowedEmailDomains)
          ],
          [
            patch.additionalScopes === undefined ? undefined : canonicalScopes(patch.additionalScopes),
            canonicalScopes(this.additionalScopes)
          ]
        ] as [unknown, unknown][]
      ).some(([next, now]) => isPatchValueChanged(next, now));

    this.configurationType = patch.configurationType ?? this.configurationType;
    if (patch.discoveryURL !== undefined) this.discoveryURL = patch.discoveryURL;
    if (patch.issuer !== undefined) this.issuer = patch.issuer;
    if (patch.authorizationEndpoint !== undefined) this.authorizationEndpoint = patch.authorizationEndpoint;
    if (patch.tokenEndpoint !== undefined) this.tokenEndpoint = patch.tokenEndpoint;
    if (patch.userinfoEndpoint !== undefined) this.userinfoEndpoint = patch.userinfoEndpoint;
    if (patch.jwksUri !== undefined) this.jwksUri = patch.jwksUri;
    if (patch.allowedEmailDomains !== undefined) this.allowedEmailDomains = patch.allowedEmailDomains;
    this.active = patch.isActive ?? this.active;
    this.manageGroupMemberships = patch.manageGroupMemberships ?? this.manageGroupMemberships;
    this.jwtSignatureAlgorithm = patch.jwtSignatureAlgorithm ?? this.jwtSignatureAlgorithm;
    this.mfaClaimName = patch.mfaClaimName ?? this.mfaClaimName;
    if (patch.mfaAmrValues !== undefined) this.mfaAmrValues = patch.mfaAmrValues;
    this.trustAssertedEmails = patch.trustAssertedEmails ?? this.trustAssertedEmails;
    this.groupsClaimName = patch.groupsClaimName ?? this.groupsClaimName;
    if (patch.additionalScopes !== undefined) this.additionalScopes = normalizeAdditionalScopes(patch.additionalScopes);
    this.encryptedOidcClientId = patch.encryptedOidcClientId ?? this.encryptedOidcClientId;
    this.encryptedOidcClientSecret = patch.encryptedOidcClientSecret ?? this.encryptedOidcClientSecret;
    if (connectionChanged) this.lastUsedAt = null;
    this.lastUsedReset = this.lastUsedReset || connectionChanged;
    return { connectionChanged, enforcementMustBeDisabled: connectionChanged && wasActive };
  }

  recordUse(now: Date = new Date()): void {
    this.lastUsedAt = now;
  }

  toJSON(): TOidcConfigRecord {
    return {
      id: this.id,
      orgId: this.orgId,
      configurationType: this.configurationType,
      discoveryURL: this.discoveryURL,
      issuer: this.issuer,
      authorizationEndpoint: this.authorizationEndpoint,
      tokenEndpoint: this.tokenEndpoint,
      userinfoEndpoint: this.userinfoEndpoint,
      jwksUri: this.jwksUri,
      allowedEmailDomains: this.allowedEmailDomains,
      isActive: this.active,
      manageGroupMemberships: this.manageGroupMemberships,
      jwtSignatureAlgorithm: this.jwtSignatureAlgorithm,
      mfaClaimName: this.mfaClaimName,
      mfaAmrValues: this.mfaAmrValues,
      trustAssertedEmails: this.trustAssertedEmails,
      groupsClaimName: this.groupsClaimName,
      additionalScopes: this.additionalScopes,
      encryptedOidcClientId: this.encryptedOidcClientId,
      encryptedOidcClientSecret: this.encryptedOidcClientSecret,
      lastUsed: this.lastUsedAt,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt
    };
  }
}
