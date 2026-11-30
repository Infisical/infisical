import { packRules } from "@casl/ability/extra";

import { AccessScope, ProjectMembershipRole, ProjectType } from "@app/db/schemas";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { KnexGrantSeeder } from "@app/domains/platform/access-control/ce/testing/knex-grant-seeder";
import {
  ProjectPermissionAgentVaultAccessBundleActions,
  ProjectPermissionAgentVaultSessionActions,
  ProjectPermissionSub
} from "@app/domains/platform/projects/ce/module";
import { buildProjectsModule } from "@app/domains/platform/projects/ce/testing/projects-module";
import { ActorType, AuthMethod } from "@app/lib/auth/actor-types";

import { AgentVaultProjectRoles } from "../../models/agent-vault-project-roles";
import { AccessBundlePermissionService } from "./service";

const BUNDLE_ID = "4c3b6f0e-8f5c-4a0b-9a51-0d2b1c7e5f21";
const OTHER_BUNDLE_ID = "9686cd1a-659d-48ad-b53c-ec27a39b0830";
const OTHER_ACTOR_ID = "6f1c3a9e-2d4b-4c7a-8e1f-9b3d5a7c0e24";

describe("AccessBundlePermissionService.getAgentVaultPermission", () => {
  const h = setupIntegration();

  const setup = async () => {
    const org = await h.factories.organization();
    const user = await h.factories.user();
    await h.factories.orgMembership({ orgId: org.id, userId: user.id });
    const { project } = await h.factories.project({ orgId: org.id, type: ProjectType.AgentVault, environments: [] });
    const seed = new KnexGrantSeeder(h.db);
    const addProjectRole = (role: string, customRoleId?: string) =>
      seed.membership({
        scope: AccessScope.Project,
        orgId: org.id,
        projectId: project.id,
        actor: { userId: user.id },
        roles: [{ role, customRoleId }]
      });
    const addCustomRole = async (rules: object[]) => {
      const role = await seed.role({
        owner: { projectId: project.id },
        slug: "bundle-user",
        permissions: packRules(rules as never)
      });
      return addProjectRole(ProjectMembershipRole.Custom, role.id);
    };
    const { projectPermissionService } = buildProjectsModule(h.db, { projectRoles: [new AgentVaultProjectRoles()] });
    const service = new AccessBundlePermissionService(projectPermissionService);
    const actor: TActorContext = {
      principal: {
        type: ActorType.USER,
        id: user.id,
        username: user.username,
        email: null,
        authMethod: AuthMethod.EMAIL,
        isSuperAdmin: false
      },
      org: {
        id: org.id,
        name: org.name,
        rootOrgId: org.id,
        parentOrgId: org.id,
        shouldUseNewPrivilegeSystem: true,
        ssoPolicy: { authEnforced: false, googleSsoAuthEnforced: false, bypassOrgAuthEnabled: false }
      }
    };
    const get = () => service.getAgentVaultPermission({ actor, projectId: project.id });
    return { get, addProjectRole, addCustomRole };
  };

  const useBundle = (accessBundleId: string) => ({
    action: ProjectPermissionAgentVaultAccessBundleActions.Use,
    subject: ProjectPermissionSub.AgentVaultAccessBundles,
    fields: { accessBundleId }
  });

  test("should let a custom role use exactly the bundles its rules name", async () => {
    // Setup
    const { get, addCustomRole } = await setup();
    await addCustomRole([
      {
        action: [ProjectPermissionAgentVaultAccessBundleActions.Use],
        subject: ProjectPermissionSub.AgentVaultAccessBundles,
        conditions: { accessBundleId: { $in: [BUNDLE_ID] } }
      }
    ]);

    // Action
    const { permission } = await get();

    // Assert
    expect(permission.can(useBundle(BUNDLE_ID))).toBe(true);
    expect(permission.can(useBundle(OTHER_BUNDLE_ID))).toBe(false);
    expect(
      permission.can({
        action: ProjectPermissionAgentVaultSessionActions.Create,
        subject: ProjectPermissionSub.AgentVaultSessions
      })
    ).toBe(false);
  });

  test("should give a Member row the role migration hasn't converted no rules", async () => {
    // Setup
    const { get, addProjectRole } = await setup();
    await addProjectRole(ProjectMembershipRole.Member);

    // Action
    const { permission } = await get();

    // Assert
    expect(permission.rules).toEqual([]);
  });

  test("should let an admin use every bundle and read any session", async () => {
    // Setup
    const { get, addProjectRole } = await setup();
    await addProjectRole(ProjectMembershipRole.Admin);

    // Action
    const { permission } = await get();

    // Assert
    expect(permission.can(useBundle(BUNDLE_ID))).toBe(true);
    expect(
      permission.can({
        action: ProjectPermissionAgentVaultSessionActions.Read,
        subject: ProjectPermissionSub.AgentVaultSessions,
        fields: { actorId: OTHER_ACTOR_ID }
      })
    ).toBe(true);
  });
});
