import { packRules } from "@casl/ability/extra";

import { ProjectMembershipRole } from "@app/db/schemas";
import { Grant, Permission } from "@app/domains/platform/access-control/ce/module";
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
  ProjectPermissionAuditLogsActions,
  ProjectPermissionCmekActions,
  ProjectPermissionGroupActions,
  ProjectPermissionIdentityActions,
  ProjectPermissionMemberActions,
  ProjectPermissionSecretSyncActions,
  ProjectPermissionSet,
  ProjectPermissionSub
} from "@app/domains/platform/projects/ce/module";

import { AgentVaultProjectRoles } from "./agent-vault-project-roles";
import { agentVaultProjectAdminPermissions } from "./permissions/agent-vault-roles";

const permissionFor = (slug: string, packedRules?: unknown) =>
  Permission.fromRules<ProjectPermissionSet>({
    rules: new AgentVaultProjectRoles().rulesFor(Grant.restore({ slug, packedRules }))
  });

type TAgentVaultPermission = ReturnType<typeof permissionFor>;

const can = (
  permission: TAgentVaultPermission,
  action: string,
  subject: ProjectPermissionSub,
  fields?: Record<string, unknown>
) => permission.can({ action, subject, fields } as Parameters<TAgentVaultPermission["can"]>[0]);

const OTHER_ACTOR_ID = "6f1c3a9e-2d4b-4c7a-8e1f-9b3d5a7c0e24";

// Each of these replaced a check on the admin role, so the admin set has to hold every one and no other role any.
const replacedRoleChecks = (permission: TAgentVaultPermission) =>
  Object.fromEntries([
    ...[
      ProjectPermissionAgentVaultSessionActions.Read,
      ProjectPermissionAgentVaultSessionActions.Edit,
      ProjectPermissionAgentVaultSessionActions.Revoke
    ].map((action) => [
      `sessions ${action} another actor's`,
      can(permission, action, ProjectPermissionSub.AgentVaultSessions, { actorId: OTHER_ACTOR_ID })
    ]),
    [
      "sessions create-with-inline-services",
      can(
        permission,
        ProjectPermissionAgentVaultSessionActions.CreateWithInlineServices,
        ProjectPermissionSub.AgentVaultSessions
      )
    ],
    ...Object.values(ProjectPermissionAgentVaultVariableActions).map((action) => [
      `variables ${action}`,
      can(permission, action, ProjectPermissionSub.AgentVaultVariables)
    ]),
    ...[
      ProjectPermissionAgentVaultHookActions.Create,
      ProjectPermissionAgentVaultHookActions.Edit,
      ProjectPermissionAgentVaultHookActions.Delete
    ].map((action) => [`hooks ${action}`, can(permission, action, ProjectPermissionSub.AgentVaultHooks)]),
    ["settings read", can(permission, ProjectPermissionActions.Read, ProjectPermissionSub.Settings)],
    ["settings edit", can(permission, ProjectPermissionActions.Edit, ProjectPermissionSub.Settings)],
    [
      "proxies edit",
      can(permission, ProjectPermissionAgentVaultProxyActions.Edit, ProjectPermissionSub.AgentVaultProxies)
    ],
    [
      "bundles edit",
      can(permission, ProjectPermissionAgentVaultAccessBundleActions.Edit, ProjectPermissionSub.AgentVaultAccessBundles)
    ],
    [
      "services edit",
      can(permission, ProjectPermissionAgentVaultServiceActions.Edit, ProjectPermissionSub.AgentVaultServices)
    ],
    ...[
      ProjectPermissionMemberActions.Create,
      ProjectPermissionMemberActions.Edit,
      ProjectPermissionMemberActions.Delete
    ].map((action) => [`users ${action}`, can(permission, action, ProjectPermissionSub.Member)]),
    ...[
      ProjectPermissionGroupActions.Create,
      ProjectPermissionGroupActions.Edit,
      ProjectPermissionGroupActions.Delete
    ].map((action) => [`groups ${action}`, can(permission, action, ProjectPermissionSub.Groups)]),
    ...[
      ProjectPermissionIdentityActions.Create,
      ProjectPermissionIdentityActions.Edit,
      ProjectPermissionIdentityActions.Delete
    ].map((action) => [`identities ${action}`, can(permission, action, ProjectPermissionSub.Identity)])
  ]) as Record<string, boolean>;

const allowed = (checks: Record<string, boolean>) => Object.keys(checks).filter((key) => checks[key]);

