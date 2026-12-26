import { RESOURCE_SCOPE, AccessScope, OrgMembershipStatus } from "@app/db/schemas";
import { Actor, TPrincipalActor, TPrincipalActorKind } from "@app/domains/lib/actor-context";
import { ReadFrom, TReadOptions } from "@app/domains/lib/data-access";
import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { TTransaction, TTransactionRunner } from "@app/domains/lib/transactions";
import { TEventEmitterService } from "@app/domains/platform/events/ce/module";
import { logger } from "@app/lib/logger";

import { Membership, TCustomRoleIds, TMembershipScope } from "../../models/membership";
import { TRoleInput } from "../../models/role-assignment";
import {
  TAccessControlStores,
  TActorAttributes,
  TDueInvitation,
  TEffectiveOrgMembership,
  TGrantStore,
  TIdentityAttributeStore,
  TIdentityMembershipDetail,
  TIdentityMembershipScopeQuery,
  TIdentityOrgLogin,
  TMembershipStore,
  TReachableProjectsPage,
  TOrgRoleAssignee,
  TPrincipalReach,
  TPrincipalScope,
  TReachingOrgMembership,
  TRoleOwner,
  TUserAccountState,
  TUserIdPage,
  TUserOrgMembership
} from "../dependencies";
import { DeletedPrivilegeGrants } from "../helpers/deleted-privilege-grants";
import {
  addMembers,
  changeMembership,
  removeMembers,
  TAddMembersInput,
  TAddMembersResult,
  TChangeMembershipInput,
  TChangeMembershipResult,
  TRemoveMembersInput,
  TRemoveMembersResult
} from "./membership-writes";
import { MembershipsTransaction, TMembershipsTransaction } from "./memberships-transaction";

// Memberships, not identities: an org holds at most about 1.2k identities, each in a few projects.
const LARGE_IDENTITY_SCOPE = 50_000;

// Passed in by the scope owner: Access Control never reads the plan.
export type TMembershipPlanFlags = { customRoles: boolean; temporaryAccess: boolean };

export type TResolveMembershipRolesInput = {
  scope: TMembershipScope;
  // Names the kind of member in a refusal.
  actor: Pick<Actor, "label">;
  roles: TRoleInput[];
  // Any slug not listed is read as a custom role of the scope.
  builtInRoles: readonly string[];
  plan: TMembershipPlanFlags;
};

export type TAddMembersRequest = Omit<TAddMembersInput, "customRoleIds"> & {
  builtInRoles: readonly string[];
  plan: TMembershipPlanFlags;
};

export type TChangeMembershipRequest = Omit<TChangeMembershipInput, "roles"> & {
  roles?: TRoleInput[];
  builtInRoles?: readonly string[];
  plan?: TMembershipPlanFlags;
};

