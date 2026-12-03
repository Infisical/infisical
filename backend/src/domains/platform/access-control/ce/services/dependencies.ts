import { AccessScope, TGroups } from "@app/db/schemas";
import { Actor, TGroupMemberKind, TPrincipalActor, TPrivilegeHolderKind } from "@app/domains/lib/actor-context";
import { TReadOptions } from "@app/domains/lib/data-access";
import { TStoreLocks, TTransaction } from "@app/domains/lib/transactions";
import { OrderByDirection } from "@app/lib/types";

import { ActorGrants } from "../models/actor-grants";
import { GroupMember } from "../models/group-member";
import { Membership, TMembershipScope } from "../models/membership";
import { Privilege } from "../models/privilege";
import { ProjectMemberGrants } from "../models/project-member-grants";
import { Role } from "../models/role";

// What the session check needs of an org membership: whether it lets the actor in.
export type TEffectiveOrgMembership = { id: string; isActive: boolean; status: string | null };

// One of the user's own org memberships (root or sub-org), whatever its status, as the sign-in history reads it.
export type TUserOrgMembership = {
  orgId: string;
  status: string | null;
  isActive: boolean;
  lastLoginAuthMethod: string | null;
  updatedAt: Date;
};

// A pending org invitation; inviteEmail is the address it went to.
export type TDueInvitation = { membershipId: string; orgId: string; userId: string; inviteEmail: string | null };

export type TGrantScope = TMembershipScope;

export type TGroup = Pick<TGroups, "id" | "orgId" | "name" | "slug">;

// Held directly or through one of the actor's groups.
export type TActorMembership = { actor: TPrincipalActor; membership: Membership };

export type TRoleOwner = { orgId: string } | { projectId: string };

// Read-only over every table Access Control owns. One store so a check doesn't pay extra DB round trips.
export type TGrantStore = {
  // Memberships (direct or via groups) with roles, org/project privileges (never folder grants), attributes and an
  // identity's name.
  // At a resource scope: active memberships only, no privileges.
  findActorGrants(actor: TPrincipalActor, scope: TGrantScope, options?: TReadOptions): Promise<ActorGrants>;
  // Covers the project, its resources and its org. Changes on any membership, role assignment, custom role,
  // privilege or attribute change, when an identity is renamed, and when a temporary grant ends.
  findGrantsFingerprint(
    actor: TPrincipalActor,
    scope: { orgId: string; projectId: string },
    options?: TReadOptions
  ): Promise<string>;
  // All memberships (users, identities, groups) with roles, plus project-wide privileges and direct members'
  // attributes. Active or not.
  findProjectMemberGrants(
    scope: { orgId: string; projectId: string },
    options?: TReadOptions
  ): Promise<ProjectMemberGrants>;
  // The actor's own folder grants in a project, active or not.
  findFolderGrants(input: { actor: TPrincipalActor; projectId: string }, options?: TReadOptions): Promise<Privilege[]>;
  // Every user's and identity's folder grants, active or not.
  findProjectFolderGrants(input: { projectId: string }, options?: TReadOptions): Promise<Privilege[]>;
  // Direct or via groups, active or not.
  findResourceMembershipsForActor(
    input: { actor: TPrincipalActor; projectId: string; resourceType: string },
    options?: TReadOptions
  ): Promise<Membership[]>;
  // Fixed number of queries. A group's membership comes back once per requested actor in that group.
  findResourceMembershipsForActors(
    input: { actors: TPrincipalActor[]; projectId: string; resourceTypes: string[] },
    options?: TReadOptions
  ): Promise<TActorMembership[]>;
  // Slugs with no custom role are left out.
  findRolesBySlugs(input: { owner: TRoleOwner; slugs: string[] }, options?: TReadOptions): Promise<Role[]>;
  findGroupsByIds(ids: string[], options?: TReadOptions): Promise<TGroup[]>;
};

