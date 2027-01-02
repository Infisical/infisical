import { AccessScope, TMemberships } from "@app/db/schemas";
import {
  Actor,
  TGroupMemberKind,
  TPrincipalActor,
  TPrincipalActorKind,
  TPrivilegeHolderKind
} from "@app/domains/lib/actor-context";
import { TReadOptions } from "@app/domains/lib/data-access";
import { TStoreLocks, TTransaction } from "@app/domains/lib/transactions";
import { OrderByDirection } from "@app/lib/types";

import { ActorGrants } from "../models/actor-grants";
import { Group } from "../models/group";
import { GroupMember } from "../models/group-member";
import { Membership, TMembershipScope } from "../models/membership";
import { Privilege } from "../models/privilege";
import { ProjectMemberGrants } from "../models/project-member-grants";
import { Role, TRoleOwner } from "../models/role";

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

// An org-scope row the actor holds itself (viaGroupId null) or through one of its groups, whatever its status or active
// flag. roles is the stored role column of each role row ("custom" for a custom role).
export type TReachingOrgMembership = {
  orgId: string;
  viaGroupId: string | null;
  status: string | null;
  isActive: boolean;
  createdAt: Date;
  roles: string[];
};

// A page of user ids in ascending order, after afterUserId when given.
export type TUserIdPage = { afterUserId?: string; limit: number };

// A pending org invitation; inviteEmail is the address it went to.
export type TDueInvitation = { membershipId: string; orgId: string; userId: string; inviteEmail: string | null };

export type TGrantScope = TMembershipScope;

// Held directly or through one of the actor's groups.
export type TOrgRoleAssignee = { orgId: string; userId: string };

export type TActorMembership = { actor: TPrincipalActor; membership: Membership };

export type { TRoleOwner };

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
  // Direct or via groups, active or not, on any of the resource types.
  findResourceMembershipsForActor(
    input: { actor: TPrincipalActor; projectId: string; resourceTypes: string[] },
    options?: TReadOptions
  ): Promise<Membership[]>;
  // Fixed number of queries. A group's membership comes back once per requested actor in that group.
  findResourceMembershipsForActors(
    input: { actors: TPrincipalActor[]; projectId: string; resourceTypes: string[] },
    options?: TReadOptions
  ): Promise<TActorMembership[]>;
  // Slugs with no custom role are left out.
  findRolesBySlugs(input: { owner: TRoleOwner; slugs: string[] }, options?: TReadOptions): Promise<Role[]>;
  findGroupsByIds(ids: string[], options?: TReadOptions): Promise<Group[]>;
};

// For managing roles. The grant hot path reads them through TGrantStore.
export type TRoleStore = {
  findById(owner: TRoleOwner, id: string, options?: TReadOptions): Promise<Role | null>;
  findBySlug(owner: TRoleOwner, slug: string, options?: TReadOptions): Promise<Role | null>;
  // Any project's role, by id alone.
  findProjectRole(id: string, options?: TReadOptions): Promise<Role | null>;
  // Ordered by slug.
  listByOwner(owner: TRoleOwner, options?: TReadOptions): Promise<Role[]>;
  // One query.
  listByProjects(projectIds: string[], options?: TReadOptions): Promise<Role[]>;
  // Any scope.
  countAssignments(roleId: string, options?: TReadOptions): Promise<number>;
  countOrgRolesInOrgTree(rootOrgId: string, options?: TReadOptions): Promise<number>;
  countProjectRoles(projectId: string, options?: TReadOptions): Promise<number>;
  // insert and save refuse a slug the owner already uses. delete refuses a role still referenced.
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
  lastAdmin(scope: "org" | "project" | "resource", scopeId: string): Promise<void>;
  // Tenant lock, then each actor's in sorted order. Grants and the org-access reconcile both take it, so one of them
  // catches access removed at the same time.
  orgAccess(input: { rootOrgId: string; actorIds: string[] }): Promise<void>;
};