export type TMembershipService = {
  // Validates roles against the plan and resolves custom slugs. Call it before a within(tx) transaction.
  resolveRoles(input: TResolveMembershipRolesInput): Promise<TCustomRoleIds>;
  addMembers(input: TAddMembersRequest): Promise<TAddMembersResult>;
  changeMembership(input: TChangeMembershipRequest): Promise<TChangeMembershipResult>;
  getMemberById(membershipId: string, options?: TReadOptions): Promise<Membership | null>;
  removeMembers(input: TRemoveMembersInput): Promise<TRemoveMembersResult>;
  getMember(scope: TMembershipScope, actor: Actor, options?: TReadOptions): Promise<Membership | null>;
  // Project or resource scope, active or not. Groups don't count.
  hasDirectMembershipInProject(input: { orgId: string; projectId: string; actor: Actor }): Promise<boolean>;
  listMembers(
    scope: TMembershipScope,
    filter?: { actorType?: Actor["type"] },
    options?: TReadOptions
  ): Promise<Membership[]>;
  getMembersByIds(
    scope: TMembershipScope,
    ids: string[],
    filter?: { actorType?: Actor["type"] }
  ): Promise<Membership[]>;
  // Direct or through a group. Reads the replica.
  pageReachableProjects(input: TReachableProjectsPage): Promise<{ projectIds: string[]; totalCount: number }>;
  // The actor's own org membership or, without one, a group's. Accepted or unset unless anyStatus. For the session
  // check on every request, so it reads one row and no roles.
  findEffectiveOrgMembership(
    input: {
      actor: TPrincipalActor;
      orgId: string;
      anyStatus?: boolean;
    },
    options?: TReadOptions
  ): Promise<TEffectiveOrgMembership | null>;
  // The orgs where the actor's membership is accepted and active (see Membership.activeOrgIds).
  findOrgsWithActiveMembership(input: { actor: TPrincipalActor; orgIds: string[] }): Promise<Set<string>>;
  // The user's own org-scope memberships, root and sub-orgs, whatever their status. Groups are not followed.
  listUserOrgMemberships(userId: string, options?: TReadOptions): Promise<TUserOrgMembership[]>;
  // Every org-scope row the actor holds, itself or through a group it is in (pending or not), whatever its status.
  listOrgMembershipsReaching(actor: TPrincipalActor, options?: TReadOptions): Promise<TReachingOrgMembership[]>;
  // Users other than excludeUserId who can sign in to one of these orgs (an active org row that is not invited, their
  // own or a group's), by id.
  pageSignInUserIds(
    input: TUserIdPage & { orgIds: string[]; excludeUserId: string },
    options?: TReadOptions
  ): Promise<string[]>;
  // The orgs where the user's own active, not invited org row holds the role permanently and no other user's active org
  // row, whatever its status, does. The owner names the role.
  listOrgsWhereUserIsLastRoleHolder(input: { userId: string; role: string }, options?: TReadOptions): Promise<string[]>;
  // One entry per assignment of the role (temporary or expired included) on a user's own org row in these orgs whose
  // status is set and not invited, active or not. Groups are not followed. The owner names the role.
  listUserRoleAssignmentsInOrgs(
    input: { orgIds: string[]; role: string },
    options?: TReadOptions
  ): Promise<TOrgRoleAssignee[]>;
  // Of these users, those whose org row with status accepted or unset is active: their own such row decides, and
  // without one any active such group row does. Pass a page of ids, not an unbounded list.
  findUsersWithActiveOrgMembership(
    input: { orgId: string; userIds: string[] },
    options?: TReadOptions
  ): Promise<Set<string>>;
  // Users whose own org row in the org holds at least one role row, in any status, active or not. Ghosts included.
  listUserMemberIdsHoldingRole(input: { orgId: string }): Promise<string[]>;
  // Users whose own org row in the org is accepted and active.
  countAcceptedUserMembers(orgId: string): Promise<number>;
  pageAcceptedUserMemberIds(input: TUserIdPage & { orgId: string }): Promise<string[]>;
  // The projects the user pinned in the org. A user who reaches the org only through a group has none. Refuses a user
  // with no accepted membership in the org.
  getProjectFavorites(input: { orgId: string; userId: string }): Promise<string[]>;
  // Pins those of the projects the user directly belongs to, on its own org membership, and returns them.
  setProjectFavorites(input: { orgId: string; userId: string; projectIds: string[] }): Promise<string[]>;
  // Stamps the sign-in method and time on the user's own org membership; nothing without one.
  recordUserLogin(input: { userId: string; orgId: string; authMethod: string }): Promise<void>;
  // Stamps the auth method and time on the identity's own membership where it lives: its project when projectId is
  // set, else its org (the identity's org, not a sub-org it logged in to). Nothing without one.
  recordIdentityLogin(input: {
    identityId: string;
    orgId: string;
    projectId?: string | null;
    authMethod: string;
  }): Promise<void>;
  // Accepts the user's own org membership once they sign in to the org: only an invited one when onlyIfInvited, else
  // whatever its status. Nothing without one.
  acceptUserInvitation(input: { userId: string; orgId: string; onlyIfInvited: boolean }): Promise<void>;
  // The actors' own memberships in the scope; groups are not followed.
  getMembersByActors(scope: TMembershipScope, actors: Actor[], options?: TReadOptions): Promise<Membership[]>;
  listInvitationsDue(): Promise<TDueInvitation[]>;
  markInvited(membershipIds: string[]): Promise<void>;
  // Of these users, those who can be granted something in the org now: an active direct membership, or none and an
  // active group holding one.
  findUsersWithActiveOrgAccess(orgId: string, userIds: string[]): Promise<Set<string>>;
  // Of these identities, those that can be granted something in the org now, by the same rule.
  findIdentitiesWithActiveOrgAccess(orgId: string, identityIds: string[]): Promise<Set<string>>;
  // Every identity that can be granted something in the org now, by the same rule.
  listIdentitiesWithActiveOrgAccess(orgId: string, options?: TReadOptions): Promise<Set<string>>;
  // Identities with a row of their own in the scope, active or not and whatever its roles; groups don't count. With
  // identityIds, only those of them.
  listDirectIdentityIds(
    scope: TMembershipScope,
    filter?: { identityIds?: string[] },
    options?: TReadOptions
  ): Promise<Set<string>>;
  // Distinct identities with an active row in any of these projects, their own or one held by a group they are in.
  countIdentitiesInProjects(projectIds: string[], options?: TReadOptions): Promise<number>;
  // Every identity membership in the scope with every role, in assignment order, for a listing to page in memory.
  listScopeIdentityMemberships(
    query: TIdentityMembershipScopeQuery,
    options?: TReadOptions
  ): Promise<TIdentityMembershipDetail[]>;
  // The org rows of these identities in these orgs that have a login stamped.
  listIdentityOrgLogins(
    input: { orgIds: string[]; identityIds: string[] },
    options?: TReadOptions
  ): Promise<TIdentityOrgLogin[]>;
  // The attributes (identity_metadata) of these users or identities; without orgId, every org's rows.
  listAttributes(
    input: { actorType: TPrincipalActorKind; actorIds: string[]; orgId?: string },
    options?: TReadOptions
  ): Promise<TActorAttributes[]>;
  // Stricter than findUsersWithActiveOrgAccess: the user's own org row decides and must be active and accepted; without
  // one, an account that finished signup in an active group holding one. The caller loads the accounts from User
  // Accounts and leaves out ghost users. Reads the replica unless options say otherwise.
  findUsersWithAcceptedOrgAccess(
    orgId: string,
    accounts: TUserAccountState[],
    options?: TReadOptions
  ): Promise<Set<string>>;
  // Per scope, the users and groups in it now. A user needs its own active, accepted org row and, at a project, its own
  // project row or a project row of a group it is in. A group needs to be the org's own at the org scope, or hold a
  // project row at a project. Roles, temporary access and project deletion are not read, and callers leave out ghost
  // users. A fixed number of queries for all scopes; one entry per scope, in order. Reads the replica unless options
  // say otherwise.
  findPrincipalsInScopes(input: { scopes: TPrincipalScope[] }, options?: TReadOptions): Promise<TPrincipalReach[]>;
  // Which of these users and groups are in the project (users directly or via a group). Unlike
  // findPrincipalsInScopes, ignores status, the active flag and the org row. Reads the replica unless told otherwise.
  findProjectMemberIds(
    input: { projectId: string; userIds: string[]; groupIds: string[] },
    options?: TReadOptions
  ): Promise<{ userIds: Set<string>; groupIds: Set<string> }>;
  within(tx: TTransaction): TMembershipsTransaction;
};

