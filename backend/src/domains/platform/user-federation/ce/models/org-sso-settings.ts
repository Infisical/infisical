import { RuleViolationError } from "@app/domains/lib/errors";
import { SsoMfaTrust } from "@app/domains/platform/user-accounts/ce/module";
import { asDate } from "@app/lib/fn/dates";
import { SsoProvider } from "@app/lib/types";

const PROVIDER_LABELS: Record<SsoProvider, string> = {
  [SsoProvider.Saml]: "SAML",
  [SsoProvider.Oidc]: "OIDC",
  [SsoProvider.Ldap]: "LDAP"
};

export type TOrgSsoSettingsRecord = {
  orgId: string;
  authEnforced: boolean;
  scimEnabled: boolean;
  googleSsoAuthEnforced: boolean;
  googleSsoAuthLastUsed: Date | null;
  bypassOrgAuthEnabled: boolean;
  ssoMfaTrust: SsoMfaTrust;
  trustSsoEmails: boolean;
};

// How an org's members must sign in: SAML/OIDC or Google SSO enforced, SCIM provisioning, whether admins may bypass
// enforcement, whether the identity provider's MFA counts, and whether the email addresses it sends are taken as
// verified. Stored on the org's row (see ../../AGENTS.md).
export class OrgSsoSettings {
  private constructor(
    readonly orgId: string,
    private authEnforced: boolean,
    private scimEnabled: boolean,
    private googleSsoAuthEnforced: boolean,
    private googleSsoAuthLastUsed: Date | null,
    private bypassOrgAuthEnabled: boolean,
    private mfaTrust: SsoMfaTrust,
    private emailTrust: boolean
  ) {}

  static restore(record: TOrgSsoSettingsRecord): OrgSsoSettings {
    return new OrgSsoSettings(
      record.orgId,
      Boolean(record.authEnforced),
      Boolean(record.scimEnabled),
      record.googleSsoAuthEnforced,
      asDate(record.googleSsoAuthLastUsed) ?? null,
      record.bypassOrgAuthEnabled,
      record.ssoMfaTrust,
      Boolean(record.trustSsoEmails)
    );
  }

  get isSsoEnforced(): boolean {
    return this.authEnforced;
  }

  get isScimEnabled(): boolean {
    return this.scimEnabled;
  }

  get isGoogleSsoEnforced(): boolean {
    return this.googleSsoAuthEnforced;
  }

  // Google SSO enforcement and an active SAML, OIDC or LDAP config can't coexist.
  assertCanActivateConfig(provider: SsoProvider): void {
    if (!this.googleSsoAuthEnforced) return;
    const label = PROVIDER_LABELS[provider];
    throw new RuleViolationError({
      message: `You cannot enable ${label} SSO while Google OAuth is enforced. Disable Google OAuth enforcement to enable ${label} SSO.`
    });
  }

  get allowsAdminBypass(): boolean {
    return this.bypassOrgAuthEnabled;
  }

  get ssoMfaTrust(): SsoMfaTrust {
    return this.mfaTrust;
  }

  // Whether a first SAML or OIDC sign-in takes the email address the identity provider sends as verified, without
  // emailing a code. The caller says whether the instance allows that at all (never on Infisical Cloud).
  trustsSsoEmails(emailTrustAllowed: boolean): boolean {
    return emailTrustAllowed && this.emailTrust;
  }

