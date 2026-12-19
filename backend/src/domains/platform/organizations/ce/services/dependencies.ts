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

// The org's own AI model: an Anthropic App Connection and a model ID, both null when AI is off. Read and written only
// for the AI domain, which decides whether the connection is usable.
export type TOrgAiSettings = {
  connectionId: string | null;
  model: string | null;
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
  requireGatewayPools: boolean;
};

// rootOrgId is null for a root org.
export type TOrganizationName = { id: string; name: string; rootOrgId: string | null };

// A root org and the ids of every org in its tree, the root's own included.
export type TOrgTree = { id: string; name: string; orgIds: string[] };

// search matches name or slug, case-insensitively and literally.
export type TListRootOrganizationsQuery = { search?: string; limit: number; offset: number };

export type TOrganizationPage = { organizations: TOrganization[]; totalCount: number };

// The whole org row as the API returns it, columns other domains own included (see ../../AGENTS.md). Read-only and
// only for responses: decide on the Organization model, or ask the domain that owns the column.
export type TOrganizationView = TOrganizations;

// userRole and userStatus come from the user's direct membership.
export type TUserOrganization = TOrganizationView & {
  userRole: string;
  userStatus: string | null;
  userJoinedAt: Date;
};

export type TSubOrganizationSummary = { id: string; name: string; slug: string; userJoinedAt: Date | null };

export type TOrganizationWithSubOrgs = TOrganizationView & {
  userJoinedAt: Date | null;
  subOrganizations: TSubOrganizationSummary[];
};

export type TOrganizationStore = {
  findRootOrgId(orgId: string, options?: TReadOptions): Promise<string | null>;
  // The instance's first top-level org: what a self-hosted license locked to one instance binds to.
  findOldestRootOrgId(options?: TReadOptions): Promise<string | null>;
  findById(orgId: string, options?: TReadOptions): Promise<TOrganization | null>;
  listByIds(orgIds: string[], options?: TReadOptions): Promise<TOrganization[]>;
  findBySlug(slug: string, options?: TReadOptions): Promise<TOrganization | null>;
  // Includes the root org's sign-in policy.
  findActorOrg(orgId: string, options?: TReadOptions): Promise<TActorOrg | null>;
  // The org's root and every org under it, whichever org of the tree is given.
  listOrgTreeNames(orgId: string, options?: TReadOptions): Promise<TOrganizationName[]>;
  listAllOrgNames(options?: TReadOptions): Promise<TOrganizationName[]>;
  // Missing orgs are left out.
  listNamesByIds(orgIds: string[], options?: TReadOptions): Promise<TOrganizationName[]>;
  // The trees of the root orgs among orgIds. Sub-org ids and missing orgs are left out.
  listRootTrees(orgIds: string[], options?: TReadOptions): Promise<TOrgTree[]>;
  // Ordered by name.
  listRootOrganizations(query: TListRootOrganizationsQuery, options?: TReadOptions): Promise<TOrganizationPage>;
  // Any org, root or sub-org.
  find(orgId: string, options?: TReadOptions): Promise<Organization | null>;
  // Root orgs only: a sub-org id gives null.
  findRoot(orgId: string, options?: TReadOptions): Promise<Organization | null>;
  // Root orgs only: a sub-org may reuse a root org's slug, and is never returned.
  findRootBySlug(slug: string, options?: TReadOptions): Promise<Organization | null>;
  findView(orgId: string, options?: TReadOptions): Promise<TOrganizationView | null>;
  // Root orgs and sub-orgs alike. Missing orgs are left out.
  listViewsByIds(orgIds: string[], options?: TReadOptions): Promise<TOrganizationView[]>;
  // The roots of the given orgs that enforce MFA, once each.
  listMfaEnforcingRoots(orgIds: string[], options?: TReadOptions): Promise<TOrgMfaSettings[]>;
  listRootOrgIdsCreatedBy(userId: string, options?: TReadOptions): Promise<string[]>;
  // Null when the org doesn't exist.
  findCreatedAt(orgId: string, options?: TReadOptions): Promise<Date | null>;
  // The org's own session lifetime setting. Null when it has none or doesn't exist.
  findUserTokenExpiration(orgId: string, options?: TReadOptions): Promise<string | null>;
  // Null when the org doesn't exist.
  findSettings(orgId: string, options?: TReadOptions): Promise<TOrganizationSettings | null>;
  // A built-in role slug or a custom role's id. Null when the org doesn't exist.
  findDefaultMembershipRole(orgId: string, options?: TReadOptions): Promise<string | null>;
  // The MFA settings of the org's root, whichever org of the tree is given. Null when the org doesn't exist.
  findRootMfaSettings(orgId: string, options?: TReadOptions): Promise<TOrgMfaSettings | null>;
  // The org's own AI settings, not its root's. Null when the org doesn't exist.
  findAiSettings(orgId: string, options?: TReadOptions): Promise<TOrgAiSettings | null>;
  // Only the two AI columns. False when the org doesn't exist.
  saveAiSettings(orgId: string, settings: TOrgAiSettings): Promise<boolean>;
  // Root org or sub-org.
  insert(organization: Organization): Promise<Organization>;
  // Name and slug in one statement. Null when the sub-org doesn't exist.
  renameSubOrganization(id: string, changes: { name?: string; slug?: string }): Promise<Organization | null>;
  // The deleted row, as the API returns it. Null when the org doesn't exist.
  deleteById(orgId: string): Promise<TOrganizationView | null>;
  // Compare and swap: false when another request upgraded it first.
  savePrivilegeSystemUpgrade(organization: Organization): Promise<boolean>;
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
  // At any depth under the root; the first match when nested sub-orgs reuse a slug.
  findInRootBySlug(
    input: { rootOrgId: string; slug: string },
    options?: TReadOptions
  ): Promise<TSubOrganization | null>;
  list(
    query: TSubOrgStoreListQuery,
    options?: TReadOptions
  ): Promise<{ subOrgs: TSubOrganization[]; totalCount: number }>;
};
