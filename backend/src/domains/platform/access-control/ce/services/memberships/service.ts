import { RESOURCE_SCOPE, AccessScope, OrgMembershipStatus } from "@app/db/schemas";
import { Actor, TPrincipalActor } from "@app/domains/lib/actor-context";
import { TReadOptions } from "@app/domains/lib/data-access";
import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { TTransaction, TTransactionRunner } from "@app/domains/lib/transactions";
import { TEventEmitterService } from "@app/domains/platform/events/ce/module";

import { Membership, TCustomRoleIds, TMembershipScope } from "../../models/membership";
import { TRoleInput } from "../../models/role-assignment";
import {
  TAccessControlStores,
  TAlertScopeInput,
  TDueInvitation,
  TEffectiveOrgMembership,
  TGrantStore,
  TMembershipStore,
  TReachableProjectsPage,
  TOrgRoleAssignee,
  TOwnOrgMembershipState,
  TPrincipalIds,
  TPrincipalReach,
  TPrincipalScope,
  TReachingOrgMembership,
  TRoleOwner,
  TUserAccountState,
  TUserIdPage,
  TUserOrgMembership
} from "../dependencies";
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
  getMemberById(membershipId: string): Promise<Membership | null>;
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
  findEffectiveOrgMembership(input: {
    actor: TPrincipalActor;
    orgId: string;
    anyStatus?: boolean;
  }): Promise<TEffectiveOrgMembership | null>;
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
  // Accepts the user's own org membership once they sign in to the org: only an invited one when onlyIfInvited, else
  // whatever its status. Nothing without one.
  acceptUserInvitation(input: { userId: string; orgId: string; onlyIfInvited: boolean }): Promise<void>;
  // The actors' own memberships in the scope; groups are not followed.
  getMembersByActors(scope: TMembershipScope, actors: Actor[], options?: TReadOptions): Promise<Membership[]>;
  // Pending user invitations to any org that are due a reminder now.
  listInvitationsDue(): Promise<TDueInvitation[]>;
  // Records that these user org invitations were (re)sent now.
  markInvited(membershipIds: string[]): Promise<void>;
  // Of these users, those who can be granted something in the org now: an active direct membership, or none and an
  // active group holding one.
  findUsersWithActiveOrgAccess(orgId: string, userIds: string[]): Promise<Set<string>>;
  // Alerting's send-time org check, stricter than findUsersWithActiveOrgAccess: the user's own org row decides and must
  // be active and accepted; without one (a ghost's own row is ignored), an account that finished signup in an active
  // group holding one, judged as findUsersWithActiveOrgAccess does. The caller loads the accounts from User Accounts.
  // Reads the replica unless options say otherwise.
  findUsersWithAlertOrgAccess(
    orgId: string,
    accounts: TUserAccountState[],
    options?: TReadOptions
  ): Promise<Set<string>>;
  // Per scope, the principals that still reach it: a user's own org row in any state, and at a project its own
  // project row or a non-pending group path; a group is the org's own, or holds a project row. Alerting prunes
  // recipients on it. A fixed number of queries for all scopes; one entry per scope, in order. Reads the replica unless
  // options say otherwise.
  findPrincipalsStillReaching(input: { scopes: TPrincipalScope[] }, options?: TReadOptions): Promise<TPrincipalReach[]>;
  // Alerting's rule for who may receive an alert: users with their own active, accepted org row, then at a project those with a project row of their own or through any group they are in (pending
  // included), and groups with a project row. Roles and temporary access are not read, so a row whose roles all
  // expired still counts. A project pending deletion reaches no one. Callers leave out ghost users. Reads the replica
  // unless options say otherwise.
  findPrincipalsInAlertScope(input: TAlertScopeInput, options?: TReadOptions): Promise<TPrincipalIds>;
  within(tx: TTransaction): TMembershipsTransaction;
};

const NOT_AN_ORG_MEMBER = "User does not belong in the organization.";