  // activeMethods: the org's active SSO configs and when each was last signed in through. Enforcing a method needs a
  // sign-in through it first, so a misconfigured provider can't lock every member out. Plan checks are the caller's.
  changeSignInSettings(
    change: {
      authEnforced?: boolean;
      googleSsoAuthEnforced?: boolean;
      bypassOrgAuthEnabled?: boolean;
      ssoMfaTrust?: SsoMfaTrust;
      trustSsoEmails?: boolean;
    },
    activeMethods: { method: SsoProvider; lastUsed: Date | null }[]
  ): void {
    const { authEnforced, googleSsoAuthEnforced } = change;
    const willEnforceSso = authEnforced ?? this.authEnforced;
    const willEnforceGoogleSso = googleSsoAuthEnforced ?? this.googleSsoAuthEnforced;
    if (willEnforceSso && willEnforceGoogleSso && (authEnforced || googleSsoAuthEnforced)) {
      throw new RuleViolationError({
        message: "SSO enforcement and Google SSO enforcement cannot be enabled at the same time."
      });
    }

    const saml = activeMethods.find(({ method }) => method === SsoProvider.Saml);
    const oidc = activeMethods.find(({ method }) => method === SsoProvider.Oidc);
    const ldap = activeMethods.find(({ method }) => method === SsoProvider.Ldap);

    if (authEnforced) {
      if (!saml && !oidc && !ldap) {
        throw new RuleViolationError({
          message: "Cannot enforce SSO because the organization has no active SAML, OIDC or LDAP configuration."
        });
      }
      if (saml && !saml.lastUsed) {
        throw new RuleViolationError({
          message:
            "To apply the new SAML auth enforcement, please log in via SAML at least once. This step is required to enforce SAML-based authentication."
        });
      }
      if (oidc && !oidc.lastUsed) {
        throw new RuleViolationError({
          message:
            "To apply the new OIDC auth enforcement, please log in via OIDC at least once. This step is required to enforce OIDC-based authentication."
        });
      }
      if (ldap && !ldap.lastUsed) {
        throw new RuleViolationError({
          message:
            "To apply the new LDAP auth enforcement, please log in via LDAP at least once. This step is required to enforce LDAP-based authentication."
        });
      }
    }

    if (googleSsoAuthEnforced) {
      if (saml) {
        throw new RuleViolationError({
          message:
            "Cannot enable Google OAuth enforcement while SAML SSO is configured. Disable SAML SSO to enforce Google OAuth."
        });
      }
      if (oidc) {
        throw new RuleViolationError({
          message:
            "Cannot enable Google OAuth enforcement while OIDC SSO is configured. Disable OIDC SSO to enforce Google OAuth."
        });
      }
      if (ldap) {
        throw new RuleViolationError({
          message:
            "Cannot enable Google OAuth enforcement while LDAP SSO is configured. Disable LDAP SSO to enforce Google OAuth."
        });
      }
      if (!this.googleSsoAuthLastUsed) {
        throw new RuleViolationError({
          message:
            "Google SSO auth enforcement cannot be enabled because Google SSO has not been used yet. Please log in via Google SSO at least once before enforcing it for your organization."
        });
      }
    }

    this.authEnforced = willEnforceSso;
    this.googleSsoAuthEnforced = willEnforceGoogleSso;
    this.bypassOrgAuthEnabled = change.bypassOrgAuthEnabled ?? this.bypassOrgAuthEnabled;
    this.mfaTrust = change.ssoMfaTrust ?? this.mfaTrust;
    this.emailTrust = change.trustSsoEmails ?? this.emailTrust;
  }

  // SCIM provisions members for an SSO provider, so it needs an active SAML or OIDC config to turn on.
  changeScim(enabled: boolean, activeMethods: { method: SsoProvider }[]): void {
    const hasSamlOrOidc = activeMethods.some(
      ({ method }) => method === SsoProvider.Saml || method === SsoProvider.Oidc
    );
    if (enabled && !hasSamlOrOidc) {
      throw new RuleViolationError({ message: "Cannot enable SCIM when neither SAML or OIDC is configured." });
    }
    this.scimEnabled = enabled;
  }

  // Enforcement and SCIM both rely on the active SSO config, so changing or removing it turns them off, or members
  // would be locked out. Returns whether either was on.
  disableEnforcement(): boolean {
    const wasOn = this.authEnforced || this.scimEnabled;
    this.authEnforced = false;
    this.scimEnabled = false;
    return wasOn;
  }

  recordGoogleSsoUse(now: Date = new Date()): void {
    this.googleSsoAuthLastUsed = now;
  }

  toJSON(): TOrgSsoSettingsRecord {
    return {
      orgId: this.orgId,
      authEnforced: this.authEnforced,
      scimEnabled: this.scimEnabled,
      googleSsoAuthEnforced: this.googleSsoAuthEnforced,
      googleSsoAuthLastUsed: this.googleSsoAuthLastUsed,
      bypassOrgAuthEnabled: this.bypassOrgAuthEnabled,
      ssoMfaTrust: this.mfaTrust,
      trustSsoEmails: this.emailTrust
    };
  }
}
