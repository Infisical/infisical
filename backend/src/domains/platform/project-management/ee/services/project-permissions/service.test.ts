import { randomUUID } from "node:crypto";

import { TActorContext } from "@app/domains/lib/actor-context";
import { ActorPermission } from "@app/domains/platform/access-control/ce/module";
import { Identity } from "@app/domains/platform/machine-identities/ce/module";
import { FakeIdentityService } from "@app/domains/platform/machine-identities/ce/testing/fake-identity-service";
import { ProjectPermission, ProjectPermissionSet } from "@app/domains/platform/projects/ce/module";
import { FakeSecretsPermissionService } from "@app/domains/secrets-manager/secrets/ce/testing/fake-secrets-permission-service";
import { ActorType } from "@app/lib/auth/actor-types";

import { InMemoryProjectPrivilegeLookupStore } from "../../testing/in-memory-project-privilege-lookup-store";
import { ProjectPermissionsService } from "./service";

const PROJECT_ID = randomUUID();
const ASSUMED_USER_ID = randomUUID();
const ASSUMED_IDENTITY_ID = randomUUID();

// What Secrets returns: the folder grant's rule on top of the roles.
const folderGrantRule = {
  action: "readValue",
  subject: "secrets",
  conditions: { environment: "prod", secretPath: { $glob: "/payments/**" } }
};

const actor = (assumed?: { projectId: string; actorType: ActorType.USER | ActorType.IDENTITY; actorId: string }) =>
  ({
    principal: { type: ActorType.USER, id: randomUUID(), assumed },
    org: { id: randomUUID() }
  }) as unknown as TActorContext;

const setup = () => {
  const lookupStore = new InMemoryProjectPrivilegeLookupStore();
  lookupStore.addUser(ASSUMED_USER_ID, {
    username: "ada",
    email: "ada@example.com",
    superAdmin: false,
    firstName: "Ada",
    lastName: "Lovelace"
  });
  const identityService = new FakeIdentityService();
  void identityService.identityStore.insert(
    Identity.restore({
      id: ASSUMED_IDENTITY_ID,
      name: "deployer",
      orgId: "org-1",
      projectId: null,
      hasDeleteProtection: false,
      isDisabled: false,
      authMethod: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      version: "1"
    })
  );
  const permission = Object.assign(
    ActorPermission.of<ProjectPermissionSet>({ rules: [folderGrantRule as never], usesNewPrivilegeSystem: true }),
    { memberships: [] }
  ) as unknown as ProjectPermission;
  const secretsPermissionService = new FakeSecretsPermissionService();
  const getProjectPermissionWithFolderGrants = vi.fn().mockResolvedValue(permission);
  secretsPermissionService.getProjectPermissionWithFolderGrants = getProjectPermissionWithFolderGrants;
  return {
    getProjectPermissionWithFolderGrants,
    service: new ProjectPermissionsService(secretsPermissionService, lookupStore, identityService)
  };
};

describe("ProjectPermissionsService", () => {
  test("should return the actor's permission with its folder grants", async () => {
    // Setup
    const t = setup();

    // Action
    const result = await t.service.getMyPermissions({ actor: actor(), projectId: PROJECT_ID });

    // Assert
    expect(t.getProjectPermissionWithFolderGrants).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: PROJECT_ID })
    );
    expect(JSON.stringify(result.permissions)).toContain("/payments/**");
    expect(result.assumedPrivilegeDetails).toBeUndefined();
  });

  test("should name an assumed user by first and last name with their email", async () => {
    // Setup
    const t = setup();

    // Action
    const result = await t.service.getMyPermissions({
      actor: actor({ projectId: PROJECT_ID, actorType: ActorType.USER, actorId: ASSUMED_USER_ID }),
      projectId: PROJECT_ID
    });

    // Assert
    expect(result.assumedPrivilegeDetails).toEqual({
      actorId: ASSUMED_USER_ID,
      actorType: ActorType.USER,
      actorName: "Ada Lovelace",
      actorEmail: "ada@example.com"
    });
  });

  test("should name an assumed identity", async () => {
    // Setup
    const t = setup();

    // Action
    const result = await t.service.getMyPermissions({
      actor: actor({ projectId: PROJECT_ID, actorType: ActorType.IDENTITY, actorId: ASSUMED_IDENTITY_ID }),
      projectId: PROJECT_ID
    });

    // Assert
    expect(result.assumedPrivilegeDetails).toMatchObject({ actorName: "deployer", actorType: ActorType.IDENTITY });
  });

  test("should leave out a privilege assumed in another project", async () => {
    // Setup
    const t = setup();

    // Action
    const result = await t.service.getMyPermissions({
      actor: actor({ projectId: randomUUID(), actorType: ActorType.USER, actorId: ASSUMED_USER_ID }),
      projectId: PROJECT_ID
    });

    // Assert
    expect(result.assumedPrivilegeDetails).toBeUndefined();
  });

  test("should refuse an assumed user that no longer exists", async () => {
    // Setup
    const t = setup();
    const missing = randomUUID();

    // Action
    const result = t.service.getMyPermissions({
      actor: actor({ projectId: PROJECT_ID, actorType: ActorType.USER, actorId: missing }),
      projectId: PROJECT_ID
    });

    // Assert
    await expect(result).rejects.toThrow(`User with ID ${missing} not found`);
  });
});
