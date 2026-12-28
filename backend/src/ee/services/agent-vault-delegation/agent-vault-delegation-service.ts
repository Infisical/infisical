import { Knex } from "knex";

import { AccessScope, RESOURCE_SCOPE, ResourceType, TMemberships } from "@app/db/schemas";
import {
  AGENT_VAULT_GRANT_RESOURCE_TYPES,
  TAccessBundlePermissionService,
  TAgentVaultReach
} from "@app/domains/agent-vault/agent-vault/ce/module";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { PermissionDeniedError } from "@app/domains/lib/errors";
import { TemporaryAccess } from "@app/domains/platform/access-control/ce/module";
import { TIdentityService } from "@app/domains/platform/machine-identities/ce/module";
import { TActorContextService } from "@app/domains/platform/organizations/ce/module";
import {
  ProjectPermissionAgentVaultAccessBundleActions,
  ProjectPermissionIdentityActions,
  ProjectPermissionSub
} from "@app/domains/platform/projects/ce/module";
import { TUserGroupMembershipDALFactory } from "@app/ee/services/group/user-group-membership-dal";
import { ActorType } from "@app/lib/auth/actor-types";
import { BadRequestError, NotFoundError } from "@app/lib/errors";
import { TMembershipDALFactory } from "@app/services/membership/membership-dal";
import { TMembershipRoleDALFactory } from "@app/services/membership/membership-role-dal";
import { TUserDALFactory } from "@app/services/user/user-dal";

import { TAgentVaultAccessBundleDALFactory } from "../agent-vault-access-bundle/agent-vault-access-bundle-dal";
import { TAgentVaultServiceDALFactory } from "../agent-vault-access-bundle/agent-vault-service-dal";
import { liveAgentVaultGrantIds } from "../agent-vault-grant/agent-vault-grant-fns";
import { TAgentVaultMemberDALFactory } from "../agent-vault-member/agent-vault-member-dal";
import { TAgentVaultSkillBundleDALFactory } from "../agent-vault-skill/agent-vault-skill-bundle-dal";
import { TAgentVaultSkillDALFactory } from "../agent-vault-skill/agent-vault-skill-dal";
import {
  AGENT_VAULT_ROLES_REACHING_EVERY_BUNDLE,
  AgentVaultDelegationScope,
  AgentVaultMemberType
} from "../agent-vault/agent-vault-enums";
import { AGENT_VAULT_EMPTY_REACH, agentVaultActorContext } from "../agent-vault/agent-vault-permission";
import {
  TAgentVaultDelegationDALFactory,
  TAgentVaultDelegationSubjectDALFactory,
  TAgentVaultDelegationView
} from "./agent-vault-delegation-dal";
import {
  TChangeDelegationSubjectsDTO,
  TDeleteDelegationDTO,
  TGetDelegationDTO,
  TListAvailableDelegationSubjectsDTO,
  TListDelegationsDTO,
  TSetDelegationDTO
} from "./agent-vault-delegation-types";

type TAgentVaultDelegationServiceFactoryDep = {
  agentVaultDelegationDAL: Pick<
    TAgentVaultDelegationDALFactory,
    | "upsertScope"
    | "insertSelectedIfMissing"
    | "markChanged"
    | "insertSubjectsSkippingNamed"
    | "deleteIfNamesNoOne"
    | "lockForIdentity"
    | "removeSubjectsByActors"
    | "findViews"
    | "findForIdentity"
    | "delete"
    | "transaction"
    | "lockMemberships"
  >;
  agentVaultDelegationSubjectDAL: Pick<TAgentVaultDelegationSubjectDALFactory, "find" | "delete" | "insertMany">;
  agentVaultAccessBundleDAL: Pick<TAgentVaultAccessBundleDALFactory, "find">;
  agentVaultServiceDAL: Pick<TAgentVaultServiceDALFactory, "find" | "findBundlesForServices">;
  agentVaultSkillDAL: Pick<TAgentVaultSkillDALFactory, "find">;
  agentVaultSkillBundleDAL: Pick<TAgentVaultSkillBundleDALFactory, "findBundlesForSkills">;
  agentVaultMemberDAL: Pick<TAgentVaultMemberDALFactory, "findProductMembers">;
  membershipDAL: Pick<TMembershipDALFactory, "find" | "findResourceMembershipsForActor">;
  membershipRoleDAL: Pick<TMembershipRoleDALFactory, "find">;
  userGroupMembershipDAL: Pick<TUserGroupMembershipDALFactory, "find">;
  accessBundlePermissionService: Pick<
    TAccessBundlePermissionService,
    "getAgentVaultPermission" | "getAccessBundlePermission" | "intersectReach"
  >;
  actorContextService: Pick<TActorContextService, "forPrincipal">;
  machineIdentityService: Pick<TIdentityService, "findById">;
  userDAL: Pick<TUserDALFactory, "findById">;
};

