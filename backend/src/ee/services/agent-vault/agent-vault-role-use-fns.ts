import { ProjectMembershipRole } from "@app/db/schemas";
import { Grant, Permission, RuleSet, TPermissionRule } from "@app/domains/platform/access-control/ce/module";
import {
  ProjectPermissionAgentVaultAccessBundleActions,
  ProjectPermissionSet,
  ProjectPermissionSub
} from "@app/domains/platform/projects/ce/module";
import { TRoleDALFactory } from "@app/services/role/role-dal";

import { TAgentVaultAccessBundleDALFactory } from "../agent-vault-access-bundle/agent-vault-access-bundle-dal";

export type TAgentVaultUseTarget =
  | { subjectType: ProjectPermissionSub.AgentVaultAccessBundles; field: "accessBundleId"; id: string }
  | { subjectType: ProjectPermissionSub.AgentVaultServices; field: "serviceId"; id: string }
  | { subjectType: ProjectPermissionSub.AgentVaultSkills; field: "skillId"; id: string };

export const bundleUseTargets = (accessBundleIds: string[]): TAgentVaultUseTarget[] =>
  accessBundleIds.map((id) => ({
    subjectType: ProjectPermissionSub.AgentVaultAccessBundles,
    field: "accessBundleId",
    id
  }));

/**
 * Who can use something: Admin, and every custom role whose rules allow `use` on any of the targets, with how many
 * members hold each. A service or skill passes itself and every bundle that holds it, since using a bundle covers
 * everything it holds, whatever a role says on the item. Only roles count, since no Agent Vault project holds an
 * additional privilege.
 */
export const findRolesThatCanUse = async (
  {
    roleDAL,
    agentVaultAccessBundleDAL
  }: {
    roleDAL: Pick<TRoleDALFactory, "find">;
    agentVaultAccessBundleDAL: Pick<TAgentVaultAccessBundleDALFactory, "countRoleHolders">;
  },
  { projectId, targets }: { projectId: string; targets: TAgentVaultUseTarget[] }
) => {
  const [customRoles, holders] = await Promise.all([
    roleDAL.find({ projectId }, { sort: [["name", "asc"]] }),
    agentVaultAccessBundleDAL.countRoleHolders(projectId)
  ]);
  // Bundles, services and skills all name the action `use`.
  const canUseAny = (permissions: unknown) => {
    // Denies go last, as in a member's permission, so a deny holds whatever order it was saved in.
    const permission = Permission.fromRules<ProjectPermissionSet>({
      rules: RuleSet.merge([Grant.custom(permissions ?? []).customRules<TPermissionRule<ProjectPermissionSet>>()])
    });
    return targets.some((target) =>
      permission.can({
        action: ProjectPermissionAgentVaultAccessBundleActions.Use,
        subject: target.subjectType,
        fields: { [target.field]: target.id }
      })
    );
  };

  return [
    {
      id: null,
      slug: ProjectMembershipRole.Admin as string,
      name: "Admin",
      isBuiltIn: true,
      memberCount: holders.get(ProjectMembershipRole.Admin) ?? 0
    },
    ...customRoles
      .filter((role) => canUseAny(role.permissions))
      .map((role) => ({
        id: role.id as string | null,
        slug: role.slug,
        name: role.name,
        isBuiltIn: false,
        memberCount: holders.get(role.id) ?? 0
      }))
  ];
};
