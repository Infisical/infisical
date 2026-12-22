import { describe, expect, test, vi } from "vitest";

import { AccessScope, ProjectMembershipRole, ProjectType, TemporaryPermissionMode } from "@app/db/schemas";
import { Actor } from "@app/domains/lib/actor-context";
import { PERMISSION_BOUNDARY_ERROR_NAME } from "@app/domains/lib/errors";
import { identityPrincipal } from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { ProjectPermissionIdentityActions, ProjectPermissionSub } from "@app/domains/platform/projects/ce/module";

import { IDENTITY_AUTHENTICATION_RESOURCE_TYPE } from "../../models/identity-events";
import { IDENTITY_DISABLED_SCOPE } from "../../models/revocation-marker";
import {
  buildActor,
  buildIdentityServices,
  ORG_ID,
  PROJECT_ID,
  retainProjectAdmin
} from "../../testing/identity-services-fixture";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

const PROTECTED = "Cannot delete identity while delete protection is enabled";

const projectDeleter = [
  {
    action: [ProjectPermissionIdentityActions.Read, ProjectPermissionIdentityActions.Delete],
    subject: ProjectPermissionSub.Identity
  }
];

describe("ProjectIdentityService.deleteProjectIdentity", () => {
  test("deletes the identity and reaps its alerts in the delete's transaction", async () => {
    const services = buildIdentityServices();
    const identity = await services.seedIdentity({ projectId: PROJECT_ID });

    await services.projectIdentityService.deleteProjectIdentity({
      actor: buildActor(),
      projectId: PROJECT_ID,
      identityId: identity.id
    });

    expect(await services.identityStore.findById(identity.id)).toBeNull();
    expect(services.revocationsFor(identity.id)).toHaveLength(1);
    const [reaped, ...more] = services.alertLifecycleService.deletedForDeletedResource;
    expect(more).toHaveLength(0);
    expect(reaped).toMatchObject({ resourceType: IDENTITY_AUTHENTICATION_RESOURCE_TYPE, resourceId: identity.id });
    expect(reaped.transaction).not.toBeNull();
  });

  test.each([ProjectType.CertificateManager, ProjectType.PAM, ProjectType.AgentVault])(
    "refuses deleting the last admin identity in %s, and nothing is reaped",
    async (projectType) => {
      const services = buildIdentityServices({ projectType, retainAdmin: retainProjectAdmin(PROJECT_ID) });
      const identity = await services.seedIdentity({ projectId: PROJECT_ID });

      await expect(
        services.projectIdentityService.deleteProjectIdentity({
          actor: buildActor(),
          projectId: PROJECT_ID,
          identityId: identity.id
        })
      ).rejects.toThrow("must keep at least one admin");

      expect(services.retainAdminIn).toHaveBeenCalledWith({ id: PROJECT_ID, type: projectType });
      expect(await services.identityStore.findById(identity.id)).not.toBeNull();
      expect(services.alertLifecycleService.deletedForDeletedResource).toHaveLength(0);
      expect(services.revocationsFor(identity.id)).toHaveLength(0);
    }
  );

  test("an admin identity can go while another admin remains", async () => {
    const services = buildIdentityServices({
      projectType: ProjectType.PAM,
      retainAdmin: retainProjectAdmin(PROJECT_ID)
    });
    await services.seedIdentity({ projectId: PROJECT_ID });
    const identity = await services.seedIdentity({ projectId: PROJECT_ID });

    await services.projectIdentityService.deleteProjectIdentity({
      actor: buildActor(),
      projectId: PROJECT_ID,
      identityId: identity.id
    });

    expect(await services.identityStore.findById(identity.id)).toBeNull();
  });

  test("delete protection stops the delete before anything is reaped", async () => {
    const services = buildIdentityServices();
    const identity = await services.seedIdentity({ projectId: PROJECT_ID, hasDeleteProtection: true });

    await expect(
      services.projectIdentityService.deleteProjectIdentity({
        actor: buildActor(),
        projectId: PROJECT_ID,
        identityId: identity.id
      })
    ).rejects.toThrow(PROTECTED);
    expect(services.alertLifecycleService.deletedForDeletedResource).toHaveLength(0);
  });

  test("an identity of another project is not found", async () => {
    const services = buildIdentityServices();
    const identity = await services.seedIdentity({ projectId: "other-project" });

    await expect(
      services.projectIdentityService.deleteProjectIdentity({
        actor: buildActor(),
        projectId: PROJECT_ID,
        identityId: identity.id
      })
    ).rejects.toThrow(`Identity with id ${identity.id} not found`);
  });

  test("the delete is bounded by the identity's project roles on the legacy system only", async () => {
    const legacy = buildIdentityServices({ actorRules: projectDeleter });
    const admin = await legacy.seedIdentity({ projectId: PROJECT_ID, projectRole: ProjectMembershipRole.Admin });
    await expect(
      legacy.projectIdentityService.deleteProjectIdentity({
        actor: buildActor({ shouldUseNewPrivilegeSystem: false }),
        projectId: PROJECT_ID,
        identityId: admin.id
      })
    ).rejects.toMatchObject({ name: PERMISSION_BOUNDARY_ERROR_NAME });

    const noAccess = await legacy.seedIdentity({
      projectId: PROJECT_ID,
      projectRole: ProjectMembershipRole.NoAccess
    });
    await expect(
      legacy.projectIdentityService.deleteProjectIdentity({
        actor: buildActor({ shouldUseNewPrivilegeSystem: false }),
        projectId: PROJECT_ID,
        identityId: noAccess.id
      })
    ).resolves.toMatchObject({ id: noAccess.id });

    const current = buildIdentityServices({ actorRules: projectDeleter });
    const otherAdmin = await current.seedIdentity({ projectId: PROJECT_ID });
    await expect(
      current.projectIdentityService.deleteProjectIdentity({
        actor: buildActor(),
        projectId: PROJECT_ID,
        identityId: otherAdmin.id
      })
    ).resolves.toMatchObject({ id: otherAdmin.id });
  });
});

