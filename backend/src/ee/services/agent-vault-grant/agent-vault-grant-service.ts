import { RESOURCE_SCOPE, ResourceType } from "@app/db/schemas";
import { TAccessBundlePermissionService } from "@app/domains/agent-vault/agent-vault/ce/module";
import {
  ProjectPermissionAgentVaultAccessBundleActions,
  ProjectPermissionSub
} from "@app/domains/platform/projects/ce/module";
import { NotFoundError } from "@app/lib/errors";

import { TAgentVaultAccessBundleDALFactory } from "../agent-vault-access-bundle/agent-vault-access-bundle-dal";
import { TAgentVaultServiceDALFactory } from "../agent-vault-access-bundle/agent-vault-service-dal";
import { TAgentVaultMemberDALFactory } from "../agent-vault-member/agent-vault-member-dal";
import {
  clearPersonalValuesAfterRevoke,
  TClearPersonalValuesDeps
} from "../agent-vault-personal-value/agent-vault-personal-value-fns";
import { TAgentVaultSkillBundleDALFactory } from "../agent-vault-skill/agent-vault-skill-bundle-dal";
import { TAgentVaultSkillDALFactory } from "../agent-vault-skill/agent-vault-skill-dal";
import { agentVaultActorKey } from "../agent-vault/agent-vault-actor-name-fns";
import { AGENT_VAULT_ROLES_REACHING_EVERY_BUNDLE, AgentVaultMemberType } from "../agent-vault/agent-vault-enums";
import {
  AGENT_VAULT_GRANTEE_ACTOR_TYPES,
  agentVaultGrantFnsFactory,
  agentVaultGrantScope,
  liveAgentVaultGrantIds,
  otherAccessOf,
  revokedActorIdsOf,
  TAgentVaultGrantFnsDeps,
  TAgentVaultGrantTarget
} from "./agent-vault-grant-fns";
import { AgentVaultGrantResource, TChangeGrantMembersDTO, TListGrantMembersDTO } from "./agent-vault-grant-types";

type TAgentVaultGrantServiceFactoryDep = {
  accessBundlePermissionService: Pick<TAccessBundlePermissionService, "getAgentVaultPermission">;
  agentVaultAccessBundleDAL: Pick<TAgentVaultAccessBundleDALFactory, "findMembers">;
  agentVaultServiceDAL: Pick<
    TAgentVaultServiceDALFactory,
    "findByIdInProject" | "lockByIdInProject" | "findBundlesForServices"
  >;
  agentVaultSkillDAL: Pick<TAgentVaultSkillDALFactory, "findSummaryByIdInProject" | "lockByIdInProject">;
  agentVaultSkillBundleDAL: Pick<TAgentVaultSkillBundleDALFactory, "findBundlesForSkills">;
  agentVaultMemberDAL: Pick<TAgentVaultMemberDALFactory, "findProductMembers" | "findLiveProjectRoles">;
} & TAgentVaultGrantFnsDeps &
  Pick<TClearPersonalValuesDeps, "agentVaultPersonalValueDAL">;

export type TAgentVaultGrantServiceFactory = ReturnType<typeof agentVaultGrantServiceFactory>;