export type TAgentVaultDelegationServiceFactory = ReturnType<typeof agentVaultDelegationServiceFactory>;

type TMissingItem = { id: string; name: string };

type TMissingAccess = {
  missingAccessBundles: TMissingItem[];
  missingServices: TMissingItem[];
  missingSkills: TMissingItem[];
};

const NOTHING_MISSING: TMissingAccess = { missingAccessBundles: [], missingServices: [], missingSkills: [] };

// The reach of an Agent Vault admin, who reaches every bundle, service and skill.
const EVERYTHING: TAgentVaultReach = { accessBundleIds: null, grantedServiceIds: null, grantedSkillIds: null };

// The row id stays internal: a delegation is named by its machine identity, the one id a client sends back.
const toDelegation = ({ id, ...delegation }: TAgentVaultDelegationView) => delegation;

const withNothingMissing = (delegation: TAgentVaultDelegationView) => ({
  ...toDelegation(delegation),
  users: delegation.users.map((user) => ({ ...user, ...NOTHING_MISSING })),
  groups: delegation.groups.map((group) => ({ ...group, ...NOTHING_MISSING })),
  ...NOTHING_MISSING
});

const quoted = (ids: string[]) => ids.map((id) => `'${id}'`).join(", ");

type TLockedMembership = Pick<TMemberships, "id" | "actorIdentityId" | "actorUserId" | "actorGroupId">;

// The Agent Vault memberships of the named users and groups, which is what a delegation's subject rows reference.
const membershipIdsNaming = (memberships: TLockedMembership[], userIds: string[], groupIds: string[]) =>
  memberships
    .filter(
      (membership) =>
        (membership.actorUserId && userIds.includes(membership.actorUserId)) ||
        (membership.actorGroupId && groupIds.includes(membership.actorGroupId))
    )
    .map((membership) => membership.id);