export type TMembershipStore = {
  findByActors(scope: TMembershipScope, actors: Actor[], options?: TReadOptions): Promise<Membership[]>;
  findById(id: string, options?: TReadOptions): Promise<Membership | null>;
  // Missing ids are left out.
  findByIds(
    scope: TMembershipScope,
    ids: string[],
    filter?: { actorType?: Actor["type"] },
    options?: TReadOptions
  ): Promise<Membership[]>;
  // Project and resource scope, active or not. Groups not followed.
  findDirectInProject(
    input: { orgId: string; projectId: string; actor: Actor },
    options?: TReadOptions
  ): Promise<Membership[]>;
  listByScope(
    scope: TMembershipScope,
    filter: { actorType?: Actor["type"] },
    options?: TReadOptions
  ): Promise<Membership[]>;
  // Active memberships in the scope holding the role, as `holders` says who counts.
  countLiveRoleHolders(
    input: {
      scope: TAdminCountScope;
      role: string;
      holders: TRoleHolderRule;
      excludeMembershipIds?: string[];
      onlyMembershipIds?: string[];
    },
    options?: TReadOptions
  ): Promise<number>;
  // An active direct org membership, or none and an active group with one.
  findActorsWithActiveOrgAccess(
    input: { orgId: string; userIds: string[]; identityIds: string[] },
    options?: TReadOptions
  ): Promise<{ userIds: Set<string>; identityIds: Set<string> }>;
  // Every identity findActorsWithActiveOrgAccess would return for the org.
  listIdentitiesWithActiveOrgAccess(orgId: string, options?: TReadOptions): Promise<Set<string>>;
  // Identities with a row of their own in the scope, active or not and whatever its roles; groups don't count. With
  // identityIds, only those of them.
  listDirectIdentityIds(
    scope: TMembershipScope,
    filter: { identityIds?: string[] },
    options?: TReadOptions
  ): Promise<Set<string>>;
  // Distinct identities with an active row in any of these projects, their own or one held by a group they are in.
  countIdentitiesInProjects(projectIds: string[], options?: TReadOptions): Promise<number>;
  // Every identity membership in the scope with every role, in assignment order; memberships without a role included.
  listScopeIdentityMemberships(
    query: TIdentityMembershipScopeQuery,
    options?: TReadOptions
  ): Promise<TIdentityMembershipDetail[]>;
  // The org rows of these identities in these orgs that have a login stamped.
  listIdentityOrgLogins(
    input: { orgIds: string[]; identityIds: string[] },
    options?: TReadOptions
  ): Promise<TIdentityOrgLogin[]>;
  // Of these users, those whose org row with status accepted or unset is active: their own such row decides, and
  // without one any active such group row does. Pass a page of ids, not an unbounded list.
  findUsersWithActiveOrgMembership(
    input: { orgId: string; userIds: string[] },
    options?: TReadOptions
  ): Promise<Set<string>>;
  // Direct or through a group, any status. This is what the org-access reconcile keeps.
  findActorsWithOrgAccess(
    input: { orgId: string; userIds: string[]; identityIds: string[] },
    options?: TReadOptions
  ): Promise<{ userIds: Set<string>; identityIds: Set<string> }>;
  // Live projects where the actor has a project membership, direct or through a group, in any state. By name then id.
  // No limit means all of them.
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
  // Every org-scope row the actor holds, itself or through a group it is in (pending or not), whatever its status or
  // active flag.
  listOrgMembershipsReaching(actor: TPrincipalActor, options?: TReadOptions): Promise<TReachingOrgMembership[]>;
  // Users other than excludeUserId who can sign in to one of these orgs: an active org row that is not invited, their
  // own or a group's they are in (pending or not).
  pageSignInUserIds(
    input: TUserIdPage & { orgIds: string[]; excludeUserId: string },
    options?: TReadOptions
  ): Promise<string[]>;
  // The orgs where the user's own active, not invited org row holds the role permanently and no other user's active
  // org row, whatever its status, does.
  listOrgsWhereUserIsLastRoleHolder(input: { userId: string; role: string }, options?: TReadOptions): Promise<string[]>;
  // One entry per assignment of the role (temporary or expired included) on a user's own org row in these orgs whose
  // status is set and not invited, active or not. Groups are not followed. The owner names the role.
  listUserRoleAssignmentsInOrgs(
    input: { orgIds: string[]; role: string },
    options?: TReadOptions
  ): Promise<TOrgRoleAssignee[]>;
  // Users whose own org row in the org holds at least one role row (expired temporary ones count), in any status, active
  // or not. No order. Ghosts are included: the caller leaves them out through User Accounts.
  listUserMemberIdsHoldingRole(input: { orgId: string }, options?: TReadOptions): Promise<string[]>;
  // Users whose own org row in the org is accepted and active.
  countAcceptedUserMembers(orgId: string, options?: TReadOptions): Promise<number>;
  pageAcceptedUserMemberIds(input: TUserIdPage & { orgId: string }, options?: TReadOptions): Promise<string[]>;
  // How many of these orgs the user holds an accepted, active org row of its own in.
  countAcceptedUserOrgs(input: { userId: string; orgIds: string[] }, options?: TReadOptions): Promise<number>;
  // Per scope, the users and groups in it now. A user needs its own active, accepted org row and, at a project, its own
  // project row or a project row of a group it is in (isPending is not read). A group needs to be the org's own at the
  // org scope, or hold a project row at a project. Roles, temporary access and project deletion are not read. One entry
  // per scope, in order.
  findPrincipalsInScopes(scopes: TPrincipalScope[], options?: TReadOptions): Promise<TPrincipalReach[]>;
  // Which of these users and groups are in the project (users directly or via a group). Ignores status, the active
  // flag and the org.
  findProjectMemberIds(
    input: { projectId: string; userIds: string[]; groupIds: string[] },
    options?: TReadOptions
  ): Promise<{ userIds: Set<string>; groupIds: Set<string> }>;
  // The users' own org rows in the org, whatever their status or active flag. Groups are not followed.
  findOwnUserOrgMemberships(
    input: { orgId: string; userIds: string[] },
    options?: TReadOptions
  ): Promise<Map<string, TOwnOrgMembershipState>>;
  // Its own and its groups', with status accepted or unset.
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
  findUserGroupsInOrg(input: { orgId: string; userId: string }, options?: TReadOptions): Promise<Group[]>;
  // The same for several users, as group ids by user id. Users in no such group are left out.
  findGroupIdsByUserInOrg(
    input: { orgId: string; userIds: string[] },
    options?: TReadOptions
  ): Promise<Map<string, string[]>>;
  saveProjectFavorites(membership: Membership): Promise<void>;
  // Stamps the sign-in on the user's own org membership. Nothing happens without one.
  recordUserLogin(input: { userId: string; orgId: string; authMethod: string; at: Date }): Promise<void>;
  // Stamps the login on the identity's own membership where it lives: its project when projectId is set, else its
  // org. Nothing happens without one.
  recordIdentityLogin(input: {
    identityId: string;
    orgId: string;
    projectId?: string | null;
    authMethod: string;
    at: Date;
  }): Promise<void>;
  // Sets the user's own org membership to accepted: only an invited one when onlyIfInvited, else whatever its status.
  // Nothing happens without one.
  acceptUserInvitation(input: { userId: string; orgId: string; onlyIfInvited: boolean }): Promise<void>;
  // Pending org invitations due a reminder at `now`: never reminded and sent between a week and 360 days ago, or last
  // reminded over a week ago and sent within the last 30 days. Users only. Read from the replica.
  listInvitationsDue(now: Date, options?: TReadOptions): Promise<TDueInvitation[]>;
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
  // Writes isActive and status, replaces the role assignments. Returns the saved row (fresh updatedAt).
  save(membership: Membership): Promise<Membership>;
  deleteByIds(ids: string[]): Promise<void>;
  // Returns what it deleted, with roles.
  deleteProjectMembershipsInOrgs(input: TOrgActors): Promise<Membership[]>;
  // Returns what it deleted.
  deleteResourceMembershipsInProjects(input: TProjectResourceActors): Promise<Membership[]>;
  deleteResourceMembershipsInOrgs(input: TOrgActors): Promise<Membership[]>;
  // FOR UPDATE in id order, so a grant and a removal can't deadlock on two rows. Returns the ids still present.
  lockByIds(ids: string[]): Promise<string[]>;
  // FOR UPDATE on the same rows a removal locks (the user's and their groups' project rows), in id order. False when
  // the user no longer reaches the project.
  lockUserProjectMemberships(input: { projectId: string; userId: string }): Promise<boolean>;
};