// Custom roles by owner, for managing them. The grant hot path reads them through TGrantStore.
export type TRoleStore = {
  findById(owner: TRoleOwner, id: string, options?: TReadOptions): Promise<Role | null>;
  findBySlug(owner: TRoleOwner, slug: string, options?: TReadOptions): Promise<Role | null>;
  // A project's custom role by id alone, whichever project owns it.
  findProjectRole(id: string, options?: TReadOptions): Promise<Role | null>;
  // By slug.
  listByOwner(owner: TRoleOwner, options?: TReadOptions): Promise<Role[]>;
  // Every custom role of these projects, in one query.
  listByProjects(projectIds: string[], options?: TReadOptions): Promise<Role[]>;
  // Membership role assignments using it, in any scope.
  countAssignments(roleId: string, options?: TReadOptions): Promise<number>;
  // Each returns the stored row. insert and save refuse a slug the owner already uses; delete refuses a role still
  // referenced.
  insert(role: Role): Promise<Role>;
  save(role: Role): Promise<Role>;
  delete(role: Role): Promise<Role>;
};

export type TActorGrantsCache = {
  getOrLoad(input: {
    actor: TPrincipalActor;
    projectId: string;
    fingerprint: () => Promise<string>;
    load: () => Promise<ActorGrants>;
  }): Promise<ActorGrants>;
  // Fingerprint of what getOrLoad serves now: the live marker's, otherwise a fresh one.
  readFingerprint(input: {
    actor: TPrincipalActor;
    projectId: string;
    fingerprint: () => Promise<string>;
  }): Promise<string>;
};

// Frozen advisory locks (see data-access/access-control-locks.ts). Only on the stores a `run` hands out.
export type TAccessControlLocks = {
  // Serializes admin changes in one org or project, so two removals can't both pass the last-admin count.
  lastAdmin(scope: "org" | "project", scopeId: string): Promise<void>;
  // The tenant lock, then each actor's lock in sorted order: what every grant and the org-access reconcile take, so
  // access removed at the same time is caught by one of them.
  orgAccess(input: { rootOrgId: string; actorIds: string[] }): Promise<void>;
};