const NOT_AN_ORG_MEMBER = "User does not belong in the organization.";

const roleOwnerOf = (scope: TMembershipScope): TRoleOwner =>
  scope.scope === AccessScope.Organization || scope.scope === RESOURCE_SCOPE
    ? { orgId: scope.orgId }
    : { projectId: scope.projectId };

export class MembershipService implements TMembershipService {
  constructor(
    private readonly membershipStore: TMembershipStore,
    private readonly grantStore: TGrantStore,
    private readonly transactionRunner: TTransactionRunner<TAccessControlStores>,
    private readonly eventEmitterService: TEventEmitterService,
    private readonly identityAttributeStore: TIdentityAttributeStore,
    private readonly deletedPrivilegeGrants: DeletedPrivilegeGrants
  ) {}

  pageReachableProjects(input: TReachableProjectsPage): Promise<{ projectIds: string[]; totalCount: number }> {
    return this.membershipStore.pageReachableProjects(input);
  }

  findEffectiveOrgMembership(
    input: {
      actor: TPrincipalActor;
      orgId: string;
      anyStatus?: boolean;
    },
    options?: TReadOptions
  ): Promise<TEffectiveOrgMembership | null> {
    return this.membershipStore.findEffectiveOrgMembership(input, options);
  }

  listUserOrgMemberships(userId: string, options?: TReadOptions): Promise<TUserOrgMembership[]> {
    return this.membershipStore.listUserOrgMemberships(userId, options);
  }