export type TOrgActors = { orgIds: string[]; userIds: string[]; identityIds: string[] };

// An org (projectId null) or one of its projects, with the users and groups to check against it.
export type TPrincipalScope = { orgId: string; projectId: string | null; userIds: string[]; groupIds: string[] };

export type TPrincipalIds = { userIds: Set<string>; groupIds: Set<string> };

export type TPrincipalReach = { orgId: string; projectId: string | null } & TPrincipalIds;

export type TOwnOrgMembershipState = { isActive: boolean; status: string | null };

// What User Accounts knows about a user, which Access Control doesn't store.
export type TUserAccountState = { userId: string; isAccepted: boolean };

export type TProjectResourceActors = {
  projectIds: string[];
  userIds?: string[];
  identityIds?: string[];
  groupIds?: string[];
};

export type TAdminCountScope =
  | { scope: "org"; orgId: string }
  | { scope: "project"; projectId: string }
  | { scope: "resource"; projectId: string; resourceType: string; resourceId: string };

// Who counts as holding a role a scope must keep. The scope's owner decides, not Access Control.
export type TRoleHolderRule = {
  // Leaves out identities and groups.
  usersOnly: boolean;
  // Counts a temporary assignment until it ends. Otherwise only permanent ones count.
  countsUnexpiredTemporary: boolean;
};

