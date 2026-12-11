import { TOrganizations } from "@app/db/schemas";
import type { TActorOrg } from "@app/domains/lib/actor-context";
import { TReadOptions } from "@app/domains/lib/data-access";
import { TStoreLocks } from "@app/domains/lib/transactions";

import { TIncidentContact } from "../models/incident-contact";
import { Organization } from "../models/organization";

// projectId is null when the identity is org-owned.
export type TIdentityOwnership = { orgId: string; projectId: string | null; count: number };

export type TOrganization = { id: string; name: string; slug: string };

// rootOrgId is null for a root org.
export type TOrganizationName = { id: string; name: string; rootOrgId: string | null };

// search matches name or slug, case-insensitively and literally.
export type TListRootOrganizationsQuery = { search?: string; limit: number; offset: number };

export type TOrganizationPage = { organizations: TOrganization[]; totalCount: number };

// The full org row, columns other domains own included (see ../../AGENTS.md).
export type TOrganizationRow = TOrganizations;
export type TNewSubOrganizationRow = { id: string; name: string; slug: string; rootOrgId: string; parentOrgId: string };

// orgAuthMethod is "saml", "oidc" or "ldap" when that SSO config is active, else "".
export type TOrganizationWithAuthMethod = TOrganizationRow & { orgAuthMethod: string };

// userRole and userStatus come from the user's direct membership.
export type TUserOrganization = TOrganizationWithAuthMethod & {
  userRole: string;
  userStatus: string | null;
  userJoinedAt: Date;
};

export type TSubOrganizationSummary = { id: string; name: string; slug: string; userJoinedAt: Date | null };

export type TOrganizationWithSubOrgs = TOrganizationWithAuthMethod & {
  userJoinedAt: Date | null;
  subOrganizations: TSubOrganizationSummary[];
};

export type TOrganizationStore = {
  findRootOrgId(orgId: string, options?: TReadOptions): Promise<string | null>;
  // The instance's first top-level org: what a self-hosted license locked to one instance binds to.
  findOldestRootOrgId(options?: TReadOptions): Promise<string | null>;
  findById(orgId: string, options?: TReadOptions): Promise<TOrganization | null>;
  // Includes the root org's sign-in policy.
  findActorOrg(orgId: string, options?: TReadOptions): Promise<TActorOrg | null>;
  // The org's root and every org under it, whichever org of the tree is given.
  listOrgTreeNames(orgId: string, options?: TReadOptions): Promise<TOrganizationName[]>;
  listAllOrgNames(options?: TReadOptions): Promise<TOrganizationName[]>;
  // Ordered by name.
  listRootOrganizations(query: TListRootOrganizationsQuery, options?: TReadOptions): Promise<TOrganizationPage>;
  // Root orgs only: a sub-org id gives null.
  findRootWithAuthMethod(orgId: string, options?: TReadOptions): Promise<TOrganizationWithAuthMethod | null>;
  findSubOrg(rootOrgId: string, subOrgId: string, options?: TReadOptions): Promise<TOrganizationRow | null>;
  // Newest PAM project. Reads projects, which Projects will own.
  findLatestPamProjectId(orgId: string, options?: TReadOptions): Promise<string | null>;
  // One row per role of each direct root org membership, invitations included.
  listUserOrganizations(userId: string, options?: TReadOptions): Promise<TUserOrganization[]>;
  // Direct root org memberships only. Sub-orgs can be reached directly or through a group.
  listUserOrganizationsWithSubOrgs(userId: string, options?: TReadOptions): Promise<TOrganizationWithSubOrgs[]>;
  // Only orgs the user still holds an accepted, active membership in.
  countJoinedRootOrgsCreatedBy(userId: string, options?: TReadOptions): Promise<number>;
  insert(organization: Organization): Promise<TOrganizationRow>;
  insertSubOrganization(subOrg: TNewSubOrganizationRow): Promise<TOrganizationRow>;
  // Null when the org doesn't exist.
  renameSubOrganization(id: string, changes: { name?: string; slug?: string }): Promise<TOrganizationRow | null>;
  // Null when the org doesn't exist.
  deleteById(orgId: string): Promise<TOrganizationRow | null>;
  // Null unless the org is still on the old privilege system.
  markPrivilegeSystemUpgraded(
    orgId: string,
    { initiatedByUsername, at }: { initiatedByUsername: string; at: Date }
  ): Promise<TOrganizationRow | null>;
};

export type TIncidentContactStore = {
  listByOrg(orgId: string, options?: TReadOptions): Promise<TIncidentContact[]>;
  findByEmail(orgId: string, email: string, options?: TReadOptions): Promise<TIncidentContact | null>;
  insert(contact: { orgId: string; email: string }): Promise<TIncidentContact>;
  // Null when the org has no contact with that id.
  deleteById(orgId: string, id: string): Promise<TIncidentContact | null>;
};

// Frozen keys a legacy writer may still take; see data-access/organization-locks.ts.
export type TOrganizationLocks = {
  // Doesn't wait: false when another transaction holds it.
  tryLockOrganizationCreation(userId: string): Promise<boolean>;
};

// Per process and short-lived, for actors the org's sign-in policy never applies to.
export type TActorOrgCache = {
  getOrLoad(orgId: string, load: () => Promise<TActorOrg | null>): Promise<TActorOrg | null>;
};

// Read-only (User Federation's), so a mapped role isn't deleted from under it.
export type TExternalGroupRoleMappingStore = {
  isRoleMapped(input: { orgId: string; roleId: string }, options?: TReadOptions): Promise<boolean>;
};

// Null orgId = whole instance.
export type TBillableActorStore = {
  countBillableOrgActors(orgId: string | null, options?: TReadOptions): Promise<{ users: number; identities: number }>;
  getBillableIdentityOwnershipBreakdown(orgId: string | null, options?: TReadOptions): Promise<TIdentityOwnership[]>;
};

export type TOrganizationsStores = {
  organizationStore: TOrganizationStore;
  billableActorStore: TBillableActorStore;
  organizationLocks: TOrganizationLocks;
  locks: TStoreLocks;
};