  listOrgMembershipsReaching(actor: TPrincipalActor, options?: TReadOptions): Promise<TReachingOrgMembership[]> {
    return this.membershipStore.listOrgMembershipsReaching(actor, options);
  }

  pageSignInUserIds(
    input: TUserIdPage & { orgIds: string[]; excludeUserId: string },
    options?: TReadOptions
  ): Promise<string[]> {
    return this.membershipStore.pageSignInUserIds(input, options);
  }

  listOrgsWhereUserIsLastRoleHolder(
    input: { userId: string; role: string },
    options?: TReadOptions
  ): Promise<string[]> {
    return this.membershipStore.listOrgsWhereUserIsLastRoleHolder(input, options);
  }

  listUserRoleAssignmentsInOrgs(
    input: { orgIds: string[]; role: string },
    options?: TReadOptions
  ): Promise<TOrgRoleAssignee[]> {
    return this.membershipStore.listUserRoleAssignmentsInOrgs(input, options);
  }

  findUsersWithActiveOrgMembership(
    input: { orgId: string; userIds: string[] },
    options?: TReadOptions
  ): Promise<Set<string>> {
    return this.membershipStore.findUsersWithActiveOrgMembership(input, options);
  }

  listUserMemberIdsHoldingRole(input: { orgId: string }): Promise<string[]> {
    return this.membershipStore.listUserMemberIdsHoldingRole(input);
  }

  countAcceptedUserMembers(orgId: string): Promise<number> {
    return this.membershipStore.countAcceptedUserMembers(orgId);
  }

  pageAcceptedUserMemberIds(input: TUserIdPage & { orgId: string }): Promise<string[]> {
    return this.membershipStore.pageAcceptedUserMemberIds(input);
  }

  async findOrgsWithActiveMembership(input: { actor: TPrincipalActor; orgIds: string[] }): Promise<Set<string>> {
    return Membership.activeOrgIds(await this.membershipStore.findOrgMembershipsReaching(input), input.actor);
  }

  async getProjectFavorites({ orgId, userId }: { orgId: string; userId: string }): Promise<string[]> {
    const memberships = await this.membershipStore.findOrgMembershipsReaching({
      actor: Actor.user(userId),
      orgIds: [orgId]
    });
    if (!memberships.length) throw new PermissionDeniedError({ message: NOT_AN_ORG_MEMBER });
    return memberships.find((membership) => !membership.viaGroupId)?.projectFavorites ?? [];
  }

  setProjectFavorites({
    orgId,
    userId,
    projectIds
  }: {
    orgId: string;
    userId: string;
    projectIds: string[];
  }): Promise<string[]> {
    const user = Actor.user(userId);
    return this.transactionRunner.run(async ({ stores }) => {
      const memberships = await stores.membershipStore.findOrgMembershipsReaching({ actor: user, orgIds: [orgId] });
      if (!memberships.length) throw new PermissionDeniedError({ message: NOT_AN_ORG_MEMBER });
      const own = memberships.find((membership) => !membership.viaGroupId);
      if (!own) {
        throw new PermissionDeniedError({
          message: "Project favorites can only be updated when you have direct membership in the organization."
        });
      }
      own.setProjectFavorites(
        await stores.membershipStore.filterDirectProjectMemberships({ orgId, actor: user, projectIds })
      );
      await stores.membershipStore.saveProjectFavorites(own);
      return own.projectFavorites;
    });
  }

  async recordUserLogin({ userId, orgId, authMethod }: { userId: string; orgId: string; authMethod: string }) {
    await this.membershipStore.recordUserLogin({ userId, orgId, authMethod, at: new Date() });
  }

  async recordIdentityLogin(input: {
    identityId: string;
    orgId: string;
    projectId?: string | null;
    authMethod: string;
  }) {
    await this.membershipStore.recordIdentityLogin({ ...input, at: new Date() });
  }

  async acceptUserInvitation(input: { userId: string; orgId: string; onlyIfInvited: boolean }) {
    await this.membershipStore.acceptUserInvitation(input);
  }