export type TReachableProjectsPage = {
  actor: TPrincipalActor;
  orgIds: string[];
  type?: string;
  limit?: number;
  offset?: number;
};

// Folder grants share the table but belong to the folder-permission service. Lookups by this scope skip them by
// default.
export type TActorPrivilegeScope = { projectId: string; actor: Actor<TPrivilegeHolderKind> };

export type TPrivilegeHolderFilter = { projectId: string; userIds: string[] };

export type TPrivilegeApprovalStatus = {
  isLinkedToAccessApproval: boolean;
  accessApprovalRequestId: string | null;
  policyApproverUserIds: string[];
};

// grantIds: approval grants behind the deleted privileges. The caller reports them in the same tx so Approvals
// closes them.
export type TDeletedPrivileges = { count: number; grantIds: string[] };

export type TPrivilegeStore = {
  // Folder grants included, so a caller with only the id can tell whose it is.
  findById(id: string, options?: TReadOptions): Promise<Privilege | null>;
  // Any actor, folder grants included.
  findByNameInProject(input: { projectId: string; name: string }, options?: TReadOptions): Promise<Privilege | null>;
  // includeFolderGrants: a new privilege's name must not repeat any of the actor's privileges in the project.
  findForActor(
    input: TActorPrivilegeScope & ({ id: string } | { name: string }) & { includeFolderGrants?: boolean },
    options?: TReadOptions
  ): Promise<Privilege | null>;
  listForActor(input: TActorPrivilegeScope, options?: TReadOptions): Promise<Privilege[]>;
  // Skips folder grants, same as listForActor.
  countForActor(input: TActorPrivilegeScope, options?: TReadOptions): Promise<number>;
  // Skips folder grants, same as listForActor.
  findUserIdsWithActivePrivilege(input: TPrivilegeHolderFilter, options?: TReadOptions): Promise<Set<string>>;
  // Declared exception: reads the approval request and policy approvers behind each privilege from approval tables.
  listForActorWithApprovalStatus(
    input: TActorPrivilegeScope,
    options?: TReadOptions
  ): Promise<{ privilege: Privilege; approval: TPrivilegeApprovalStatus }[]>;
  isLinkedToAccessApproval(id: string, options?: TReadOptions): Promise<boolean>;
  // Return the stored row, with the timestamps Postgres set.
  insert(privilege: Privilege): Promise<Privilege>;
  save(privilege: Privilege): Promise<Privilege>;
  // The caller reports the deleted row's grantId (the grantId foreign key only nulls itself).
  deleteById(id: string): Promise<Privilege | null>;
  deleteForActorInScope(input: { scope: TMembershipScope; actor: Actor }): Promise<TDeletedPrivileges>;
  // Every project of the orgs, pending deletion and folder grants included.
  deleteForActorsInOrgs(input: {
    orgIds: string[];
    userIds: string[];
    identityIds: string[];
  }): Promise<TDeletedPrivileges>;
  // The actors' privileges, folder grants included, in the orgs' projects they no longer reach (no project membership
  // of their own or through a group).
  deleteUnreachableForActorsInOrgs(input: TOrgActors): Promise<TDeletedPrivileges>;
};