describe("AgentVaultProjectRoles.rulesFor", () => {
  test("should give only the admin set the actions that replaced role checks", () => {
    // Setup
    const adminChecks = replacedRoleChecks(permissionFor(ProjectMembershipRole.Admin));
    const noAccessChecks = replacedRoleChecks(permissionFor(ProjectMembershipRole.NoAccess));

    // Assert
    expect(allowed(adminChecks)).toEqual(Object.keys(adminChecks));
    expect(allowed(noAccessChecks)).toEqual([]);
  });

  test.each([
    ProjectMembershipRole.Member,
    ProjectMembershipRole.Viewer,
    ProjectMembershipRole.NoAccess,
    "removed-product-role"
  ])("should give the slug %s no rules, as a Member row the role migration hasn't converted yet", (slug) => {
    // Action
    const rules = new AgentVaultProjectRoles().rulesFor(Grant.restore({ slug }));

    // Assert
    expect(rules).toEqual([]);
  });

  test("should write the admin set out rather than alias the generic project admin", () => {
    // Setup
    const admin = permissionFor(ProjectMembershipRole.Admin);

    // Action
    const granted = [
      can(admin, ProjectPermissionAgentVaultAccessBundleActions.Use, ProjectPermissionSub.AgentVaultAccessBundles),
      can(admin, ProjectPermissionAgentVaultServiceActions.Use, ProjectPermissionSub.AgentVaultServices),
      can(admin, ProjectPermissionAgentVaultServiceActions.Edit, ProjectPermissionSub.AgentVaultServices),
      can(admin, ProjectPermissionAgentVaultSkillActions.Use, ProjectPermissionSub.AgentVaultSkills),
      can(admin, ProjectPermissionAgentVaultSkillActions.Create, ProjectPermissionSub.AgentVaultSkills),
      can(admin, ProjectPermissionAgentVaultSkillActions.Delete, ProjectPermissionSub.AgentVaultSkills),
      can(admin, ProjectPermissionAgentVaultProxyActions.Revoke, ProjectPermissionSub.AgentVaultProxies),
      can(admin, ProjectPermissionAgentVaultHookActions.Edit, ProjectPermissionSub.AgentVaultHooks),
      can(
        admin,
        ProjectPermissionAgentVaultSessionActions.CreateWithInlineSkills,
        ProjectPermissionSub.AgentVaultSessions
      ),
      can(admin, ProjectPermissionAgentVaultDelegationActions.Read, ProjectPermissionSub.AgentVaultDelegations),
      can(admin, ProjectPermissionAgentVaultDelegationActions.Edit, ProjectPermissionSub.AgentVaultDelegations),
      can(admin, ProjectPermissionAuditLogsActions.Edit, ProjectPermissionSub.AuditLogs),
      can(admin, ProjectPermissionActions.Edit, ProjectPermissionSub.Project)
    ];
    const notGranted = [
      can(admin, ProjectPermissionCmekActions.Rotate, ProjectPermissionSub.Cmek),
      can(admin, ProjectPermissionSecretSyncActions.Create, ProjectPermissionSub.SecretSyncs),
      can(admin, ProjectPermissionActions.Create, ProjectPermissionSub.ServiceTokens)
    ];

    // Assert
    expect(granted.every(Boolean)).toBe(true);
    expect(notGranted.some(Boolean)).toBe(false);
  });

  test("should read a custom role as exactly its own rules, so the full admin set grants what admin does", () => {
    // Setup
    const custom = permissionFor(ProjectMembershipRole.Custom, packRules(agentVaultProjectAdminPermissions));

    // Action
    const checks = replacedRoleChecks(custom);

    // Assert
    expect(allowed(checks)).toEqual(Object.keys(checks));
  });

  test("should let a custom role naming one bundle use that bundle and no other, and nothing else", () => {
    // Setup
    const custom = permissionFor(
      ProjectMembershipRole.Custom,
      packRules([
        {
          action: [ProjectPermissionAgentVaultAccessBundleActions.Use],
          subject: ProjectPermissionSub.AgentVaultAccessBundles,
          conditions: { accessBundleId: "bundle-1" }
        }
      ])
    );
    const use = ProjectPermissionAgentVaultAccessBundleActions.Use;
    const bundles = ProjectPermissionSub.AgentVaultAccessBundles;

    // Assert
    expect(can(custom, use, bundles, { accessBundleId: "bundle-1" })).toBe(true);
    expect(can(custom, use, bundles, { accessBundleId: "bundle-2" })).toBe(false);
    expect(can(custom, ProjectPermissionAgentVaultSessionActions.Create, ProjectPermissionSub.AgentVaultSessions)).toBe(
      false
    );
    expect(can(custom, ProjectPermissionAgentVaultServiceActions.Use, ProjectPermissionSub.AgentVaultServices)).toBe(
      false
    );
  });
});