  getMembersByActors(scope: TMembershipScope, actors: Actor[], options?: TReadOptions): Promise<Membership[]> {
    if (!actors.length) return Promise.resolve([]);
    return this.membershipStore.findByActors(scope, actors, options);
  }

  listInvitationsDue(): Promise<TDueInvitation[]> {
    return this.membershipStore.listInvitationsDue(new Date());
  }

  async markInvited(membershipIds: string[]): Promise<void> {
    await this.membershipStore.markInvited({ membershipIds, at: new Date() });
  }

  async findUsersWithActiveOrgAccess(orgId: string, userIds: string[]): Promise<Set<string>> {
    if (!userIds.length) return new Set();
    return (await this.membershipStore.findActorsWithActiveOrgAccess({ orgId, userIds, identityIds: [] })).userIds;
  }

  async findIdentitiesWithActiveOrgAccess(orgId: string, identityIds: string[]): Promise<Set<string>> {
    if (!identityIds.length) return new Set();
    return (await this.membershipStore.findActorsWithActiveOrgAccess({ orgId, userIds: [], identityIds })).identityIds;
  }

  listIdentitiesWithActiveOrgAccess(orgId: string, options?: TReadOptions): Promise<Set<string>> {
    return this.membershipStore.listIdentitiesWithActiveOrgAccess(orgId, options);
  }

  listDirectIdentityIds(
    scope: TMembershipScope,
    filter: { identityIds?: string[] } = {},
    options?: TReadOptions
  ): Promise<Set<string>> {
    return this.membershipStore.listDirectIdentityIds(scope, filter, options);
  }

  countIdentitiesInProjects(projectIds: string[], options?: TReadOptions): Promise<number> {
    return this.membershipStore.countIdentitiesInProjects(projectIds, options);
  }

  async listScopeIdentityMemberships(
    query: TIdentityMembershipScopeQuery,
    options?: TReadOptions
  ): Promise<TIdentityMembershipDetail[]> {
    const memberships = await this.membershipStore.listScopeIdentityMemberships(query, options);
    if (memberships.length > LARGE_IDENTITY_SCOPE) {
      logger.warn(
        { orgId: query.orgId, membershipCount: memberships.length },
        "Loaded more identity memberships into memory for a listing than it is sized for"
      );
    }
    return memberships;
  }

  listIdentityOrgLogins(
    input: { orgIds: string[]; identityIds: string[] },
    options?: TReadOptions
  ): Promise<TIdentityOrgLogin[]> {
    return this.membershipStore.listIdentityOrgLogins(input, options);
  }

  listAttributes(
    input: { actorType: TPrincipalActorKind; actorIds: string[]; orgId?: string },
    options?: TReadOptions
  ): Promise<TActorAttributes[]> {
    return this.identityAttributeStore.listForActors(input, options);
  }

  // Without a row of their own, users reach a sub-org through a group linked into it. A group row's isPending isn't
  // cleared when its user finishes signup, so that path checks the account instead.
  async findUsersWithAcceptedOrgAccess(
    orgId: string,
    accounts: TUserAccountState[],
    options?: TReadOptions
  ): Promise<Set<string>> {
    if (!accounts.length) return new Set();

    const own = await this.membershipStore.findOwnUserOrgMemberships(
      { orgId, userIds: accounts.map((account) => account.userId) },
      options
    );
    const withAccess = new Set(
      [...own]
        .filter(([, { isActive, status }]) => isActive && status === OrgMembershipStatus.Accepted)
        .map(([userId]) => userId)
    );

    const acceptedThroughGroupOnly = accounts
      .filter((account) => !own.has(account.userId) && account.isAccepted)
      .map((account) => account.userId);
    if (!acceptedThroughGroupOnly.length) return withAccess;

    const { userIds: viaGroup } = await this.membershipStore.findActorsWithActiveOrgAccess(
      { orgId, userIds: acceptedThroughGroupOnly, identityIds: [] },
      options
    );
    viaGroup.forEach((userId) => withAccess.add(userId));
    return withAccess;
  }

  async findPrincipalsInScopes(
    { scopes }: { scopes: TPrincipalScope[] },
    options?: TReadOptions
  ): Promise<TPrincipalReach[]> {
    if (!scopes.length) return [];
    return this.membershipStore.findPrincipalsInScopes(scopes, options);
  }

