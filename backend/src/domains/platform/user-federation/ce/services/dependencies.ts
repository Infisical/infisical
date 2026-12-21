import { TReadOptions } from "@app/domains/lib/data-access";
import { TStoreLocks } from "@app/domains/lib/transactions";
import { SsoProvider } from "@app/lib/types";

import { ExternalGroupRoleMappings } from "../models/external-group-role-mappings";
import { OrgSsoSettings } from "../models/org-sso-settings";

// Over the SSO columns of `organizations` (see ../../AGENTS.md). Each save writes only the columns its change touches,
// since legacy org code still writes the rest of the row. A save returns nothing for an org that no longer exists.
export type TOrgSsoSettingsStore = {
  findByOrgId(orgId: string, options?: TReadOptions): Promise<OrgSsoSettings | null>;
  // Locks the org's row until the transaction ends, so a check against the settings and the save it guards can't
  // interleave with another change to them. Takes no key lock, so rows referencing the org can still be inserted.
  findByOrgIdForUpdate(orgId: string): Promise<OrgSsoSettings | null>;
  // authEnforced, googleSsoAuthEnforced, bypassOrgAuthEnabled, ssoMfaTrust and trustSsoEmails.
  saveSignInSettings(settings: OrgSsoSettings): Promise<OrgSsoSettings | null>;
  // authEnforced and scimEnabled, after the active SSO config changed or went.
  saveEnforcementDisabled(settings: OrgSsoSettings): Promise<void>;
  saveGoogleSsoLastUsed(settings: OrgSsoSettings): Promise<void>;
};

export type TExternalGroupRoleMappingStore = {
  // An org without mappings has an empty set. The caller always says where to read: the set a save compares against
  // in `replace` must come from the primary.
  findByOrgId(orgId: string, options: TReadOptions): Promise<ExternalGroupRoleMappings>;
  // Writes the difference by group name: deletes what `next` drops, changes the role of what both hold, inserts the
  // rest. Run it under lockOrgMappings, with `current` read in the same transaction.
  replace(input: {
    current: ExternalGroupRoleMappings;
    next: ExternalGroupRoleMappings;
  }): Promise<ExternalGroupRoleMappings>;
  // A SCIM group renamed in the identity provider keeps its mapping.
  renameGroup(input: { orgId: string; from: string; to: string }): Promise<void>;
};

// Frozen keys the previous release takes during a rolling deploy; see data-access/external-group-role-mapping-locks.ts.
export type TExternalGroupRoleMappingLocks = {
  // Serializes replacing an org's mappings, until the transaction ends.
  lockOrgMappings(orgId: string): Promise<void>;
};

export type TUserFederationStores = {
  orgSsoSettingsStore: TOrgSsoSettingsStore;
  externalGroupRoleMappingStore: TExternalGroupRoleMappingStore;
  externalGroupRoleMappingLocks: TExternalGroupRoleMappingLocks;
  locks: TStoreLocks;
};

// Reads the orgs' active SAML, OIDC and LDAP configs. Their tables are EE, so the EE module implements this and
// createDomains registers it.
export type TSsoMethodDirectory = {
  // Each active config, with when it was last signed in through (null for LDAP, which records none).
  listActiveMethods(orgId: string, options?: TReadOptions): Promise<{ method: SsoProvider; lastUsed: Date | null }[]>;
  // Each given org's active method, SAML first, then OIDC, then LDAP when more than one is active. Orgs with none are
  // left out.
  findOrgAuthMethods(orgIds: string[]): Promise<Map<string, SsoProvider>>;
};

// Whether the instance's SMTP server answers. First-time SAML and OIDC sign-ins send a verification code unless the org
// trusts the email addresses its identity provider sends; only OIDC checks this before it starts sending them.
export type TSmtpHealth = {
  verify(): Promise<boolean>;
};

export type TUserFederationDependents = {
  ssoMethodDirectory: TSsoMethodDirectory;
};