export type TMembershipStore = {
  findByActors(scope: TMembershipScope, actors: Actor[], options?: TReadOptions): Promise<Membership[]>;
  findById(id: string, options?: TReadOptions): Promise<Membership | null>;
  // The memberships with these ids in the scope, of one actor kind when given; missing ids are left out.
  findByIds(
    scope: TMembershipScope,
    ids: string[],
    filter?: { actorType?: Actor["type"] },
    options?: TReadOptions
  ): Promise<Membership[]>;
  // The actor's own memberships carrying the project, at project or resource scope, active or not; groups not followed.
  findDirectInProject(
    input: { orgId: string; projectId: string; actor: Actor },
    options?: TReadOptions
  ): Promise<Membership[]>;
  listByScope(
    scope: TMembershipScope,
    filter: { actorType?: Actor["type"] },
    options?: TReadOptions
  ): Promise<Membership[]>;
  // Org: active users holding the built-in role permanently (groups and identities don't keep an org administered).
  // Project: any active actor holding it permanently or until a future end time.
  countLiveRoleHolders(
    input: { scope: TAdminCountScope; role: string; excludeMembershipIds?: string[]; onlyMembershipIds?: string[] },
    options?: TReadOptions
  ): Promise<number>;
  // Grantable now: an active direct org membership, or no direct one and an active group holding one.
  findActorsWithActiveOrgAccess(
    input: { orgId: string; userIds: string[]; identityIds: string[] },
    options?: TReadOptions
  ): Promise<{ userIds: Set<string>; identityIds: Set<string> }>;
  // Any org membership, direct or through a group, whatever its status: what the org-access reconcile keeps.
  findActorsWithOrgAccess(
    input: { orgId: string; userIds: string[]; identityIds: string[] },
    options?: TReadOptions
  ): Promise<{ userIds: Set<string>; identityIds: Set<string> }>;
  // A page of the live projects in these orgs that the actor holds a project membership in, directly or through one of
  // its groups, whatever the membership's state (what the project listings have always counted), by name then id,
  // with the total. Without a limit, every such project.
  pageReachableProjects(
    input: TReachableProjectsPage,
    options?: TReadOptions
  ): Promise<{ projectIds: string[]; totalCount: number }>;
  // The actor's own org membership, or else one of its groups', in one query and without roles. Status accepted or
  // unset unless anyStatus. Null when neither exists.
  findEffectiveOrgMembership(
    input: { actor: TPrincipalActor; orgId: string; anyStatus?: boolean },
    options?: TReadOptions
  ): Promise<TEffectiveOrgMembership | null>;
  // The user's own org-scope memberships, root and sub-orgs, whatever their status. Groups are not followed.
  listUserOrgMemberships(userId: string, options?: TReadOptions): Promise<TUserOrgMembership[]>;
  // The actor's org memberships in these orgs, its own and its groups', whose status is accepted or unset.
  findOrgMembershipsReaching(
    input: { actor: TPrincipalActor; orgIds: string[] },
    options?: TReadOptions
  ): Promise<Membership[]>;
  // Of these projects, those the actor itself holds a project membership in, active or not, in the order given.
  filterDirectProjectMemberships(
    input: { orgId: string; actor: Actor; projectIds: string[] },
    options?: TReadOptions
  ): Promise<string[]>;
  // The groups the user is in that hold a membership in the org (its own groups and those linked from its root).
  findUserGroupsInOrg(input: { orgId: string; userId: string }, options?: TReadOptions): Promise<TGroup[]>;
  saveProjectFavorites(membership: Membership): Promise<void>;
  // Stamps the sign-in on the user's own org membership. Nothing happens without one.
  recordUserLogin(input: { userId: string; orgId: string; authMethod: string; at: Date }): Promise<void>;
  // Sets the user's own org membership to accepted: only an invited one when onlyIfInvited, else whatever its status.
  // Nothing happens without one.
  acceptUserInvitation(input: { userId: string; orgId: string; onlyIfInvited: boolean }): Promise<void>;
  // Pending org invitations due a reminder at `now`: never reminded and sent between a week and 360 days ago, or last
  // reminded over a week ago and sent within the last 30 days. Users only. Read from the replica.
  listInvitationsDue(now: Date, options?: TReadOptions): Promise<TDueInvitation[]>;
  // Stamps lastInvitedAt on these user org memberships.
  markInvited(input: { membershipIds: string[]; at: Date }): Promise<void>;
  listGroupMemberships(
    scope: TGroupMembershipScope,
    filter: TGroupMembershipFilter,
    options?: TReadOptions
  ): Promise<{ memberships: TGroupMembershipView[]; totalCount: number }>;
  findGroupMembership(
    scope: TGroupMembershipScope,
    groupId: string,
    options?: TReadOptions
  ): Promise<TGroupMembershipView | null>;
  insert(membership: Membership): Promise<void>;
  // Writes isActive, status and replaces the role assignments.
  // Returns the row as saved, so its updatedAt reflects the write.
  save(membership: Membership): Promise<Membership>;
  deleteByIds(ids: string[]): Promise<void>;
  // The actors' project memberships in any project of these orgs, with their roles. Returns what it deleted.
  deleteProjectMembershipsInOrgs(input: TOrgActors): Promise<Membership[]>;
  // The actors' resource memberships under any resource of these projects. Returns what it deleted.
  deleteResourceMembershipsInProjects(input: TProjectResourceActors): Promise<Membership[]>;
  // The actors' resource memberships anywhere in the orgs' projects.
  deleteResourceMembershipsInOrgs(input: TOrgActors): Promise<Membership[]>;
  // FOR UPDATE in id order, so a grant and a removal can't deadlock on two rows. Returns the ids still present.
  lockByIds(ids: string[]): Promise<string[]>;
};

// Users and identities across one or more orgs, for an org exit.
export type TOrgActors = { orgIds: string[]; userIds: string[]; identityIds: string[] };

// Actors whose resource memberships under these projects go when they leave the projects.
export type TProjectResourceActors = {
  projectIds: string[];
  userIds?: string[];
  identityIds?: string[];
  groupIds?: string[];
};