  findProjectMemberIds(
    input: { projectId: string; userIds: string[]; groupIds: string[] },
    options?: TReadOptions
  ): Promise<{ userIds: Set<string>; groupIds: Set<string> }> {
    return this.membershipStore.findProjectMemberIds(input, options);
  }

  async resolveRoles({
    scope,
    actor,
    roles,
    builtInRoles,
    plan
  }: TResolveMembershipRolesInput): Promise<TCustomRoleIds> {
    Membership.assertValidRoles(actor, roles);
    if (!plan.temporaryAccess && roles.some((role) => role.isTemporary)) {
      throw new RuleViolationError({
        message: "Temporary access is not available on your current plan. Please upgrade to continue."
      });
    }
    const builtIn = new Set(builtInRoles);
    const customSlugs = [...new Set(roles.map((role) => role.role).filter((slug) => !builtIn.has(slug)))];
    if (!customSlugs.length) return new Map();
    Membership.assertPlanAllowsRoles(actor, roles, builtInRoles, plan);

    const customRoles = await this.grantStore.findRolesBySlugs({ owner: roleOwnerOf(scope), slugs: customSlugs });
    if (customRoles.length !== customSlugs.length) {
      throw new EntityNotFoundError({ message: "One or more custom roles not found" });
    }
    return new Map(customRoles.map((role) => [role.slug, role.id]));
  }

  async addMembers({ builtInRoles, plan, ...input }: TAddMembersRequest): Promise<TAddMembersResult> {
    if (!input.actors.length) return { added: [] };
    const customRoleIds = await this.resolveRoles({
      scope: input.scope,
      actor: input.actors[0],
      roles: input.roles,
      builtInRoles,
      plan
    });
    return this.transactionRunner.run(({ stores }) => addMembers(stores, { ...input, customRoleIds }));
  }

  async changeMembership({
    roles,
    builtInRoles = [],
    plan,
    ...input
  }: TChangeMembershipRequest): Promise<TChangeMembershipResult> {
    let resolved: TChangeMembershipInput["roles"];
    if (roles) {
      const membership = await this.membershipStore.findById(input.membershipId, { readFrom: ReadFrom.Primary });
      if (!membership) {
        throw new EntityNotFoundError({ message: `Membership with ID '${input.membershipId}' not found` });
      }
      const customRoleIds = await this.resolveRoles({
        scope: membership.membershipScope,
        actor: membership.actor,
        roles,
        builtInRoles,
        plan: plan ?? { customRoles: false, temporaryAccess: false }
      });
      resolved = { roles, customRoleIds };
    }
    return this.transactionRunner.run(({ stores }) => changeMembership(stores, { ...input, roles: resolved }));
  }

  getMemberById(membershipId: string, options?: TReadOptions): Promise<Membership | null> {
    return this.membershipStore.findById(membershipId, options);
  }

  removeMembers(input: TRemoveMembersInput): Promise<TRemoveMembersResult> {
    return this.transactionRunner.run(({ stores, tx }) =>
      removeMembers(
        stores,
        { events: this.eventEmitterService.within(tx), deletedGrants: this.deletedPrivilegeGrants.within(tx) },
        input
      )
    );
  }

  async getMember(scope: TMembershipScope, actor: Actor, options?: TReadOptions): Promise<Membership | null> {
    const [membership] = await this.membershipStore.findByActors(scope, [actor], options);
    return membership ?? null;
  }

  async hasDirectMembershipInProject(input: { orgId: string; projectId: string; actor: Actor }): Promise<boolean> {
    return (await this.membershipStore.findDirectInProject(input)).length > 0;
  }

  listMembers(
    scope: TMembershipScope,
    filter: { actorType?: Actor["type"] } = {},
    options?: TReadOptions
  ): Promise<Membership[]> {
    return this.membershipStore.listByScope(scope, filter, options);
  }

  getMembersByIds(
    scope: TMembershipScope,
    ids: string[],
    filter: { actorType?: Actor["type"] } = {}
  ): Promise<Membership[]> {
    return this.membershipStore.findByIds(scope, ids, filter);
  }

  within(tx: TTransaction): TMembershipsTransaction {
    return new MembershipsTransaction(
      this.transactionRunner.within(tx),
      this.eventEmitterService,
      this.deletedPrivilegeGrants,
      tx
    );
  }
}
