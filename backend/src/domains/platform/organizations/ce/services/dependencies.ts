import { TOrganizations } from "@app/db/schemas";
import type { TActorOrg } from "@app/domains/lib/actor-context";
import { TReadOptions } from "@app/domains/lib/data-access";
import { TStoreLocks } from "@app/domains/lib/transactions";
import { ActorType } from "@app/lib/auth/actor-types";
import { OrderByDirection } from "@app/lib/types";

import { Organization } from "../models/organization";

// projectId is null when the identity is org-owned.
export type TIdentityOwnership = { orgId: string; projectId: string | null; count: number };

export type TOrganization = { id: string; name: string; slug: string };

export type TSubOrganization = {
  id: string;
  name: string;
  slug: string;
  rootOrgId: string;
  parentOrgId: string;
  createdAt: Date;
  updatedAt: Date;
};

// What a root org's MFA settings say, for User Accounts' sign-in and step-up rules.
export type TOrgMfaSettings = {
  id: string;
  enforceMfa: boolean;
  allowedMfaMethods: string[] | null;
  ssoMfaTrust: string;
};

// The settings on the org's own row that decide what its members' sessions may do: MFA, session lifetime and MCP
// access. rootOrgId is null for a root org; userTokenExpiration is null when the org has no setting of its own.
export type TOrganizationSettings = {
  id: string;
  name: string;
  rootOrgId: string | null;
  mcpEnabled: boolean;
  userTokenExpiration: string | null;
  enforceMfa: boolean;
  allowedMfaMethods: string[] | null;
  ssoMfaTrust: string;
};

export type TOrgIdAndName = { id: string; name: string };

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

export type TOrganizationAgeAndMembers = { createdAt: Date; memberCount: number };

export type TOrganizationStore = {
  findRootOrgId(orgId: string, options?: TReadOptions): Promise<string | null>;
  findById(orgId: string, options?: TReadOptions): Promise<TOrganization | null>;
  findBySlug(slug: string, options?: TReadOptions): Promise<TOrganization | null>;
  // Includes the root org's sign-in policy.
  findActorOrg(orgId: string, options?: TReadOptions): Promise<TActorOrg | null>;
  // The org's root and every org under it, whichever org of the tree is given.
  listOrgTreeNames(orgId: string, options?: TReadOptions): Promise<TOrganizationName[]>;
  listAllOrgNames(options?: TReadOptions): Promise<TOrganizationName[]>;
  // Ordered by name.
  listRootOrganizations(query: TListRootOrganizationsQuery, options?: TReadOptions): Promise<TOrganizationPage>;
  // Any org, root or sub-org, with its own row's columns.
  findWithAuthMethod(orgId: string, options?: TReadOptions): Promise<TOrganizationWithAuthMethod | null>;
  // Root orgs only: a sub-org id gives null.
  findRootWithAuthMethod(orgId: string, options?: TReadOptions): Promise<TOrganizationWithAuthMethod | null>;
  // Root orgs only: a sub-org may reuse a root org's slug, and is never returned.
  findRootBySlugWithAuthMethod(slug: string, options?: TReadOptions): Promise<TOrganizationWithAuthMethod | null>;
  findSubOrg(rootOrgId: string, subOrgId: string, options?: TReadOptions): Promise<TOrganizationRow | null>;
  // Newest PAM project. Reads projects, which Projects will own.
  findLatestPamProjectId(orgId: string, options?: TReadOptions): Promise<string | null>;
  // One row per role of each direct root org membership, invitations included.
  listUserOrganizations(userId: string, options?: TReadOptions): Promise<TUserOrganization[]>;
  // Direct root org memberships only. Sub-orgs can be reached directly or through a group.
  listUserOrganizationsWithSubOrgs(userId: string, options?: TReadOptions): Promise<TOrganizationWithSubOrgs[]>;
  // Only orgs the user still holds an accepted, active membership in.
  countJoinedRootOrgsCreatedBy(userId: string, options?: TReadOptions): Promise<number>;
  // Counts accepted, active, non-ghost users with a direct membership in the org. Null when the org doesn't exist.
  findAgeAndMemberCount(orgId: string, options?: TReadOptions): Promise<TOrganizationAgeAndMembers | null>;
  // The org's own session lifetime setting. Null when it has none or doesn't exist.
  findUserTokenExpiration(orgId: string, options?: TReadOptions): Promise<string | null>;
  // Null when the org doesn't exist.
  findSettings(orgId: string, options?: TReadOptions): Promise<TOrganizationSettings | null>;
  // A built-in role slug or a custom role's id. Null when the org doesn't exist.
  findDefaultMembershipRole(orgId: string, options?: TReadOptions): Promise<string | null>;
  // The MFA settings of the org's root, whichever org of the tree is given. Null when the org doesn't exist.
  findRootMfaSettings(orgId: string, options?: TReadOptions): Promise<TOrgMfaSettings | null>;
  // The root orgs enforcing MFA among those the user belongs to: an active membership that is accepted or has no
  // status, held directly or through a group, in the root or any org under it.
  listMfaEnforcingRootOrgsForUser(userId: string, options?: TReadOptions): Promise<TOrgMfaSettings[]>;
  // Root orgs the user actively belongs to (a membership that is not invited) where nobody else can sign in: no other
  // non-ghost user holds such a membership in the org or any org under it, directly or through a group.
  listOrgsWhereUserIsLastMember(userId: string, options?: TReadOptions): Promise<TOrgIdAndName[]>;
  // Orgs and sub-orgs where the user's own membership (not invited) holds the permanent admin role and no other user
  // membership holds it actively.
  listOrgsWhereUserIsLastAdmin(userId: string, options?: TReadOptions): Promise<TOrganizationName[]>;
  insert(organization: Organization): Promise<TOrganizationRow>;
  insertSubOrganization(subOrg: TNewSubOrganizationRow): Promise<TOrganizationRow>;
  // Null when the org doesn't exist.
  renameSubOrganization(id: string, changes: { name?: string; slug?: string }): Promise<TOrganizationRow | null>;
  // Null when the org doesn't exist.
  deleteById(orgId: string): Promise<TOrganizationRow | null>;
  // Null when the org doesn't exist.
  // Null unless the org is still on the old privilege system.
  markPrivilegeSystemUpgraded(
    orgId: string,
    { initiatedByUsername, at }: { initiatedByUsername: string; at: Date }
  ): Promise<TOrganizationRow | null>;
};