describe("ProjectIdentityService and identities a project template created", () => {
  const arrange = async () => {
    const templateManagedIdentityIds = new Set<string>();
    const services = buildIdentityServices({ templateManagedIdentityIds });
    const identity = await services.seedIdentity({ projectId: PROJECT_ID });
    templateManagedIdentityIds.add(identity.id);
    return { services, identity };
  };

  test("refuses to delete one and keeps it", async () => {
    const { services, identity } = await arrange();

    await expect(
      services.projectIdentityService.deleteProjectIdentity({
        actor: buildActor(),
        projectId: PROJECT_ID,
        identityId: identity.id
      })
    ).rejects.toThrow("Managed by the project template");
    expect(await services.identityStore.findById(identity.id)).not.toBeNull();
  });

  test("refuses a rename or a delete protection change, but saves metadata", async () => {
    const { services, identity } = await arrange();
    const update = (changes: { name?: string; hasDeleteProtection?: boolean }) =>
      services.projectIdentityService.updateProjectIdentity({
        actor: buildActor(),
        projectId: PROJECT_ID,
        identityId: identity.id,
        ...changes
      });

    await expect(update({ name: "renamed" })).rejects.toThrow("Managed by the project template");
    await expect(update({ hasDeleteProtection: !identity.hasDeleteProtection })).rejects.toThrow(
      "Managed by the project template"
    );
    await expect(
      services.projectIdentityService.updateProjectIdentity({
        actor: buildActor(),
        projectId: PROJECT_ID,
        identityId: identity.id,
        name: identity.name,
        metadata: [{ key: "team", value: "platform" }]
      })
    ).resolves.toBeDefined();
  });
});

