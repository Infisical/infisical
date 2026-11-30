import { randomUUID } from "node:crypto";

import { AccessScope, ProjectMembershipRole, ProjectType } from "@app/db/schemas";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { PermissionDeniedError } from "@app/domains/lib/errors";
import { RuleIdentity } from "@app/domains/platform/access-control/ce/module";
import { FakeActorGrantsService } from "@app/domains/platform/access-control/ce/testing/fake-actor-grants-service";
import { InMemoryGrantSeeder } from "@app/domains/platform/access-control/ce/testing/in-memory-grant-seeder";
import { InMemoryGrantStore } from "@app/domains/platform/access-control/ce/testing/in-memory-grant-store";
import {
  Project,
  ProjectAccess,
  ProjectPermission,
  ProjectPermissionAgentVaultAccessBundleActions,
  ProjectPermissionSub,
  TGetProjectPermissionInput,
  TProjectPermissionService
} from "@app/domains/platform/projects/ce/module";
import { ActorType, AuthMethod } from "@app/lib/auth/actor-types";

import { AgentVaultProjectRoles } from "../../models/agent-vault-project-roles";
import { AccessBundlePermissionService } from "./service";

const ORG_ID = "org-1";
const PROJECT_ID = "project-1";

const userActor = (userId: string): TActorContext => ({
  principal: {
    type: ActorType.USER,
    id: userId,
    username: "user",
    email: null,
    authMethod: AuthMethod.EMAIL,
    isSuperAdmin: false
  },
  org: {
    id: ORG_ID,
    name: "org",
    rootOrgId: ORG_ID,
    parentOrgId: ORG_ID,
    shouldUseNewPrivilegeSystem: true,
    ssoPolicy: { authEnforced: false, googleSsoAuthEnforced: false, bypassOrgAuthEnabled: false }
  }
});

const projectPermissionsOver = (actorGrantsService: FakeActorGrantsService) => {
  const getProjectPermission = vi.fn(async ({ actor, projectId }: TGetProjectPermissionInput) => {
    const { principal } = actor;
    if (principal.type !== ActorType.USER && principal.type !== ActorType.IDENTITY) {
      return ProjectPermission.forServiceToken({
        project: Project.restore({ id: projectId, name: "p", slug: "p", orgId: ORG_ID, type: ProjectType.AgentVault }),
        scopes: [],
        permissions: [],
        usesNewPrivilegeSystem: actor.org.shouldUseNewPrivilegeSystem
      });
    }
    const grants = await actorGrantsService.getCachedProjectGrants({
      actor: { type: principal.type, id: principal.id },
      orgId: ORG_ID,
      projectId
    });
    if (!grants.hasMembership) {
      throw new PermissionDeniedError({ name: "ProjectMembershipNotFound", message: "not a member" });
    }
    return ProjectAccess.create({
      project: Project.restore({ id: projectId, name: "p", slug: "p", orgId: ORG_ID, type: ProjectType.AgentVault }),
      grants,
      roles: new AgentVaultProjectRoles(),
      principal,
      identity: RuleIdentity.create({ id: principal.id, username: "user", metadata: {} }),
      usesNewPrivilegeSystem: actor.org.shouldUseNewPrivilegeSystem
    }).toPermission();
  });
  return { getProjectPermission } as unknown as TProjectPermissionService & {
    getProjectPermission: typeof getProjectPermission;
  };
};

const setup = () => {
  const grantStore = new InMemoryGrantStore();
  const seed = new InMemoryGrantSeeder(grantStore);
  const actorGrantsService = new FakeActorGrantsService(grantStore);
  const projectPermissionService = projectPermissionsOver(actorGrantsService);
  const service = new AccessBundlePermissionService(projectPermissionService);
  const userId = randomUUID();
  const actor = userActor(userId);
  const addProjectRole = (role: string) =>
    seed.membership({
      scope: AccessScope.Project,
      orgId: ORG_ID,
      projectId: PROJECT_ID,
      actor: { userId },
      roles: [{ role }]
    });
  return { service, actor, projectPermissionService, addProjectRole };
};

const useBundle = {
  action: ProjectPermissionAgentVaultAccessBundleActions.Use,
  subject: ProjectPermissionSub.AgentVaultAccessBundles
};

describe("AccessBundlePermissionService.getAgentVaultPermission", () => {
  test("should check the project as an Agent Vault project", async () => {
    // Setup
    const { service, actor, addProjectRole, projectPermissionService } = setup();
    await addProjectRole(ProjectMembershipRole.Admin);

    // Action
    await service.getAgentVaultPermission({ actor, projectId: PROJECT_ID });

    // Assert
    expect(projectPermissionService.getProjectPermission).toHaveBeenCalledWith({
      actor,
      projectId: PROJECT_ID,
      type: ProjectType.AgentVault
    });
  });

  test("should give the admin the Agent Vault admin set", async () => {
    // Setup
    const { service, actor, addProjectRole } = setup();
    await addProjectRole(ProjectMembershipRole.Admin);

    // Action
    const { permission } = await service.getAgentVaultPermission({ actor, projectId: PROJECT_ID });

    // Assert
    expect(permission.can(useBundle)).toBe(true);
  });

  test("should give a Member row the role migration hasn't converted no rules", async () => {
    // Setup
    const { service, actor, addProjectRole } = setup();
    await addProjectRole(ProjectMembershipRole.Member);

    // Action
    const { permission } = await service.getAgentVaultPermission({ actor, projectId: PROJECT_ID });

    // Assert
    expect(permission.hasRole({ slug: ProjectMembershipRole.Member })).toBe(true);
    expect(permission.rules).toEqual([]);
  });

  test("should refuse a non-member", async () => {
    // Setup
    const { service, actor } = setup();

    // Action
    const result = service.getAgentVaultPermission({ actor, projectId: PROJECT_ID });

    // Assert
    await expect(result).rejects.toThrow(PermissionDeniedError);
  });
});
