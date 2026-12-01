import { AbilityBuilder, createMongoAbility, MongoAbility } from "@casl/ability";

import {
  ProjectPermissionActions,
  ProjectPermissionAgentVaultAccessBundleActions,
  ProjectPermissionAgentVaultDelegationActions,
  ProjectPermissionAgentVaultHookActions,
  ProjectPermissionAgentVaultProxyActions,
  ProjectPermissionAgentVaultServiceActions,
  ProjectPermissionAgentVaultSessionActions,
  ProjectPermissionAgentVaultSkillActions,
  ProjectPermissionAgentVaultVariableActions,
  ProjectPermissionAppConnectionActions,
  ProjectPermissionAuditLogsActions,
  ProjectPermissionGroupActions,
  ProjectPermissionIdentityActions,
  ProjectPermissionMemberActions,
  ProjectPermissionSet,
  ProjectPermissionSub
} from "@app/domains/platform/projects/ce/module";

// The admin set is written out rather than aliased to projectAdminPermissions: an Agent Vault admin has
// no business rotating CMEKs or minting service tokens.
const buildAgentVaultProjectAdminPermissionRules = () => {
  const { can, rules } = new AbilityBuilder<MongoAbility<ProjectPermissionSet>>(createMongoAbility);

  can(
    [
      ProjectPermissionAgentVaultAccessBundleActions.Read,
      ProjectPermissionAgentVaultAccessBundleActions.Use,
      ProjectPermissionAgentVaultAccessBundleActions.Create,
      ProjectPermissionAgentVaultAccessBundleActions.Edit,
      ProjectPermissionAgentVaultAccessBundleActions.Delete
    ],
    ProjectPermissionSub.AgentVaultAccessBundles
  );

  can(
    [
      ProjectPermissionAgentVaultServiceActions.Read,
      ProjectPermissionAgentVaultServiceActions.Use,
      ProjectPermissionAgentVaultServiceActions.Create,
      ProjectPermissionAgentVaultServiceActions.Edit,
      ProjectPermissionAgentVaultServiceActions.Delete
    ],
    ProjectPermissionSub.AgentVaultServices
  );

  can(
    [
      ProjectPermissionAgentVaultSessionActions.Read,
      ProjectPermissionAgentVaultSessionActions.Create,
      ProjectPermissionAgentVaultSessionActions.Edit,
      ProjectPermissionAgentVaultSessionActions.Revoke,
      ProjectPermissionAgentVaultSessionActions.CreateWithInlineServices,
      ProjectPermissionAgentVaultSessionActions.CreateWithInlineSkills
    ],
    ProjectPermissionSub.AgentVaultSessions
  );

  can(
    [ProjectPermissionAgentVaultDelegationActions.Read, ProjectPermissionAgentVaultDelegationActions.Edit],
    ProjectPermissionSub.AgentVaultDelegations
  );

  can(
    [
      ProjectPermissionAgentVaultProxyActions.Read,
      ProjectPermissionAgentVaultProxyActions.Create,
      ProjectPermissionAgentVaultProxyActions.Edit,
      ProjectPermissionAgentVaultProxyActions.Delete,
      ProjectPermissionAgentVaultProxyActions.IssueToken,
      ProjectPermissionAgentVaultProxyActions.Revoke
    ],
    ProjectPermissionSub.AgentVaultProxies
  );

  can(
    [
      ProjectPermissionAgentVaultSkillActions.Read,
      ProjectPermissionAgentVaultSkillActions.Use,
      ProjectPermissionAgentVaultSkillActions.Create,
      ProjectPermissionAgentVaultSkillActions.Edit,
      ProjectPermissionAgentVaultSkillActions.Delete
    ],
    ProjectPermissionSub.AgentVaultSkills
  );

  can(
    [
      ProjectPermissionAgentVaultVariableActions.Read,
      ProjectPermissionAgentVaultVariableActions.Create,
      ProjectPermissionAgentVaultVariableActions.Edit,
      ProjectPermissionAgentVaultVariableActions.Delete,
      ProjectPermissionAgentVaultVariableActions.ReadValue
    ],
    ProjectPermissionSub.AgentVaultVariables
  );

  can(
    [
      ProjectPermissionAgentVaultHookActions.Read,
      ProjectPermissionAgentVaultHookActions.Create,
      ProjectPermissionAgentVaultHookActions.Edit,
      ProjectPermissionAgentVaultHookActions.Delete
    ],
    ProjectPermissionSub.AgentVaultHooks
  );

  can(
    [
      ProjectPermissionAppConnectionActions.Read,
      ProjectPermissionAppConnectionActions.Create,
      ProjectPermissionAppConnectionActions.Edit,
      ProjectPermissionAppConnectionActions.Delete,
      ProjectPermissionAppConnectionActions.Connect
    ],
    ProjectPermissionSub.AppConnections
  );

  can(
    [
      ProjectPermissionMemberActions.Create,
      ProjectPermissionMemberActions.Edit,
      ProjectPermissionMemberActions.Delete,
      ProjectPermissionMemberActions.Read,
      ProjectPermissionMemberActions.GrantPrivileges,
      ProjectPermissionMemberActions.AssignRole,
      ProjectPermissionMemberActions.AssignAdditionalPrivileges
    ],
    ProjectPermissionSub.Member
  );

  can(
    [
      ProjectPermissionGroupActions.Create,
      ProjectPermissionGroupActions.Edit,
      ProjectPermissionGroupActions.Delete,
      ProjectPermissionGroupActions.Read,
      ProjectPermissionGroupActions.GrantPrivileges,
      ProjectPermissionGroupActions.AssignRole
    ],
    ProjectPermissionSub.Groups
  );

  can(
    [
      ProjectPermissionIdentityActions.Create,
      ProjectPermissionIdentityActions.Edit,
      ProjectPermissionIdentityActions.Delete,
      ProjectPermissionIdentityActions.Read,
      ProjectPermissionIdentityActions.GrantPrivileges,
      ProjectPermissionIdentityActions.AssignRole,
      ProjectPermissionIdentityActions.AssignAdditionalPrivileges,
      ProjectPermissionIdentityActions.GetToken,
      ProjectPermissionIdentityActions.CreateToken,
      ProjectPermissionIdentityActions.DeleteToken,
      ProjectPermissionIdentityActions.RevokeAuth,
      ProjectPermissionIdentityActions.EditAuth
    ],
    ProjectPermissionSub.Identity
  );

  [ProjectPermissionSub.Role, ProjectPermissionSub.Settings].forEach((subject) => {
    can(
      [
        ProjectPermissionActions.Read,
        ProjectPermissionActions.Edit,
        ProjectPermissionActions.Create,
        ProjectPermissionActions.Delete
      ],
      subject
    );
  });

  can([ProjectPermissionActions.Edit, ProjectPermissionActions.Delete], ProjectPermissionSub.Project);

  can([ProjectPermissionAuditLogsActions.Read, ProjectPermissionAuditLogsActions.Edit], ProjectPermissionSub.AuditLogs);

  return rules;
};

export const agentVaultProjectAdminPermissions = buildAgentVaultProjectAdminPermissionRules();