describe("ProjectIdentityService.createProjectIdentity", () => {
  const projectRolesOf = async (services: ReturnType<typeof buildIdentityServices>, identityId: string) =>
    (
      await services.membershipService.getMember(
        { scope: AccessScope.Project, orgId: ORG_ID, projectId: PROJECT_ID },
        Actor.identity(identityId)
      )
    )?.roles.map((role) => role.toJSON().role);

  test.each([
    [ProjectType.SecretManager, ProjectMembershipRole.NoAccess],
    [ProjectType.PAM, ProjectMembershipRole.Member]
  ])("without roles, an identity in %s starts as %s", async (projectType, expectedRole) => {
    const services = buildIdentityServices({ projectType });

    const created = await services.projectIdentityService.createProjectIdentity({
      actor: buildActor(),
      projectId: PROJECT_ID,
      name: "deployer",
      hasDeleteProtection: false
    });

    expect(created).toMatchObject({ orgId: ORG_ID, projectId: PROJECT_ID, authMethods: [] });
    expect(await projectRolesOf(services, created.id)).toEqual([expectedRole]);
    expect(services.usageMeteringService.emitted).toEqual([]);
    expect(services.usageMeteringService.emittedAll).toEqual([ORG_ID]);
  });

  test("refuses roles that are all temporary before anything is written", async () => {
    const services = buildIdentityServices();

    await expect(
      services.projectIdentityService.createProjectIdentity({
        actor: buildActor(),
        projectId: PROJECT_ID,
        name: "deployer",
        hasDeleteProtection: false,
        isDisabled: false,
        roles: [
          {
            role: ProjectMembershipRole.Admin,
            isTemporary: true,
            temporaryMode: TemporaryPermissionMode.Relative,
            temporaryRange: "1h",
            temporaryAccessStartTime: new Date().toISOString()
          }
        ]
      })
    ).rejects.toThrow("Identity must have at least one permanent role");
    expect(services.usageMeteringService.emitted).toHaveLength(0);
  });

  test("assigns the requested roles after the product's role check", async () => {
    const services = buildIdentityServices({ projectType: ProjectType.PAM });

    const created = await services.projectIdentityService.createProjectIdentity({
      actor: buildActor(),
      projectId: PROJECT_ID,
      name: "deployer",
      hasDeleteProtection: false,
      isDisabled: false,
      roles: [{ role: ProjectMembershipRole.Admin, isTemporary: false }]
    });

    expect(services.assertAllowsRoleSlugs).toHaveBeenCalledWith(ProjectType.PAM, [
      { role: ProjectMembershipRole.Admin, isTemporary: false }
    ]);
    expect(await projectRolesOf(services, created.id)).toEqual([ProjectMembershipRole.Admin]);
  });

  test("a custom role on a plan without RBAC is refused", async () => {
    const services = buildIdentityServices();
    services.licenseService.setPlan(ORG_ID, { rbac: false });

    await expect(
      services.projectIdentityService.createProjectIdentity({
        actor: buildActor(),
        projectId: PROJECT_ID,
        name: "deployer",
        hasDeleteProtection: false,
        isDisabled: false,
        roles: [{ role: "release-manager", isTemporary: false }]
      })
    ).rejects.toThrow("plan RBAC restriction");
  });
});

describe("ProjectIdentityService.listProjectIdentities", () => {
  test("drops identities the actor may not read, and counts every identity the project owns", async () => {
    const services = buildIdentityServices({
      actorRules: [
        {
          action: [ProjectPermissionIdentityActions.Read],
          subject: ProjectPermissionSub.Identity,
          conditions: { identityId: "visible" }
        }
      ]
    });
    const row = (id: string) => ({
      id,
      name: id,
      orgId: ORG_ID,
      projectId: PROJECT_ID,
      authMethod: null,
      hasDeleteProtection: false,
      isDisabled: false,
      createdAt: new Date(),
      updatedAt: new Date(),
      version: "1",
      metadata: []
    });
    services.listingStore.listIdentities.mockResolvedValue({ docs: [row("visible"), row("hidden")], count: 2 });

    const { docs, count } = await services.projectIdentityService.listProjectIdentities({
      actor: buildActor(),
      projectId: PROJECT_ID
    });

    expect(docs.map((identity) => identity.id)).toEqual(["visible"]);
    expect(count).toBe(2);
  });
});