export type TAdminCountScope = { scope: "org"; orgId: string } | { scope: "project"; projectId: string };

export type TReachableProjectsPage = {
  actor: TPrincipalActor;
  orgIds: string[];
  type?: string;
  limit?: number;
  offset?: number;
};

// A user's or identity's additional privileges in one project. Folder grants live in the same table but are the
// folder-permission service's, so none of these find, change or delete one.
export type TActorPrivilegeScope = { projectId: string; actor: Actor<TPrivilegeHolderKind> };

export type TPrivilegeApprovalStatus = {
  isLinkedToAccessApproval: boolean;
  accessApprovalRequestId: string | null;
  policyApproverUserIds: string[];
};

export type TPrivilegeStore = {
  // Any privilege, folder grants included: callers that only have the id need to tell whose it is.
  findById(id: string, options?: TReadOptions): Promise<Privilege | null>;
  // Any actor's privilege with the name in the project, folder grants included.
  findByNameInProject(input: { projectId: string; name: string }, options?: TReadOptions): Promise<Privilege | null>;
  // includeFolderGrants: a new privilege's name must not repeat any of the actor's privileges in the project.
  findForActor(
    input: TActorPrivilegeScope & ({ id: string } | { name: string }) & { includeFolderGrants?: boolean },
    options?: TReadOptions
  ): Promise<Privilege | null>;
  listForActor(input: TActorPrivilegeScope, options?: TReadOptions): Promise<Privilege[]>;
  // Declared exception: reads the secret access approval request and policy approvers behind each privilege, until
  // Approvals exposes them.
  listForActorWithApprovalStatus(
    input: TActorPrivilegeScope,
    options?: TReadOptions
  ): Promise<{ privilege: Privilege; approval: TPrivilegeApprovalStatus }[]>;
  isLinkedToAccessApproval(id: string, options?: TReadOptions): Promise<boolean>;
  // Return the stored row, with the timestamps Postgres set.
  insert(privilege: Privilege): Promise<Privilege>;
  save(privilege: Privilege): Promise<Privilege>;
  // Also revokes the approval grant behind it while active (the grantId foreign key only nulls itself).
  deleteById(id: string): Promise<Privilege | null>;
  // Deletes the actor's additional privileges held at the scope (project: the project's, org: the org's) and revokes
  // the approval grants behind them. Returns how many were deleted.
  deleteForActorInScope(input: { scope: TMembershipScope; actor: Actor }): Promise<number>;
  // The actors' privileges in these projects, folder grants included, revoking their approval grants.
  // The actors' privileges in every project of the orgs, pending deletion included.
  deleteForActorsInOrgs(input: { orgIds: string[]; userIds: string[]; identityIds: string[] }): Promise<number>;
  // The actors' privileges, folder grants included, in the orgs' projects they no longer reach (no project membership
  // of their own or through a group), revoking their approval grants. Returns how many were deleted.
  deleteUnreachableForActorsInOrgs(input: TOrgActors): Promise<number>;
};

export type TGroupMemberStore = {
  // The group's rows for these actors, pending ones included.
  findMembers(
    input: { groupId: string; actors: Actor<TGroupMemberKind>[] },
    options?: TReadOptions
  ): Promise<GroupMember[]>;
  // The org that owns the group and every org it is linked into, for the removed event.
  findGroupOrgIds(groupId: string, options?: TReadOptions): Promise<string[]>;
  insert(members: GroupMember[]): Promise<void>;
  // Returns the rows it deleted.
  removeMembers(input: { groupId: string; actors: Actor<TGroupMemberKind>[] }): Promise<GroupMember[]>;
  // Only groups these orgs own: a root org's group linked into a sub-org is the root's to manage.
  removeFromGroupsOwnedByOrgs(input: TOrgActors): Promise<void>;
};

