import { RuleViolationError } from "@app/domains/lib/errors";
import { SsoMfaTrust } from "@app/domains/platform/user-accounts/ce/module";
import { asDate } from "@app/lib/fn/dates";
import { SsoProvider } from "@app/lib/types";

export type TOrgSsoSettingsRecord = {
  orgId: string;
  authEnforced: boolean;
  scimEnabled: boolean;
  googleSsoAuthEnforced: boolean;
  googleSsoAuthLastUsed: Date | null;
  bypassOrgAuthEnabled: boolean;
  ssoMfaTrust: SsoMfaTrust;
};

// How an org's members must sign in: SAML/OIDC or Google SSO enforced, SCIM provisioning, whether admins may bypass
// enforcement, and whether the identity provider's MFA counts. Stored on the org's row (see ../../AGENTS.md).
export class OrgSsoSettings {
  private constructor(private record: TOrgSsoSettingsRecord) {}

  static restore(record: TOrgSsoSettingsRecord): OrgSsoSettings {
    return new OrgSsoSettings({
      ...record,
      authEnforced: Boolean(record.authEnforced),
      scimEnabled: Boolean(record.scimEnabled),
      googleSsoAuthLastUsed: asDate(record.googleSsoAuthLastUsed) ?? null
    });
  }

  get orgId(): string {
    return this.record.orgId;
  }

  get isSsoEnforced(): boolean {
    return this.record.authEnforced;
  }

  get isScimEnabled(): boolean {
    return this.record.scimEnabled;
  }

  // While it is, no SAML, OIDC or LDAP config may be activated.
  get isGoogleSsoEnforced(): boolean {
    return this.record.googleSsoAuthEnforced;
  }

  get allowsAdminBypass(): boolean {
    return this.record.bypassOrgAuthEnabled;
  }

  get ssoMfaTrust(): SsoMfaTrust {
    return this.record.ssoMfaTrust;
  }

  // activeMethods: the org's active SSO configs and when each was last signed in through. Enforcing a method needs a
  // sign-in through it first, so a misconfigured provider can't lock every member out. Plan checks are the caller's.
  changeSignInSettings(
    change: {
      authEnforced?: boolean;
      googleSsoAuthEnforced?: boolean;
      bypassOrgAuthEnabled?: boolean;
      ssoMfaTrust?: SsoMfaTrust;
    },
    activeMethods: { method: SsoProvider; lastUsed: Date | null }[]
  ): void {
    const { authEnforced, googleSsoAuthEnforced } = change;
    const willEnforceSso = authEnforced ?? this.record.authEnforced;
    const willEnforceGoogleSso = googleSsoAuthEnforced ?? this.record.googleSsoAuthEnforced;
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
      if (!this.record.googleSsoAuthLastUsed) {
        throw new RuleViolationError({
          message:
            "Google SSO auth enforcement cannot be enabled because Google SSO has not been used yet. Please log in via Google SSO at least once before enforcing it for your organization."
        });
      }
    }

    this.record = {
      ...this.record,
      authEnforced: willEnforceSso,
      googleSsoAuthEnforced: willEnforceGoogleSso,
      bypassOrgAuthEnabled: change.bypassOrgAuthEnabled ?? this.record.bypassOrgAuthEnabled,
      ssoMfaTrust: change.ssoMfaTrust ?? this.record.ssoMfaTrust
    };
  }

  // SCIM provisions members for an SSO provider, so it needs an active SAML or OIDC config to turn on.
  changeScim(enabled: boolean, activeMethods: { method: SsoProvider }[]): void {
    const hasSamlOrOidc = activeMethods.some(
      ({ method }) => method === SsoProvider.Saml || method === SsoProvider.Oidc
    );
    if (enabled && !hasSamlOrOidc) {
      throw new RuleViolationError({ message: "Cannot enable SCIM when neither SAML or OIDC is configured." });
    }
    this.record = { ...this.record, scimEnabled: enabled };
  }

  // Enforcement and SCIM both rely on the active SSO config, so changing or removing it turns them off, or members
  // would be locked out. Returns whether either was on.
  disableEnforcement(): boolean {
    const wasOn = this.record.authEnforced || this.record.scimEnabled;
    this.record = { ...this.record, authEnforced: false, scimEnabled: false };
    return wasOn;
  }

  recordGoogleSsoUse(now: Date = new Date()): void {
    this.record = { ...this.record, googleSsoAuthLastUsed: now };
  }

  toJSON(): TOrgSsoSettingsRecord {
    return { ...this.record };
  }
}