export const agentVaultDelegationServiceFactory = ({
  agentVaultDelegationDAL,
  agentVaultDelegationSubjectDAL,
  agentVaultAccessBundleDAL,
  agentVaultServiceDAL,
  agentVaultSkillDAL,
  agentVaultSkillBundleDAL,
  agentVaultMemberDAL,
  membershipDAL,
  membershipRoleDAL,
  userGroupMembershipDAL,
  accessBundlePermissionService,
  actorContextService,
  machineIdentityService,
  userDAL
}: TAgentVaultDelegationServiceFactoryDep) => {
  // A delegation says whom an identity can act as, so managing one is managing the identity, which in Agent Vault only
  // the admin role can do.
  const checkIdentityPermission = async (
    { projectId, ctx, machineIdentityId }: { projectId: string; ctx: TActorContext; machineIdentityId?: string },
    action: ProjectPermissionIdentityActions
  ) => {
    const { permission } = await accessBundlePermissionService.getAgentVaultPermission({ actor: ctx, projectId });
    permission.assert(
      machineIdentityId
        ? { action, subject: ProjectPermissionSub.Identity, fields: { identityId: machineIdentityId } }
        : { action, subject: ProjectPermissionSub.Identity }
    );
  };

  // Project-scoped, so an identity from another org is a 404 like one that doesn't exist.
  const notInAgentVault = (machineIdentityId: string) =>
    new NotFoundError({
      message: `Machine identity with ID '${machineIdentityId}' is not a member of this Agent Vault project. Add it under Access Control first.`
    });
  const requireIdentityMembership = (memberships: TLockedMembership[], machineIdentityId: string) => {
    const identityMembership = memberships.find((row) => row.actorIdentityId === machineIdentityId);
    if (!identityMembership) throw notInAgentVault(machineIdentityId);
    return identityMembership;
  };

  // Removing the identity from Agent Vault deletes its membership, then cascades to the delegation and its subjects.
  // A write that changes only the delegation still takes the membership first, so the two lock in the same order.
  const lockIdentityMembership = async (projectId: string, machineIdentityId: string, tx: Knex) =>
    requireIdentityMembership(
      await agentVaultDelegationDAL.lockMemberships(
        { projectId, identityId: machineIdentityId, userIds: [], groupIds: [] },
        tx
      ),
      machineIdentityId
    );

  const notFound = (machineIdentityId: string) =>
    new NotFoundError({
      message: `Machine identity with ID '${machineIdentityId}' has no delegation, so it can't act on behalf of users`
    });

  // The same rule as granting an access bundle: a subject is named by its own Agent Vault membership. The memberships
  // are the rows the save holds locked, so no removal can land between this check and the write.
  const assertSubjectsInAgentVault = async (
    {
      projectId,
      userIds,
      groupIds,
      memberships
    }: {
      projectId: string;
      userIds: string[];
      groupIds: string[];
      memberships: Pick<TMemberships, "actorUserId" | "actorGroupId">[];
    },
    tx: Knex
  ) => {
    const memberGroups = new Set(memberships.map((row) => row.actorGroupId));
    const missingGroups = groupIds.filter((id) => !memberGroups.has(id));
    if (missingGroups.length) {
      throw new BadRequestError({
        message: `Group(s) ${quoted(missingGroups)} are not members of this Agent Vault project. Add them under Access Control first.`
      });
    }

    const memberUsers = new Set(memberships.map((row) => row.actorUserId));
    const missingUsers = userIds.filter((id) => !memberUsers.has(id));
    if (!missingUsers.length) return;

    const groupMemberships = await userGroupMembershipDAL.find({ $in: { userId: missingUsers } }, { tx });
    const groupsInAgentVault = groupMemberships.length
      ? await membershipDAL.find(
          {
            scope: AccessScope.Project,
            scopeProjectId: projectId,
            $in: { actorGroupId: [...new Set(groupMemberships.map((row) => row.groupId))] }
          },
          { tx }
        )
      : [];
    const memberGroupIds = new Set(groupsInAgentVault.map((row) => row.actorGroupId));
    const throughGroup = new Set(
      groupMemberships.filter((row) => memberGroupIds.has(row.groupId)).map((row) => row.userId)
    );

    // Both reasons in one message, so a batch that holds both is fixed in one round trip.
    const viaGroup = missingUsers.filter((id) => throughGroup.has(id));
    const strangers = missingUsers.filter((id) => !throughGroup.has(id));
    const reasons: string[] = [];
    if (viaGroup.length) {
      reasons.push(
        `User(s) ${quoted(viaGroup)} are in this project through a group. Name the group instead, or add them directly under Access Control first.`
      );
    }
    if (strangers.length) {
      reasons.push(
        `User(s) ${quoted(strangers)} are not members of this Agent Vault project. Add them under Access Control first.`
      );
    }
    throw new BadRequestError({ message: reasons.join(" ") });
  };

  // Users and the identity go through the same reachability as mint, so the view can't disagree with what mint allows.
  const reachOf = async ({
    projectId,
    requester,
    actor
  }: {
    projectId: string;
    requester: TActorContext;
    actor: { type: ActorType.USER | ActorType.IDENTITY; id: string };
  }): Promise<TAgentVaultReach> => {
    try {
      const actorCtx = await agentVaultActorContext(
        { actorContextService, userDAL, machineIdentityService },
        { actor, orgId: requester.org.id, requester }
      );
      const { accessBundleIds, grantedServiceIds, grantedSkillIds } =
        await accessBundlePermissionService.getAccessBundlePermission({ actor: actorCtx, projectId });
      return { accessBundleIds, grantedServiceIds, grantedSkillIds };
    } catch (error) {
      if (error instanceof PermissionDeniedError && error.name === "ProjectMembershipNotFound") {
        return AGENT_VAULT_EMPTY_REACH;
      }
      throw error;
    }
  };

  // A group reaches nothing without a live Agent Vault role, everything with the admin role, and otherwise the bundles,
  // services and skills granted to it, which is what a group's grants add to its members' reach.
  const groupReachOf = async ({ projectId, groupIds }: { projectId: string; groupIds: string[] }) => {
    const reaches = new Map<string, TAgentVaultReach>();
    if (!groupIds.length) return reaches;

    const [memberships, grants] = await Promise.all([
      membershipDAL.find({ scope: AccessScope.Project, scopeProjectId: projectId, $in: { actorGroupId: groupIds } }),
      membershipDAL.find({
        scope: RESOURCE_SCOPE,
        scopeProjectId: projectId,
        $in: {
          actorGroupId: groupIds,
          scopeResourceType: AGENT_VAULT_GRANT_RESOURCE_TYPES
        }
      })
    ]);
    const timedGrants = grants.filter(({ scopeResourceType }) => scopeResourceType !== ResourceType.AgentVaultSkill);
    const roleMembershipIds = [...memberships, ...timedGrants].map(({ id }) => id);
    const roles = roleMembershipIds.length
      ? await membershipRoleDAL.find({ $in: { membershipId: roleMembershipIds } })
      : [];
    const now = new Date();
    const liveGrantIds = liveAgentVaultGrantIds(roles, now);

    groupIds.forEach((groupId) => {
      const membershipIds = new Set(
        memberships.filter((m) => m.actorGroupId === groupId && m.isActive).map((membership) => membership.id)
      );
      const liveRoles = roles.filter(
        (role) => membershipIds.has(role.membershipId) && TemporaryAccess.restore(role).isActive(now)
      );
      if (!liveRoles.length) {
        reaches.set(groupId, AGENT_VAULT_EMPTY_REACH);
      } else if (liveRoles.some((role) => AGENT_VAULT_ROLES_REACHING_EVERY_BUNDLE.includes(role.role))) {
        reaches.set(groupId, EVERYTHING);
      } else {
        const idsOf = (resourceType: ResourceType) =>
          grants
            .filter(
              (grant) =>
                grant.actorGroupId === groupId &&
                grant.isActive &&
                grant.scopeResourceType === resourceType &&
                (resourceType === ResourceType.AgentVaultSkill || liveGrantIds.has(grant.id))
            )
            .map((grant) => grant.scopeResourceId!);
        reaches.set(groupId, {
          accessBundleIds: idsOf(ResourceType.AgentVaultAccessBundle),
          grantedServiceIds: idsOf(ResourceType.AgentVaultService),
          grantedSkillIds: idsOf(ResourceType.AgentVaultSkill)
        });
      }
    });
    return reaches;
  };

  // A session on a user's behalf can use only what both the user and the identity reach the same way, through the same
  // bundle or a grant on the service or skill itself. So these are, for each user and group the delegation covers, the
  // bundles the identity can't use, and the services and skills granted to them directly that a session on their behalf
  // still couldn't use, beyond those already in a missing bundle. All-members covers Agent Vault admins, who reach
  // everything, so there it is what an admin would miss.
  const withMissingAccess = async ({
    projectId,
    ctx,
    delegation
  }: {
    projectId: string;
    ctx: TActorContext;
    delegation: TAgentVaultDelegationView;
  }) => {
    const identityReach = await reachOf({
      projectId,
      requester: ctx,
      actor: { type: ActorType.IDENTITY, id: delegation.machineIdentity.id }
    });
    if (identityReach.accessBundleIds === null) {
      await accessBundlePermissionService.getAgentVaultPermission({ actor: ctx, projectId });
      return withNothingMissing(delegation);
    }

    const [bundles, services, skills, userReaches, groupReaches] = await Promise.all([
      agentVaultAccessBundleDAL.find({ projectId }, { sort: [["name", "asc"]] }),
      agentVaultServiceDAL.find({ projectId, sessionId: null }, { sort: [["name", "asc"]] }),
      agentVaultSkillDAL.find({ projectId, sessionId: null }, { sort: [["name", "asc"]] }),
      Promise.all(
        delegation.users.map((user) =>
          reachOf({ projectId, requester: ctx, actor: { type: ActorType.USER, id: user.id } })
        )
      ),
      groupReachOf({ projectId, groupIds: delegation.groups.map((group) => group.id) })
    ]);
    const [bundlesByService, bundlesBySkill] = await Promise.all([
      agentVaultServiceDAL.findBundlesForServices(
        services.map((service) => service.id),
        null
      ),
      agentVaultSkillBundleDAL.findBundlesForSkills(
        skills.map((skill) => skill.id),
        null
      )
    ]);

    // Each reach ran getProjectPermission for someone else, and the audit log reads the caller's permission metadata
    // from the request context. Running the caller's check again, memoized so it costs no query, puts it back.
    await accessBundlePermissionService.getAgentVaultPermission({ actor: ctx, projectId });

    const lacking: TMissingItem[] = bundles
      .filter((bundle) => !identityReach.accessBundleIds!.includes(bundle.id))
      .map((bundle) => ({ id: bundle.id, name: bundle.name }));
    const missingBundlesOf = (reach: TAgentVaultReach) =>
      reach.accessBundleIds === null ? lacking : lacking.filter((bundle) => reach.accessBundleIds!.includes(bundle.id));

    const missingOfKind = (
      items: TMissingItem[],
      bundlesOf: Map<string, { id: string }[]>,
      grantedOf: (reach: TAgentVaultReach) => string[] | null
    ) => {
      const inBundles = (bundleIds: string[]) =>
        new Set(
          items
            .filter((item) => (bundlesOf.get(item.id) ?? []).some((bundle) => bundleIds.includes(bundle.id)))
            .map((item) => item.id)
        );
      return (reach: TAgentVaultReach) => {
        const shared = accessBundlePermissionService.intersectReach(identityReach, reach);
        const usable = new Set([...inBundles(shared.accessBundleIds ?? []), ...(grantedOf(shared) ?? [])]);
        const inMissingBundles = inBundles(missingBundlesOf(reach).map((bundle) => bundle.id));
        const granted = grantedOf(reach);
        return items.filter(
          (item) =>
            (granted === null || granted.includes(item.id)) && !usable.has(item.id) && !inMissingBundles.has(item.id)
        );
      };
    };
    const serviceItems = services.map((service) => ({ id: service.id, name: service.name ?? "" }));
    const skillItems = skills.map((skill) => ({ id: skill.id, name: skill.name ?? "" }));
    const missingServicesOf = missingOfKind(serviceItems, bundlesByService, (reach) => reach.grantedServiceIds);
    const missingSkillsOf = missingOfKind(skillItems, bundlesBySkill, (reach) => reach.grantedSkillIds);
    const missingAccessOf = (reach: TAgentVaultReach): TMissingAccess => ({
      missingAccessBundles: missingBundlesOf(reach),
      missingServices: missingServicesOf(reach),
      missingSkills: missingSkillsOf(reach)
    });

    const users = delegation.users.map((user, index) => ({ ...user, ...missingAccessOf(userReaches[index]) }));
    const groups = delegation.groups.map((group) => {
      const reach = groupReaches.get(group.id);
      return { ...group, ...(reach ? missingAccessOf(reach) : NOTHING_MISSING) };
    });

    if (delegation.scope === AgentVaultDelegationScope.AllMembers) {
      return { ...toDelegation(delegation), users, groups, ...missingAccessOf(EVERYTHING) };
    }
    const subjects = [...users, ...groups];
    const anyOf = (all: TMissingItem[], pick: (subject: TMissingAccess) => TMissingItem[]) => {
      const ids = new Set(subjects.flatMap((subject) => pick(subject).map((item) => item.id)));
      return all.filter((item) => ids.has(item.id));
    };
    return {
      ...toDelegation(delegation),
      users,
      groups,
      missingAccessBundles: anyOf(lacking, (subject) => subject.missingAccessBundles),
      missingServices: anyOf(serviceItems, (subject) => subject.missingServices),
      missingSkills: anyOf(skillItems, (subject) => subject.missingSkills)
    };
  };

  const listDelegations = async ({ projectId, ctx, machineIdentityIds, limit, offset }: TListDelegationsDTO) => {
    await checkIdentityPermission({ projectId, ctx }, ProjectPermissionIdentityActions.Read);
    const { delegations, totalCount } = await agentVaultDelegationDAL.findViews({
      projectId,
      identityIds: machineIdentityIds,
      limit,
      offset
    });
    return { delegations: delegations.map(toDelegation), totalCount };
  };

  // An identity may read its own, so an orchestrator can check what it was allowed before it acts.
  const getDelegation = async ({ projectId, ctx, machineIdentityId }: TGetDelegationDTO) => {
    const { permission } = await accessBundlePermissionService.getAgentVaultPermission({ actor: ctx, projectId });
    const isSelf = ctx.principal.type === ActorType.IDENTITY && ctx.principal.id === machineIdentityId;
    if (!isSelf) {
      permission.assert({
        action: ProjectPermissionIdentityActions.Read,
        subject: ProjectPermissionSub.Identity,
        fields: { identityId: machineIdentityId }
      });
    }

    const {
      delegations: [delegation]
    } = await agentVaultDelegationDAL.findViews({ projectId, identityIds: [machineIdentityId] });
    if (!delegation) throw notFound(machineIdentityId);
    // The missing bundles were never granted to the identity, so reading its own delegation can't reveal them. Only
    // someone who can see every bundle's grants gets them.
    if (
      permission.cannot({
        action: ProjectPermissionAgentVaultAccessBundleActions.ManageMembers,
        subject: ProjectPermissionSub.AgentVaultAccessBundles
      })
    ) {
      return { delegation: withNothingMissing(delegation) };
    }
    return { delegation: await withMissingAccess({ projectId, ctx, delegation }) };
  };

  const setDelegation = async ({ projectId, ctx, machineIdentityId, scope, userIds, groupIds }: TSetDelegationDTO) => {
    await checkIdentityPermission({ projectId, ctx, machineIdentityId }, ProjectPermissionIdentityActions.Edit);

    // A write replaces the whole list, so a subject left out is no longer covered.
    const wantedUserIds = scope === AgentVaultDelegationScope.Selected ? userIds : [];
    const wantedGroupIds = scope === AgentVaultDelegationScope.Selected ? groupIds : [];

    const delegation = await agentVaultDelegationDAL.transaction(async (tx) => {
      // Before the delegation row, the order a removal from Agent Vault takes them in, so a save and a removal can't
      // each hold a lock the other waits for.
      const memberships = await agentVaultDelegationDAL.lockMemberships(
        { projectId, identityId: machineIdentityId, userIds: wantedUserIds, groupIds: wantedGroupIds },
        tx
      );
      const identityMembership = requireIdentityMembership(memberships, machineIdentityId);
      await assertSubjectsInAgentVault(
        { projectId, userIds: wantedUserIds, groupIds: wantedGroupIds, memberships },
        tx
      );

      // Locked first, so a remove of the last subject still in flight is waited for and its emptied row replaced.
      await agentVaultDelegationDAL.lockForIdentity({ projectId, identityId: machineIdentityId }, tx);
      await agentVaultDelegationDAL.deleteIfNamesNoOne({ projectId, identityId: machineIdentityId }, tx);
      const row = await agentVaultDelegationDAL.upsertScope(
        { projectId, identityId: machineIdentityId, membershipId: identityMembership.id, scope },
        tx
      );

      const wantedMembershipIds = new Set(membershipIdsNaming(memberships, wantedUserIds, wantedGroupIds));
      // Rows that stay are kept rather than rewritten, so each one's addedAt still says when it was added.
      const existing = await agentVaultDelegationSubjectDAL.find({ delegationId: row.id }, { tx });
      const stale = existing.filter((named) => !wantedMembershipIds.has(named.membershipId));
      if (stale.length) {
        await agentVaultDelegationSubjectDAL.delete({ $in: { id: stale.map((named) => named.id) } }, tx);
      }
      const keptMembershipIds = new Set(existing.map((named) => named.membershipId));
      const added = [...wantedMembershipIds]
        .filter((membershipId) => !keptMembershipIds.has(membershipId))
        .map((membershipId) => ({ delegationId: row.id, membershipId }));
      if (added.length) await agentVaultDelegationSubjectDAL.insertMany(added, tx);

      const {
        delegations: [written]
      } = await agentVaultDelegationDAL.findViews({ projectId, identityIds: [machineIdentityId] }, tx);
      return written;
    });

    // The missing access is left to the caller, through withMissingAccess: reading every covered user's reach
    // is many queries, none of which belong in the transaction, and a failure there mustn't stop the save from being
    // audited.
    return { delegation };
  };

  // Adds to what the delegation already names rather than replacing it, so a client that never saw the current list
  // can't overwrite it. Creates a selected delegation if the identity has none.
  const addDelegationSubjects = async ({
    projectId,
    ctx,
    machineIdentityId,
    userIds,
    groupIds
  }: TChangeDelegationSubjectsDTO) => {
    await checkIdentityPermission({ projectId, ctx, machineIdentityId }, ProjectPermissionIdentityActions.Edit);

    const refuseAllMembers = (scope?: string) => {
      if (scope === AgentVaultDelegationScope.AllMembers) {
        throw new BadRequestError({
          message: `Machine identity with ID '${machineIdentityId}' already acts on behalf of every project member. To name users and groups instead, set its scope to selected.`
        });
      }
    };

    const { delegation, isChanged } = await agentVaultDelegationDAL.transaction(async (tx) => {
      // The same order a save takes them in: memberships, then the delegation row.
      const memberships = await agentVaultDelegationDAL.lockMemberships(
        { projectId, identityId: machineIdentityId, userIds, groupIds },
        tx
      );
      const identityMembership = requireIdentityMembership(memberships, machineIdentityId);
      await assertSubjectsInAgentVault({ projectId, userIds, groupIds, memberships }, tx);

      const current = await agentVaultDelegationDAL.lockForIdentity({ projectId, identityId: machineIdentityId }, tx);
      refuseAllMembers(current?.scope);

      await agentVaultDelegationDAL.deleteIfNamesNoOne({ projectId, identityId: machineIdentityId }, tx);
      await agentVaultDelegationDAL.insertSelectedIfMissing(
        { projectId, identityId: machineIdentityId, membershipId: identityMembership.id },
        tx
      );
      // With no row there was nothing to lock above, so a save can have created one since: locked and checked again.
      const row = await agentVaultDelegationDAL.lockForIdentity({ projectId, identityId: machineIdentityId }, tx);
      if (!row) throw notFound(machineIdentityId);
      refuseAllMembers(row.scope);

      const added = await agentVaultDelegationDAL.insertSubjectsSkippingNamed(
        { delegationId: row.id, membershipIds: membershipIdsNaming(memberships, userIds, groupIds) },
        tx
      );
      if (added) await agentVaultDelegationDAL.markChanged(row.id, tx);
      // Read in the transaction because the replica may not have the write yet.
      const {
        delegations: [written]
      } = await agentVaultDelegationDAL.findViews({ projectId, identityIds: [machineIdentityId] }, tx);
      return { delegation: written, isChanged: added > 0 };
    });

    // isChanged lets the caller audit only a real change: naming users and groups already in it writes nothing.
    return { delegation, isChanged };
  };

  // Names the delegation doesn't hold are skipped. Taking out the last one leaves a delegation that names no one, which
  // reads as none, so the result is null.
  const removeDelegationSubjects = async ({
    projectId,
    ctx,
    machineIdentityId,
    userIds,
    groupIds
  }: TChangeDelegationSubjectsDTO) => {
    await checkIdentityPermission({ projectId, ctx, machineIdentityId }, ProjectPermissionIdentityActions.Edit);

    const changed = await agentVaultDelegationDAL.transaction(async (tx) => {
      await lockIdentityMembership(projectId, machineIdentityId, tx);
      const current = await agentVaultDelegationDAL.lockForIdentity({ projectId, identityId: machineIdentityId }, tx);
      const viewNow = async () =>
        (await agentVaultDelegationDAL.findViews({ projectId, identityIds: [machineIdentityId] }, tx)).delegations[0];
      const before = current ? await viewNow() : undefined;
      if (!current || !before) return undefined;
      if (current.scope === AgentVaultDelegationScope.AllMembers) {
        throw new BadRequestError({
          message: `Machine identity with ID '${machineIdentityId}' acts on behalf of every project member, so it names no users or groups to remove.`
        });
      }

      const removed = await agentVaultDelegationDAL.removeSubjectsByActors(
        { delegationId: current.id, userIds, groupIds },
        tx
      );
      if (removed) await agentVaultDelegationDAL.markChanged(current.id, tx);
      return { before, after: (await viewNow()) ?? null, isChanged: removed > 0 };
    });
    if (!changed) throw notFound(machineIdentityId);

    return { delegation: changed.after, previous: changed.before, isChanged: changed.isChanged };
  };

  const listAvailableDelegationSubjects = async ({
    projectId,
    ctx,
    machineIdentityId,
    actorType,
    search,
    limit,
    offset
  }: TListAvailableDelegationSubjectsDTO) => {
    await checkIdentityPermission({ projectId, ctx, machineIdentityId }, ProjectPermissionIdentityActions.Read);

    const [identityMembership] = await membershipDAL.find({
      scope: AccessScope.Project,
      scopeProjectId: projectId,
      actorIdentityId: machineIdentityId
    });
    if (!identityMembership) throw notInAgentVault(machineIdentityId);

    const delegation = await agentVaultDelegationDAL.findForIdentity({ projectId, identityId: machineIdentityId });
    return agentVaultMemberDAL.findProductMembers({
      projectId,
      orgId: ctx.org.id,
      actorTypes: actorType ? [actorType] : [AgentVaultMemberType.User, AgentVaultMemberType.Group],
      search,
      limit,
      offset,
      excludeDelegationId: delegation?.id
    });
  };

  const deleteDelegation = async ({ projectId, ctx, machineIdentityId }: TDeleteDelegationDTO) => {
    await checkIdentityPermission({ projectId, ctx, machineIdentityId }, ProjectPermissionIdentityActions.Edit);

    const deleted = await agentVaultDelegationDAL.transaction(async (tx) => {
      await lockIdentityMembership(projectId, machineIdentityId, tx);
      // Locked before the read, so the audit entry lists exactly who the delete removed.
      await agentVaultDelegationDAL.lockForIdentity({ projectId, identityId: machineIdentityId }, tx);
      const {
        delegations: [delegation]
      } = await agentVaultDelegationDAL.findViews({ projectId, identityIds: [machineIdentityId] }, tx);
      if (!delegation) return undefined;

      // Two concurrent deletes both read it; only the one whose delete removed the row reports it, so the audit
      // trail holds a single deletion.
      const removed = await agentVaultDelegationDAL.delete({ id: delegation.id }, tx);
      return removed.length ? delegation : undefined;
    });
    if (!deleted) throw notFound(machineIdentityId);

    return { delegation: toDelegation(deleted) };
  };

  return {
    listDelegations,
    getDelegation,
    setDelegation,
    addDelegationSubjects,
    removeDelegationSubjects,
    listAvailableDelegationSubjects,
    withMissingAccess,
    deleteDelegation
  };
};