// Grants of a single service or skill. They sit beside access bundle grants: a member reaches a service or skill
// through either, and only an admin manages both.
export const agentVaultGrantServiceFactory = (deps: TAgentVaultGrantServiceFactoryDep) => {
  const {
    accessBundlePermissionService,
    agentVaultAccessBundleDAL,
    agentVaultServiceDAL,
    agentVaultSkillDAL,
    agentVaultSkillBundleDAL,
    agentVaultMemberDAL,
    agentVaultPersonalValueDAL,
    membershipDAL,
    membershipRoleDAL,
    groupDAL,
    userGroupMembershipDAL,
    identityGroupMembershipDAL
  } = deps;

  const { addGrants, revokeGrants } = agentVaultGrantFnsFactory(deps);

  // The permission is checked before the lookup, so a caller who can't manage grants learns nothing about which ids
  // exist.
  const $resolveTarget = async ({
    projectId,
    ctx,
    resource,
    resourceId
  }: Pick<TListGrantMembersDTO, "projectId" | "ctx" | "resource" | "resourceId">): Promise<
    TAgentVaultGrantTarget & { name: string }
  > => {
    const { permission } = await accessBundlePermissionService.getAgentVaultPermission({ actor: ctx, projectId });
    permission.assert({
      action: ProjectPermissionAgentVaultAccessBundleActions.ManageMembers,
      subject: ProjectPermissionSub.AgentVaultAccessBundles
    });

    if (resource === AgentVaultGrantResource.Service) {
      const notFoundMessage = `Service with ID '${resourceId}' not found`;
      const service = await agentVaultServiceDAL.findByIdInProject({ id: resourceId, projectId });
      if (!service) throw new NotFoundError({ message: notFoundMessage });
      return {
        projectId,
        resourceType: ResourceType.AgentVaultService,
        resourceId: service.id,
        resourceNoun: "service",
        lockResource: (tx) => agentVaultServiceDAL.lockByIdInProject({ id: service.id, projectId }, tx),
        notFoundMessage,
        name: service.name
      };
    }

    const notFoundMessage = `Skill with ID '${resourceId}' not found`;
    const skill = await agentVaultSkillDAL.findSummaryByIdInProject({ id: resourceId, projectId });
    if (!skill) throw new NotFoundError({ message: notFoundMessage });
    return {
      projectId,
      resourceType: ResourceType.AgentVaultSkill,
      resourceId: skill.id,
      resourceNoun: "skill",
      lockResource: (tx) => agentVaultSkillDAL.lockByIdInProject({ id: skill.id, projectId }, tx),
      notFoundMessage,
      name: skill.name
    };
  };

  // A fixed number of reads per page, whatever its size.
  const $withOtherAccess = async <T extends { type: AgentVaultMemberType; id: string }>(
    { projectId, resourceType, resourceId }: Pick<TAgentVaultGrantTarget, "projectId" | "resourceType" | "resourceId">,
    members: T[]
  ) => {
    if (!members.length) return [];
    const idsOf = (type: AgentVaultMemberType) =>
      members.filter((member) => member.type === type).map((member) => member.id);
    const userIds = idsOf(AgentVaultMemberType.User);
    const identityIds = idsOf(AgentVaultMemberType.MachineIdentity);

    const [bundlesByItem, itemGrants, userGroups, identityGroups] = await Promise.all([
      resourceType === ResourceType.AgentVaultService
        ? agentVaultServiceDAL.findBundlesForServices([resourceId], null)
        : agentVaultSkillBundleDAL.findBundlesForSkills([resourceId], null),
      membershipDAL.find({ ...agentVaultGrantScope(projectId, resourceType, resourceId), isActive: true }),
      userIds.length ? userGroupMembershipDAL.find({ $in: { userId: userIds } }) : [],
      identityIds.length ? identityGroupMembershipDAL.find({ $in: { identityId: identityIds } }) : []
    ]);
    const bundles = bundlesByItem.get(resourceId) ?? [];

    const liveRoles = await agentVaultMemberDAL.findLiveProjectRoles({
      projectId,
      userIds,
      identityIds,
      groupIds: [
        ...new Set([
          ...idsOf(AgentVaultMemberType.Group),
          ...[...userGroups, ...identityGroups].map(({ groupId }) => groupId)
        ])
      ]
    });
    const keyOfRole = ({ actorUserId, actorIdentityId, actorGroupId }: (typeof liveRoles)[number]) => {
      if (actorGroupId) return agentVaultActorKey({ type: AgentVaultMemberType.Group, id: actorGroupId });
      if (actorUserId) return agentVaultActorKey({ type: AgentVaultMemberType.User, id: actorUserId });
      return agentVaultActorKey({ type: AgentVaultMemberType.MachineIdentity, id: actorIdentityId ?? "" });
    };
    const liveGroupIds = new Set(liveRoles.flatMap((row) => (row.actorGroupId ? [row.actorGroupId] : [])));
    const adminHolderKeys = new Set(
      liveRoles.filter((row) => AGENT_VAULT_ROLES_REACHING_EVERY_BUNDLE.includes(row.role)).map(keyOfRole)
    );

    const groupIdsByMember = new Map<string, string[]>();
    const addGroup = (key: string, groupId: string) => {
      if (liveGroupIds.has(groupId)) groupIdsByMember.set(key, [...(groupIdsByMember.get(key) ?? []), groupId]);
    };
    userGroups.forEach(({ userId, groupId }) =>
      addGroup(agentVaultActorKey({ type: AgentVaultMemberType.User, id: userId }), groupId)
    );
    identityGroups.forEach(({ identityId, groupId }) =>
      addGroup(agentVaultActorKey({ type: AgentVaultMemberType.MachineIdentity, id: identityId }), groupId)
    );

    // Only the groups holding the item are named, and those are already in the project.
    const memberGroupIds = new Set([...groupIdsByMember.values()].flat());
    const namedGroupIds = itemGrants.flatMap((row) =>
      row.actorGroupId && memberGroupIds.has(row.actorGroupId) ? [row.actorGroupId] : []
    );
    const [bundleGrants, namedGroups] = await Promise.all([
      bundles.length
        ? membershipDAL.find({
            scope: RESOURCE_SCOPE,
            scopeProjectId: projectId,
            scopeResourceType: ResourceType.AgentVaultAccessBundle,
            isActive: true,
            $in: { scopeResourceId: bundles.map((bundle) => bundle.id) }
          })
        : [],
      namedGroupIds.length ? groupDAL.find({ $in: { id: namedGroupIds } }) : []
    ]);

    const timedGrants =
      resourceType === ResourceType.AgentVaultService ? [...bundleGrants, ...itemGrants] : bundleGrants;
    const liveGrants = liveAgentVaultGrantIds(
      timedGrants.length ? await membershipRoleDAL.findRolesByMembershipIds(timedGrants.map(({ id }) => id)) : []
    );
    return otherAccessOf(members, {
      bundles,
      bundleGrants: bundleGrants.filter(({ id }) => liveGrants.has(id)),
      itemGrants: itemGrants.filter(({ id }) => resourceType === ResourceType.AgentVaultSkill || liveGrants.has(id)),
      groupIdsByMember,
      groupNameById: new Map(namedGroups.map((group) => [group.id, group.name])),
      adminHolderKeys
    });
  };

  const listMembers = async ({ actorType, search, limit, offset, ...rest }: TListGrantMembersDTO) => {
    const target = await $resolveTarget(rest);
    const { members, totalCount } = await agentVaultAccessBundleDAL.findMembers({
      projectId: rest.projectId,
      orgId: rest.ctx.org.id,
      resourceType: target.resourceType,
      resourceId: target.resourceId,
      actorType,
      search,
      limit,
      offset
    });
    return { members: await $withOtherAccess(target, members), totalCount };
  };

  // Like an access bundle's: the product's members minus whoever already holds this one. Reaching it through a bundle
  // doesn't remove a candidate, since a grant of its own outlives that bundle.
  const listAvailableMembers = async ({ actorType, search, limit, offset, ...rest }: TListGrantMembersDTO) => {
    const target = await $resolveTarget(rest);
    const { members, totalCount } = await agentVaultMemberDAL.findProductMembers({
      projectId: rest.projectId,
      orgId: rest.ctx.org.id,
      actorTypes: actorType ? [actorType] : AGENT_VAULT_GRANTEE_ACTOR_TYPES,
      search,
      limit,
      offset,
      excludeGrantOn: { resourceType: target.resourceType, resourceId: target.resourceId }
    });
    return { members: await $withOtherAccess(target, members), totalCount };
  };

  const addMembers = async ({
    userIds,
    groupIds,
    machineIdentityIds,
    expiry,
    ...rest
  }: TChangeGrantMembersDTO & { expiry?: string }) => {
    const { name, ...target } = await $resolveTarget(rest);
    const outcome = await addGrants({
      ...target,
      orgId: rest.ctx.org.id,
      actorIds: { userIds, groupIds, machineIdentityIds },
      expiry,
      afterReplace: (rows, tx) =>
        clearPersonalValuesAfterRevoke(
          { agentVaultPersonalValueDAL, userGroupMembershipDAL, identityGroupMembershipDAL },
          { projectId: rest.projectId, serviceIds: [target.resourceId], ...revokedActorIdsOf(rows) },
          tx
        )
    });
    return { ...outcome, resource: { id: target.resourceId, name } };
  };

  // Revoking a service clears the personal values of whoever no longer reaches it any other way. A skill holds none.
  const revokeMembers = async ({ userIds, groupIds, machineIdentityIds, ...rest }: TChangeGrantMembersDTO) => {
    const { name, ...target } = await $resolveTarget(rest);
    const outcome = await revokeGrants({
      ...target,
      actorIds: { userIds, groupIds, machineIdentityIds },
      afterRevoke:
        rest.resource === AgentVaultGrantResource.Service
          ? (rows, tx) =>
              clearPersonalValuesAfterRevoke(
                { agentVaultPersonalValueDAL, userGroupMembershipDAL, identityGroupMembershipDAL },
                { projectId: rest.projectId, serviceIds: [target.resourceId], ...revokedActorIdsOf(rows) },
                tx
              )
          : undefined
    });
    return { ...outcome, resource: { id: target.resourceId, name } };
  };

  return { listMembers, listAvailableMembers, addMembers, revokeMembers };
};
