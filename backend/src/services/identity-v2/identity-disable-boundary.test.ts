import { createMongoAbility, MongoAbility } from "@casl/ability";
import { describe, expect, test, vi } from "vitest";

import { AccessScope, OrgMembershipRole, ProjectMembershipRole } from "@app/db/schemas";
import { PERMISSION_BOUNDARY_ERROR_NAME } from "@app/domains/lib/errors";
import { ActorPermission, Permission } from "@app/domains/platform/access-control/ce/module";
import {
  orgAdminPermissions,
  orgNoAccessPermissions,
  OrgPermissionIdentityActions,
  OrgPermissionSubjects
} from "@app/domains/platform/organizations/ce/module";
import {
  projectAdminPermissions,
  projectNoAccessPermissions,
  ProjectPermissionIdentityActions,
  ProjectPermissionSub
} from "@app/domains/platform/projects/ce/module";

import { newOrgIdentityFactory } from "./org/org-identity-factory";
import { newProjectIdentityFactory } from "./project/project-identity-factory";

const ORG_ID = "org-id";
const PROJECT_ID = "project-id";
const IDENTITY_ID = "identity-id";

const orgAbilityByRole: Record<string, MongoAbility> = {
  [OrgMembershipRole.Admin]: createMongoAbility<MongoAbility>(orgAdminPermissions),
  [OrgMembershipRole.NoAccess]: createMongoAbility<MongoAbility>(orgNoAccessPermissions)
};

const projectAbilityByRole: Record<string, MongoAbility> = {
  [ProjectMembershipRole.Admin]: createMongoAbility<MongoAbility>(projectAdminPermissions),
  [ProjectMembershipRole.NoAccess]: createMongoAbility<MongoAbility>(projectNoAccessPermissions)
};

const orgIdentityEditor = createMongoAbility<MongoAbility>([
  {
    action: [OrgPermissionIdentityActions.Read, OrgPermissionIdentityActions.Edit],
    subject: OrgPermissionSubjects.Identity
  }
]);

const projectIdentityEditor = createMongoAbility<MongoAbility>([
  {
    action: [ProjectPermissionIdentityActions.Read, ProjectPermissionIdentityActions.Edit],
    subject: ProjectPermissionSub.Identity
  }
]);

const toPermission = (ability: MongoAbility) => Permission.fromRules({ rules: ability.rules as never });
const actorPermissionOf = (ability: MongoAbility) =>
  ActorPermission.of({ rules: ability.rules as never, usesNewPrivilegeSystem: false });

const actor = { principal: { type: "user", id: "actor-id" }, org: { id: ORG_ID, shouldUseNewPrivilegeSystem: false } };

const createOrgGuard = (actorPermission: MongoAbility, targetRole: string = OrgMembershipRole.Admin) => {
  const factory = newOrgIdentityFactory({
    orgPermissionService: {
      getOrgPermission: vi.fn().mockResolvedValue(actorPermissionOf(actorPermission)),
      getOrgPermissionByRoles: vi
        .fn()
        .mockImplementation(({ roles }: { roles: string[] }) =>
          roles.map((role) => ({ permission: toPermission(orgAbilityByRole[role]) }))
        )
    } as never,
    membershipIdentityDAL: { getIdentityById: vi.fn().mockResolvedValue({ roles: [{ role: targetRole }] }) } as never
  });

  return () =>
    factory.onSetIdentityDisabledGuard({
      actor,
      scopeData: { scope: AccessScope.Organization, orgId: ORG_ID },
      selector: { identityId: IDENTITY_ID },
      data: { isDisabled: true }
    } as never);
};

const createProjectGuard = (actorPermission: MongoAbility, targetRole: string = ProjectMembershipRole.Admin) => {
  const factory = newProjectIdentityFactory({
    secretsPermissionService: {
      getProjectPermissionWithFolderGrants: vi.fn().mockResolvedValue(actorPermissionOf(actorPermission))
    } as never,
    projectPermissionService: {
      getProjectPermissionByRoles: vi
        .fn()
        .mockImplementation(({ roles }: { roles: string[] }) =>
          roles.map((role) => ({ permission: toPermission(projectAbilityByRole[role]) }))
        )
    } as never,
    membershipIdentityDAL: { getIdentityById: vi.fn().mockResolvedValue({ roles: [{ role: targetRole }] }) } as never
  });

  return () =>
    factory.onSetIdentityDisabledGuard({
      actor,
      scopeData: { scope: AccessScope.Project, orgId: ORG_ID, projectId: PROJECT_ID },
      selector: { identityId: IDENTITY_ID },
      data: { isDisabled: true }
    } as never);
};

describe("identity v2 disable guard privilege boundary", () => {
  test("an actor holding only identity:edit cannot disable or enable an Admin identity", async () => {
    await expect(createOrgGuard(orgIdentityEditor)()).rejects.toMatchObject({ name: PERMISSION_BOUNDARY_ERROR_NAME });
    await expect(createProjectGuard(projectIdentityEditor)()).rejects.toMatchObject({
      name: PERMISSION_BOUNDARY_ERROR_NAME
    });
  });

  test("an admin actor is unaffected", async () => {
    await expect(createOrgGuard(orgAbilityByRole[OrgMembershipRole.Admin])()).resolves.toBeUndefined();
    await expect(createProjectGuard(projectAbilityByRole[ProjectMembershipRole.Admin])()).resolves.toBeUndefined();
  });

  test("an identity that holds nothing above the actor can be disabled with identity:edit alone", async () => {
    await expect(createOrgGuard(orgIdentityEditor, OrgMembershipRole.NoAccess)()).resolves.toBeUndefined();
    await expect(createProjectGuard(projectIdentityEditor, ProjectMembershipRole.NoAccess)()).resolves.toBeUndefined();
  });
});