export type TGroupMemberStore = {
  // The group's rows for these actors, pending ones included.
  findMembers(
    input: { groupId: string; actors: Actor<TGroupMemberKind>[] },
    options?: TReadOptions
  ): Promise<GroupMember[]>;
  // Every user in the group, pending ones included, in no particular order.
  listUserIds(groupId: string, options?: TReadOptions): Promise<string[]>;
  // Every user of each group, pending ones included, in one query. A group with no users has no key.
  listUserIdsByGroupIds(groupIds: string[], options?: TReadOptions): Promise<Map<string, string[]>>;
  // Which of these groups the user is in, pending members included. One query.
  findGroupIdsOfUser(input: { userId: string; groupIds: string[] }, options?: TReadOptions): Promise<Set<string>>;
  // The org that owns the group and every org it is linked into, for the removed event.
  findGroupOrgIds(groupId: string, options?: TReadOptions): Promise<string[]>;
  insert(members: GroupMember[]): Promise<void>;
  removeMembers(input: { groupId: string; actors: Actor<TGroupMemberKind>[] }): Promise<GroupMember[]>;
  // Only groups these orgs own: a root org's group linked into a sub-org is the root's to manage.
  removeFromGroupsOwnedByOrgs(input: TOrgActors): Promise<void>;
};

// identity_metadata: the attributes a user or identity holds in one org.
export type TActorAttribute = { id: string; key: string; value: string };

export type TActorAttributes = TActorAttribute & { actorId: string };

export type TIdentityAttributeStore = {
  // Returns the rows it inserted.
  replace(input: {
    orgId: string;
    actor: TPrincipalActor;
    attributes: { key: string; value: string }[];
  }): Promise<TActorAttribute[]>;
  deleteForActor(input: { orgId: string; actor: TPrincipalActor }): Promise<void>;
  // Without orgId, every org's rows of these actors.
  listForActors(
    input: { actorType: TPrincipalActorKind; actorIds: string[]; orgId?: string },
    options?: TReadOptions
  ): Promise<TActorAttributes[]>;
};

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
  // Built-in or custom slugs.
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

// Which identity memberships of orgId to read: its org rows, and the rows of these projects ("all": every project of
// orgId). The identity listings load a whole scope, which stays small: identities are billed per seat.
export type TIdentityMembershipScopeQuery = {
  orgId: string;
  includeOrgScope: boolean;
  projectIds?: string[] | "all";
  identityId?: string;
};

export type TIdentityMembershipRoleDetail = TGroupMembershipRoleView & {
  customRoleId: string | null;
  customRoleDescription: string | null;
  customRolePermissions: unknown;
};