describe("ProjectIdentityService.updateProjectIdentity", () => {
  const projectEditor = [
    {
      action: [ProjectPermissionIdentityActions.Read, ProjectPermissionIdentityActions.Edit],
      subject: ProjectPermissionSub.Identity
    }
  ];

  test("disables a project identity with a marker that refuses its tokens, and enables it again", async () => {
    const services = buildIdentityServices();
    const identity = await services.seedIdentity({ projectId: PROJECT_ID });

    const disabled = await services.projectIdentityService.setProjectIdentityDisabled({
      actor: buildActor(),
      projectId: PROJECT_ID,
      identityId: identity.id,
      isDisabled: true
    });
    const markersWhileDisabled = services.revocationsFor(identity.id);
    const enabled = await services.projectIdentityService.setProjectIdentityDisabled({
      actor: buildActor(),
      projectId: PROJECT_ID,
      identityId: identity.id,
      isDisabled: false
    });

    expect([disabled.isDisabled, enabled.isDisabled]).toEqual([true, false]);
    expect(markersWhileDisabled).toMatchObject([{ scope: IDENTITY_DISABLED_SCOPE }]);
    expect(services.revocationsFor(identity.id)).toEqual([]);
    expect(services.bumpRevocationVersion.mock.calls).toEqual([[identity.id], [identity.id]]);
  });

  test("a project identity can't disable itself, but can disable another identity", async () => {
    const services = buildIdentityServices();
    const self = await services.seedIdentity({ projectId: PROJECT_ID });
    const other = await services.seedIdentity({ projectId: PROJECT_ID, name: "other-bot" });
    const actor = () => buildActor({ principal: identityPrincipal({ id: self.id }) });

    await expect(
      services.projectIdentityService.setProjectIdentityDisabled({
        actor: actor(),
        projectId: PROJECT_ID,
        identityId: self.id,
        isDisabled: true
      })
    ).rejects.toThrow("A machine identity can't disable itself. Ask an admin or another identity to disable it.");
    expect((await services.identityStore.findById(self.id))?.isDisabled).toBe(false);
    expect(services.revocationsFor(self.id)).toEqual([]);

    await expect(
      services.projectIdentityService.setProjectIdentityDisabled({
        actor: actor(),
        projectId: PROJECT_ID,
        identityId: other.id,
        isDisabled: true
      })
    ).resolves.toMatchObject({ isDisabled: true });
  });

  test("disabling is bounded by the identity's project roles on the legacy system only", async () => {
    const legacy = buildIdentityServices({ actorRules: projectEditor });
    const admin = await legacy.seedIdentity({ projectId: PROJECT_ID, projectRole: ProjectMembershipRole.Admin });
    await expect(
      legacy.projectIdentityService.setProjectIdentityDisabled({
        actor: buildActor({ shouldUseNewPrivilegeSystem: false }),
        projectId: PROJECT_ID,
        identityId: admin.id,
        isDisabled: true
      })
    ).rejects.toMatchObject({ name: PERMISSION_BOUNDARY_ERROR_NAME });
    expect((await legacy.identityStore.findById(admin.id))?.isDisabled).toBe(false);

    const current = buildIdentityServices({ actorRules: projectEditor });
    const otherAdmin = await current.seedIdentity({ projectId: PROJECT_ID });
    await expect(
      current.projectIdentityService.setProjectIdentityDisabled({
        actor: buildActor(),
        projectId: PROJECT_ID,
        identityId: otherAdmin.id,
        isDisabled: true
      })
    ).resolves.toMatchObject({ isDisabled: true });
  });
});