// identity_metadata: the attributes a user or identity holds in one org.
export type TIdentityAttributeStore = {
  replace(input: {
    orgId: string;
    actor: TPrincipalActor;
    attributes: { key: string; value: string }[];
  }): Promise<void>;
  deleteForActor(input: { orgId: string; actor: TPrincipalActor }): Promise<void>;
};

// Scopes a group can hold a membership in, for the group membership listings.
export type TGroupMembershipScope =
  | { scope: AccessScope.Organization; orgId: string }
  | { scope: AccessScope.Project; orgId: string; projectId: string };

export enum GroupMembershipOrderBy {
  Name = "name",
  Slug = "slug",
  Role = "role"
}

export type TGroupMembershipFilter = {
  limit?: number;
  offset?: number;
  // Group name contains this, case-insensitively.
  search?: string;
  // A built-in role slug or a custom role's slug.
  roles?: string[];
  orderBy?: GroupMembershipOrderBy;
  orderDirection?: OrderByDirection;
};

export type TGroupMembershipRoleView = {
  id: string;
  role: string;
  customRoleSlug: string | null;
  customRoleName: string | null;
  isTemporary: boolean;
  temporaryMode: string | null;
  temporaryRange: string | null;
  temporaryAccessStartTime: Date | null;
  temporaryAccessEndTime: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

// A group's membership in a scope with the group's name and its roles, read-only, for listings.
export type TGroupMembershipView = {
  id: string;
  groupId: string;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
  group: { id: string; name: string; slug: string; orgId?: string };
  roles: TGroupMembershipRoleView[];
};

// A group's role in its org as group management reads it: the slug for a built-in role, or "custom" with the role.
export type TOrgGroupRole = {
  id: string;
  role: string;
  customRoleId: string | null;
  customRoleSlug: string | null;
  customRoleName: string | null;
  isTemporary: boolean;
  temporaryAccessEndTime: Date | null;
};

// A group with a membership in the org (its own, or a root org's group linked into a sub-org), and that membership's
// roles.
export type TOrgGroup = { group: TGroups; membershipId: string; roles: TOrgGroupRole[] };

// The org role a group is given: a built-in slug, or a custom role's slug and id.
export type TGroupRoleInput = { slug: string; customRoleId: string | null };

// Groups (EE): creating, renaming and changing a group's org role. Implemented in ee/ and wired in domains.ts; the
// scope owner authorizes first.
export type TGroupManagementService = {
  // Creates the group owned by the org and its org membership with the role, in one transaction. Refuses a name or slug
  // another group of the org uses.
  createGroup(input: { orgId: string; name: string; slug: string; role: TGroupRoleInput }): Promise<TGroups>;
  // Renames the group and replaces its org membership's role, either or both, in one transaction. Returns the group
  // as stored after the change.
  updateGroup(input: {
    orgId: string;
    groupId: string;
    rename?: { name?: string; slug?: string };
    role?: TGroupRoleInput;
  }): Promise<TGroups>;
  findOrgGroup(input: { orgId: string; groupId: string }): Promise<TOrgGroup | null>;
  // One entry per role of each group's org membership.
  listOrgGroups(orgId: string, options?: TReadOptions): Promise<(TGroups & { role: string; roleId: string | null })[]>;
  within(tx: TTransaction): TGroupManagementTransaction;
};

// What SCIM does to a group inside its own transaction, so the group, its members, its name and the role mapping
// that follows the name commit together. No network, no cache.
export type TGroupManagementTransaction = {
  // As createGroup, on the caller's transaction.
  createGroup(input: { orgId: string; name: string; slug: string; role: TGroupRoleInput }): Promise<TGroups>;
  // Refuses a name another group of the org uses. Returns the group as stored.
  renameGroup(input: { groupId: string; name: string }): Promise<TGroups>;
};

export type TAccessControlStores = {
  membershipStore: TMembershipStore;
  privilegeStore: TPrivilegeStore;
  groupMemberStore: TGroupMemberStore;
  identityAttributeStore: TIdentityAttributeStore;
  grantStore: TGrantStore;
  roleStore: TRoleStore;
  accessControlLocks: TAccessControlLocks;
  locks: TStoreLocks;
};