// Frozen keys a legacy writer may still take; see data-access/organization-locks.ts.
export type TOrganizationLocks = {
  // Doesn't wait: false when another transaction holds it.
  tryLockOrganizationCreation(userId: string): Promise<boolean>;
  // Waited on: every invite that counts the org's seats takes it before counting.
  lockInviteSeats(orgId: string): Promise<void>;
};

// Per process and short-lived, for actors the org's sign-in policy never applies to.
export type TActorOrgCache = {
  getOrLoad(orgId: string, load: () => Promise<TActorOrg | null>): Promise<TActorOrg | null>;
};

// Null orgId = whole instance.
export type TBillableActorStore = {
  countBillableOrgActors(orgId: string | null, options?: TReadOptions): Promise<{ users: number; identities: number }>;
  getBillableIdentityOwnershipBreakdown(orgId: string | null, options?: TReadOptions): Promise<TIdentityOwnership[]>;
  // Everyone holding one of the org's identity seats: every non-ghost user with an org membership, accepted or still
  // invited, plus every machine identity created in the org or its sub-orgs. Read on the store's connection, so a
  // caller counting under a lock sees its own transaction.
  countSeatHolders(orgId: string): Promise<number>;
};

export type TOrganizationsStores = {
  organizationStore: TOrganizationStore;
  billableActorStore: TBillableActorStore;
  organizationLocks: TOrganizationLocks;
  locks: TStoreLocks;
};

export type TSubOrgListQuery = {
  rootOrgId: string;
  // Only sub-orgs the actor is a member of, directly or through a group.
  accessibleTo?: { actorType: ActorType; actorId: string };
  // Case-insensitive match on the name.
  search?: string;
  orderBy?: string;
  orderDirection?: OrderByDirection;
  limit?: number;
  offset?: number;
};

export type TSubOrgStoreListQuery = Omit<TSubOrgListQuery, "accessibleTo"> & {
  // Only these orgs. Ids outside the root never match.
  orgIds?: string[];
};

// Read-only. OrganizationStore writes sub-org rows.
export type TSubOrgStore = {
  findInRoot(input: { rootOrgId: string; id: string }, options?: TReadOptions): Promise<TSubOrganization | null>;
  findByParentAndSlug(
    input: { parentOrgId: string; slug: string },
    options?: TReadOptions
  ): Promise<TSubOrganization | null>;
  list(
    query: TSubOrgStoreListQuery,
    options?: TReadOptions
  ): Promise<{ subOrgs: TSubOrganization[]; totalCount: number }>;
};