const activeAcceptedUserIds = (memberships: Map<string, TOwnOrgMembershipState>) =>
  [...memberships]
    .filter(([, { isActive, status }]) => isActive && status === OrgMembershipStatus.Accepted)
    .map(([userId]) => userId);

const roleOwnerOf = (scope: TMembershipScope): TRoleOwner =>
  scope.scope === AccessScope.Organization || scope.scope === RESOURCE_SCOPE
    ? { orgId: scope.orgId }
    : { projectId: scope.projectId };

export class MembershipService implements TMembershipService {
  constructor(
    private readonly membershipStore: TMembershipStore,
    private readonly grantStore: TGrantStore,
    private readonly transactionRunner: TTransactionRunner<TAccessControlStores>,
    private readonly eventEmitterService: TEventEmitterService
  ) {}

  pageReachableProjects(input: TReachableProjectsPage): Promise<{ projectIds: string[]; totalCount: number }> {
    return this.membershipStore.pageReachableProjects(input);
  }

  findEffectiveOrgMembership(input: {
    actor: TPrincipalActor;
    orgId: string;
    anyStatus?: boolean;
  }): Promise<TEffectiveOrgMembership | null> {
    return this.membershipStore.findEffectiveOrgMembership(input);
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

  // Without a row of their own, users reach a sub-org through a group linked into it. A group row's isPending isn't
  // cleared when its user finishes signup, so that path checks the account instead. A ghost's own row is never read, so
  // a ghost is judged by the group path alone, as alert recipients always were.
  async findUsersWithAlertOrgAccess(
    orgId: string,
    accounts: TUserAccountState[],
    options?: TReadOptions
  ): Promise<Set<string>> {
    if (!accounts.length) return new Set();

    const own = await this.membershipStore.findOwnUserOrgMemberships(
      { orgId, userIds: accounts.filter((account) => !account.isGhost).map((account) => account.userId) },
      options
    );
    const withAccess = new Set(activeAcceptedUserIds(own));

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

  async findPrincipalsStillReaching(
    { scopes }: { scopes: TPrincipalScope[] },
    options?: TReadOptions
  ): Promise<TPrincipalReach[]> {
    if (!scopes.length) return [];
    return this.membershipStore.findPrincipalsStillReaching(scopes, options);
  }

  // A deactivated or invited user keeps their memberships, so the project rows alone would still match them: users need
  // their own active, accepted org row first, at every scope.
  async findPrincipalsInAlertScope(
    { orgId, projectId, userIds, groupIds, checkGroupsInOrg = false }: TAlertScopeInput,
    options?: TReadOptions
  ): Promise<TPrincipalIds> {
    if (!userIds.length && !groupIds.length) return { userIds: new Set(), groupIds: new Set() };

    const activeUserIds = userIds.length
      ? activeAcceptedUserIds(await this.membershipStore.findOwnUserOrgMemberships({ orgId, userIds }, options))
      : [];

    if (projectId) {
      return this.membershipStore.findProjectSubjectsReaching(
        { orgId, projectId, userIds: activeUserIds, groupIds },
        options
      );
    }

    if (!checkGroupsInOrg || !groupIds.length) return { userIds: new Set(activeUserIds), groupIds: new Set(groupIds) };

    const groups = await this.grantStore.findGroupsByIds(groupIds, options);
    return {
      userIds: new Set(activeUserIds),
      groupIds: new Set(groups.filter((group) => group.orgId === orgId).map((group) => group.id))
    };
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
      const membership = await this.membershipStore.findById(input.membershipId);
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

  getMemberById(membershipId: string): Promise<Membership | null> {
    return this.membershipStore.findById(membershipId);
  }

  removeMembers(input: TRemoveMembersInput): Promise<TRemoveMembersResult> {
    return this.transactionRunner.run(({ stores, tx }) =>
      removeMembers(stores, this.eventEmitterService.within(tx), input)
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
    return new MembershipsTransaction(this.transactionRunner.within(tx), this.eventEmitterService, tx);
  }
}