export type TIdentityMembershipDetail = TMemberships & { roles: TIdentityMembershipRoleDetail[] };

export type TIdentityOrgLogin = {
  identityId: string;
  orgId: string;
  lastLoginTime: Date;
  lastLoginAuthMethod: string | null;
};

// Read-only shape for listings, not a model.
export type TGroupMembershipView = {
  id: string;
  groupId: string;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
  group: { id: string; name: string; slug: string; orgId?: string };
  roles: TGroupMembershipRoleView[];
};

// role is the built-in slug, or "custom" with the customRole* fields set.
export type TOrgGroupRole = {
  id: string;
  role: string;
  customRoleId: string | null;
  customRoleSlug: string | null;
  customRoleName: string | null;
  isTemporary: boolean;
  temporaryAccessEndTime: Date | null;
};

// The org's own group, or a root org's group linked into a sub-org.
export type TOrgGroup = { group: Group; membershipId: string; roles: TOrgGroupRole[] };

// One org role of a group.
export type TOrgGroupRoleEntry = { group: Group; role: string; roleId: string | null };

// A filter on the groups an org owns. name is matched exactly, case included.
export type TOwnGroupsQuery = { orgId: string; name?: string; id?: string };

// customRoleId is null for a built-in slug.
export type TGroupRoleInput = { slug: string; customRoleId: string | null };

// Runs inside the create's tx.
export type TGroupCountCap = { rootOrgId: string; assertWithin: (used: number) => void };

// Without a slug the group derives one from its name.
export type TCreateGroupInput = {
  orgId: string;
  name: string;
  slug?: string;
  role: TGroupRoleInput;
  countCap?: TGroupCountCap;
};

// EE. Implemented in ee/ and wired in domains.ts. The scope owner authorizes first.
export type TGroupManagementService = {
  // Group and its org membership in one transaction. Refuses a name or slug another group of the org uses.
  createGroup(input: TCreateGroupInput): Promise<Group>;
  // Rename and role change in one transaction. Returns the group after the change.
  updateGroup(input: {
    orgId: string;
    groupId: string;
    rename?: { name?: string; slug?: string };
    role?: TGroupRoleInput;
  }): Promise<Group>;
  findOrgGroup(input: { orgId: string; groupId: string }): Promise<TOrgGroup | null>;
  // One entry per role of each group's org membership.
  listOrgGroups(orgId: string, options?: TReadOptions): Promise<TOrgGroupRoleEntry[]>;
  // A page of the groups the org owns (not a root org's groups linked into it), ordered by id, with how many match. A
  // limit of 0 means no limit, and an offset of 0 or less starts at the first.
  listOwnGroups(
    query: TOwnGroupsQuery & { offset: number; limit: number }
  ): Promise<{ groups: Group[]; totalCount: number }>;
  // A group the org owns. Null for any other group, a root org's group linked into it included.
  findOwnGroup(input: { orgId: string; groupId: string }): Promise<Group | null>;
  within(tx: TTransaction): TGroupManagementTransaction;
};

// What SCIM does to a group inside its own transaction, so the group, its members, its name and the role mapping
// that follows the name commit together. No network, no cache.
export type TGroupManagementTransaction = {
  createGroup(input: TCreateGroupInput): Promise<Group>;
  // Refuses a name another group of the org uses. Returns the group as stored.
  renameGroup(input: { groupId: string; name: string }): Promise<Group>;
  findOwnGroup(input: { orgId: string; groupId: string }): Promise<Group | null>;
  // The group the org owns with exactly this name, case included.
  findOwnGroupByName(input: { orgId: string; name: string }): Promise<Group | null>;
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

export type TAccessControlInstanceCounts = {
  groups: number;
  customProjectRoles: number;
  customOrgRoles: number;
  acceptedUsersByOrg: { orgId: string; users: number }[];
};

export type TAccessControlInstanceCountStore = {
  getInstanceCounts(options?: TReadOptions): Promise<TAccessControlInstanceCounts>;
};
