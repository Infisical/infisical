import { TActorContext } from "@app/domains/lib/actor-context";
import { TReadOptions } from "@app/domains/lib/data-access";
import { TStoreLocks } from "@app/domains/lib/transactions";
import { ProjectPermission } from "@app/domains/platform/projects/ce/module";
import { SsoProvider } from "@app/lib/types";

import { IncidentContact } from "../models/incident-contact";
import { InviteQuota } from "../models/invite-quota";

export type TOrgManagementStores = { locks: TStoreLocks };

export type TIncidentContactStore = {
  listByOrg(orgId: string, options?: TReadOptions): Promise<IncidentContact[]>;
  findByEmail(orgId: string, email: string, options?: TReadOptions): Promise<IncidentContact | null>;
  countInOrgTree(rootOrgId: string, options?: TReadOptions): Promise<number>;
  insert(contact: IncidentContact): Promise<IncidentContact>;
  // Null when the org has no contact with that id.
  deleteById(orgId: string, id: string): Promise<IncidentContact | null>;
};

// User Federation's external group mappings (externalGroupRoleMappingsService), passed in by domains.ts: a role a
// group maps to can't be deleted.
export type TExternalGroupRoleMappings = {
  isRoleMapped(input: { orgId: string; roleId: string }): Promise<boolean>;
};

// User Federation EE's SSO methods (ssoMethodService), passed in by domains.ts: an SSO invitation links to the org's
// active method, and the org list shows it.
export type TOrgSsoMethods = {
  // Each given org's active method, SAML first, then OIDC, then LDAP when more than one is active. Orgs with none are
  // left out.
  findOrgAuthMethods(orgIds: string[]): Promise<Map<string, SsoProvider>>;
};

// How an org's members must sign in. User Federation owns these settings.
export type TOrgSsoEnforcement = { readonly isSsoEnforced: boolean; readonly allowsAdminBypass: boolean };

export type TOrgSsoSettings = {
  // Null when the org doesn't exist.
  findSettings(orgId: string): Promise<TOrgSsoEnforcement | null>;
};

// Counts a free org's invitations per UTC day. Increments are all or nothing.
export type TInviteQuotaCache = {
  // False when the count would pass the daily limit; nothing is counted then.
  reserve(quota: InviteQuota, count: number): Promise<boolean>;
  release(quota: InviteQuota, count: number): Promise<void>;
  // Read from the primary.
  findUsed(quota: InviteQuota): Promise<number>;
};

// Secrets Management's project permission with folder grants (secretsPermissionService), passed in by domains.ts: the
// v2 identity search reads a project's identities only where it allows reading them.
export type TFolderGrantPermissions = {
  getProjectPermissionWithFolderGrants(input: { actor: TActorContext; projectId: string }): Promise<ProjectPermission>;
};

// Org Core EE's verified email domains (emailDomainService), passed in by domains.ts: an org enforcing SSO invites only
// addresses on a domain it verified.
export type TEmailDomainOwnership = {
  isEmailDomainOwnedBy(input: { email: string; orgId: string }): Promise<boolean>;
};

// User Federation EE's OIDC config (oidcService), passed in by domains.ts: an org enforcing SSO invites no address its
// OIDC config would refuse.
export type TOidcEmailPolicy = {
  // The emails the org's active OIDC config refuses by its allowed email domains; none without such a config.
  findEmailsRefusedByOidc(orgId: string, emails: string[]): Promise<string[]>;
};
