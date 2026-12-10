import { ProjectMembershipRole, ProjectType, ResourceType } from "@app/db/schemas";
import { Actor, TPrincipalActor } from "@app/domains/lib/actor-context";
import { Membership, TActorGrantsService } from "@app/domains/platform/access-control/ce/module";
import { ProjectPermission, TProjectPermissionService } from "@app/domains/platform/projects/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";

import {
  TAccessBundlePermissionService,
  TAgentVaultGrantedReachability,
  TAgentVaultPermission,
  TAgentVaultReach,
  TAgentVaultReachability,
  TGetAccessBundlePermissionInput
} from "../../../ce/services/dependencies";

// Reaching every bundle comes with the role, not a permission. Keep in sync with
// AGENT_VAULT_ROLES_REACHING_EVERY_BUNDLE in ee/services/agent-vault, which the queries that lock or keep those role
// rows read.
const ROLES_REACHING_EVERY_BUNDLE: readonly string[] = [ProjectMembershipRole.Admin];

const GRANTABLE_RESOURCE_TYPES = [
  ResourceType.AgentVaultAccessBundle,
  ResourceType.AgentVaultService,
  ResourceType.AgentVaultSkill
];

type TResourceGrants = { accessBundleIds: string[]; serviceIds: string[]; skillIds: string[] };

const NO_GRANTS: TResourceGrants = { accessBundleIds: [], serviceIds: [], skillIds: [] };

export class AccessBundlePermissionService implements TAccessBundlePermissionService {
  constructor(
    private readonly projectPermissionService: TProjectPermissionService,
    private readonly actorGrantsService: TActorGrantsService
  ) {}

  async getAgentVaultPermission(input: TGetAccessBundlePermissionInput): Promise<TAgentVaultPermission> {
    const { permission } = await this.load(input);
    return { permission };
  }

  async getAccessBundlePermission({
    actor,
    projectId
  }: TGetAccessBundlePermissionInput): Promise<TAgentVaultReachability> {
    const { permission, reachesEveryBundle } = await this.load({ actor, projectId });
    if (reachesEveryBundle) {
      return { reachesEveryBundle, accessBundleIds: null, grantedServiceIds: null, grantedSkillIds: null, permission };
    }

    const grants = await this.findGrants({ actor, projectId, permission });
    return {
      reachesEveryBundle: false,
      accessBundleIds: grants.accessBundleIds,
      grantedServiceIds: grants.serviceIds,
      grantedSkillIds: grants.skillIds,
      permission
    };
  }

  async getGrantedAccessBundlePermission({
    actor,
    projectId
  }: TGetAccessBundlePermissionInput): Promise<TAgentVaultGrantedReachability> {
    const { permission, reachesEveryBundle } = await this.load({ actor, projectId });
    const grants = await this.findGrants({ actor, projectId, permission });
    return {
      reachesEveryBundle,
      accessBundleIds: reachesEveryBundle ? null : grants.accessBundleIds,
      grantedServiceIds: reachesEveryBundle ? null : grants.serviceIds,
      grantedSkillIds: reachesEveryBundle ? null : grants.skillIds,
      grantedAccessBundleIds: grants.accessBundleIds,
      heldServiceIds: grants.serviceIds,
      heldSkillIds: grants.skillIds,
      permission
    };
  }

  async findReachableAccessBundleIds(input: {
    projectId: string;
    actor: TPrincipalActor;
    groupIds: string[];
  }): Promise<string[]> {
    return (await this.findLiveGrants(input)).accessBundleIds;
  }

  // eslint-disable-next-line class-methods-use-this
  intersectAccessBundleIds(a: string[] | null, b: string[] | null): string[] | null {
    if (a === null) return b;
    if (b === null) return a;
    const inB = new Set(b);
    return a.filter((id) => inB.has(id));
  }

  intersectReach(a: TAgentVaultReach, b: TAgentVaultReach): TAgentVaultReach {
    return {
      accessBundleIds: this.intersectAccessBundleIds(a.accessBundleIds, b.accessBundleIds),
      grantedServiceIds: this.intersectAccessBundleIds(a.grantedServiceIds, b.grantedServiceIds),
      grantedSkillIds: this.intersectAccessBundleIds(a.grantedSkillIds, b.grantedSkillIds)
    };
  }

  // Actors that aren't a user or identity hold no grants.
  private async findGrants({
    actor,
    projectId,
    permission
  }: TGetAccessBundlePermissionInput & { permission: ProjectPermission }): Promise<TResourceGrants> {
    const { principal } = actor;
    if (principal.type !== ActorType.USER && principal.type !== ActorType.IDENTITY) return NO_GRANTS;
    return this.findLiveGrants({
      projectId,
      actor: Actor.restore({ type: principal.type, id: principal.id }),
      groupIds: AccessBundlePermissionService.liveGroupIdsFrom(permission.memberships)
    });
  }

  // One read for bundle, service and skill grants, since resolve runs this on every poll.
  private async findLiveGrants({
    projectId,
    actor,
    groupIds
  }: {
    projectId: string;
    actor: TPrincipalActor;
    groupIds: string[];
  }): Promise<TResourceGrants> {
    const memberships = await this.actorGrantsService.listResourceMemberships({
      actor,
      projectId,
      resourceTypes: GRANTABLE_RESOURCE_TYPES
    });
    const liveGroups = new Set(groupIds);
    const live = memberships.filter((membership) => {
      if (!membership.isActive) return false;
      if (membership.viaGroupId) return liveGroups.has(membership.viaGroupId);
      return true;
    });
    const idsOf = (resourceType: ResourceType) => [
      ...new Set(
        live
          .filter((membership) => membership.resourceType === resourceType)
          .map((membership) => membership.resourceId as string)
      )
    ];
    return {
      accessBundleIds: idsOf(ResourceType.AgentVaultAccessBundle),
      serviceIds: idsOf(ResourceType.AgentVaultService),
      skillIds: idsOf(ResourceType.AgentVaultSkill)
    };
  }

  private async load({ actor, projectId }: TGetAccessBundlePermissionInput) {
    const permission = await this.projectPermissionService.getProjectPermission({
      actor,
      projectId,
      type: ProjectType.AgentVault
    });
    return { permission, reachesEveryBundle: AccessBundlePermissionService.reachesEveryBundle(permission) };
  }

  // Matches any role with the slug, custom ones too, same as legacy hasRole.
  private static reachesEveryBundle(permission: ProjectPermission): boolean {
    return ROLES_REACHING_EVERY_BUNDLE.some((slug) => permission.hasRole({ slug }));
  }

  // A group's grants count only while the group confers a live Agent Vault role.
  private static liveGroupIdsFrom(memberships: Membership[]): string[] {
    return memberships
      .filter((membership) => membership.viaGroupId && membership.activeRoles().length > 0)
      .map((membership) => membership.viaGroupId as string);
  }
}
