import { randomUUID } from "node:crypto";

import {
  AccessScope,
  OrgMembershipRole,
  PkiResourceRole,
  ProjectMembershipRole,
  ProjectType,
  RESOURCE_SCOPE,
  ResourceType
} from "@app/db/schemas";
import { ReadFrom } from "@app/domains/lib/data-access";
import { PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import {
  actorContext,
  actorOrg,
  identityPrincipal,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { buildProjects } from "@app/domains/platform/projects/ce/testing/build-projects";

import {
  PKI_RESOURCE_PERMISSION_SUB,
  PkiResourcePermissionActions,
  TPkiManagedResourceType
} from "../../models/pki-resource-roles";
import { PkiResourcePermissionService } from "./service";

const arrange = () => {
  const projects = buildProjects();
  const org = actorOrg();
  const orgId = org.id;
  const projectId = projects.projectStore.add({ orgId, type: ProjectType.CertificateManager }).id;
  const userId = randomUUID();
  const identityId = randomUUID();
  const service = new PkiResourcePermissionService(
    projects.projectResourcePermissionService,
    projects.actorGrantsService
  );

  const userActor = () => actorContext({ principal: userPrincipal({ id: userId }), org });
  const identityActor = () => actorContext({ principal: identityPrincipal({ id: identityId }), org });

  const addOrgRole = (actor: { userId?: string; identityId?: string }) =>
    projects.seed.membership({
      scope: AccessScope.Organization,
      orgId,
      actor,
      roles: [{ role: OrgMembershipRole.Member }]
    });

  const addProjectRole = (actor: { userId?: string; identityId?: string }, role: ProjectMembershipRole) =>
    projects.seed.membership({
      scope: AccessScope.Project,
      orgId,
      projectId,
      actor,
      roles: [{ role }]
    });

  const addResourceGrant = ({
    actor,
    resourceType,
    resourceId,
    role,
    isTemporary = false,
    temporaryAccessEndTime,
    isActive = true
  }: {
    actor: { userId?: string; identityId?: string; groupId?: string };
    resourceType: TPkiManagedResourceType;
    resourceId: string;
    role: PkiResourceRole;
    isTemporary?: boolean;
    temporaryAccessEndTime?: Date;
    isActive?: boolean;
  }) =>
    projects.seed.membership({
      scope: RESOURCE_SCOPE,
      orgId,
      projectId,
      resourceType,
      resourceId,
      actor,
      isActive,
      roles: [{ role, isTemporary, temporaryAccessEndTime }]
    });

  return {
    projects,
    orgId,
    projectId,
    userId,
    identityId,
    service,
    userActor,
    identityActor,
    addOrgRole,
    addProjectRole,
    addResourceGrant
  };
};

describe("PkiResourcePermissionService", () => {
  test.each([
    ResourceType.CertificateAuthority,
    ResourceType.CertificatePolicy,
    ResourceType.CertificateProfile
  ] as const)("gives a Product Member implicit Read and nothing else on %s", async (resourceType) => {
    const { service, userActor, userId, projectId, addProjectRole } = arrange();
    await addProjectRole({ userId }, ProjectMembershipRole.Member);
    const resourceId = randomUUID();

    const caps = await service.getCallerCapabilities({
      actor: userActor(),
      projectId,
      resourceType,
      resourceId
    });

    expect(caps).toEqual({
      canRead: true,
      canEdit: false,
      canDelete: false,
      canRevoke: false,
      canManageDeleteProtection: false,
      canManageAccess: false,
      isProjectAdmin: false,
      isImplicitAdmin: false,
      tier: "read"
    });
  });

  test("gives an unowned Product Admin Read + ManageAccess only (no implicit Edit/Delete/Revoke)", async () => {
    const { service, userActor, userId, projectId, addProjectRole } = arrange();
    await addProjectRole({ userId }, ProjectMembershipRole.Admin);
    const resourceId = randomUUID();

    const caps = await service.getCallerCapabilities({
      actor: userActor(),
      projectId,
      resourceType: ResourceType.CertificateAuthority,
      resourceId
    });

    expect(caps).toEqual({
      canRead: true,
      canEdit: false,
      canDelete: false,
      canRevoke: false,
      canManageDeleteProtection: false,
      canManageAccess: true,
      isProjectAdmin: true,
      isImplicitAdmin: true,
      tier: "read"
    });
  });

  test("gives a Member with permanent Edit grant Read + Edit, not Delete/Revoke/DeleteProtection/ManageAccess", async () => {
    const { service, userActor, userId, projectId, addProjectRole, addResourceGrant } = arrange();
    await addProjectRole({ userId }, ProjectMembershipRole.Member);
    const resourceId = randomUUID();
    await addResourceGrant({
      actor: { userId },
      resourceType: ResourceType.CertificateAuthority,
      resourceId,
      role: PkiResourceRole.Edit
    });

    const caps = await service.getCallerCapabilities({
      actor: userActor(),
      projectId,
      resourceType: ResourceType.CertificateAuthority,
      resourceId
    });

    expect(caps.canRead).toBe(true);
    expect(caps.canEdit).toBe(true);
    expect(caps.canDelete).toBe(false);
    expect(caps.canRevoke).toBe(false);
    expect(caps.canManageDeleteProtection).toBe(false);
    expect(caps.canManageAccess).toBe(false);
    expect(caps.tier).toBe("edit");
  });

  test("gives a Member with unexpired temporary Edit grant Read + Edit, and drops to implicit Read once expired", async () => {
    const { service, userActor, userId, projectId, addProjectRole, addResourceGrant } = arrange();
    await addProjectRole({ userId }, ProjectMembershipRole.Member);

    const activeCaId = randomUUID();
    await addResourceGrant({
      actor: { userId },
      resourceType: ResourceType.CertificateAuthority,
      resourceId: activeCaId,
      role: PkiResourceRole.Edit,
      isTemporary: true,
      temporaryAccessEndTime: new Date(Date.now() + 60 * 60 * 1000)
    });

    const expiredCaId = randomUUID();
    await addResourceGrant({
      actor: { userId },
      resourceType: ResourceType.CertificateAuthority,
      resourceId: expiredCaId,
      role: PkiResourceRole.Edit,
      isTemporary: true,
      temporaryAccessEndTime: new Date(Date.now() - 60 * 1000)
    });

    const activeCaps = await service.getCallerCapabilities({
      actor: userActor(),
      projectId,
      resourceType: ResourceType.CertificateAuthority,
      resourceId: activeCaId
    });
    expect(activeCaps.canEdit).toBe(true);
    expect(activeCaps.tier).toBe("edit");

    const expiredCaps = await service.getCallerCapabilities({
      actor: userActor(),
      projectId,
      resourceType: ResourceType.CertificateAuthority,
      resourceId: expiredCaId
    });
    expect(expiredCaps.canRead).toBe(true);
    expect(expiredCaps.canEdit).toBe(false);
    expect(expiredCaps.tier).toBe("read");

    const editableIds = await service.getEditableResourceIds({
      actor: userActor(),
      projectId,
      resourceType: ResourceType.CertificateAuthority
    });
    expect(editableIds.has(activeCaId)).toBe(true);
    expect(editableIds.has(expiredCaId)).toBe(false);
  });

  test("gives a machine identity with Full Access full CA capabilities", async () => {
    const { service, identityActor, identityId, projectId, addProjectRole, addResourceGrant } = arrange();
    await addProjectRole({ identityId }, ProjectMembershipRole.Member);
    const resourceId = randomUUID();
    await addResourceGrant({
      actor: { identityId },
      resourceType: ResourceType.CertificateAuthority,
      resourceId,
      role: PkiResourceRole.FullAccess
    });

    const caps = await service.getCallerCapabilities({
      actor: identityActor(),
      projectId,
      resourceType: ResourceType.CertificateAuthority,
      resourceId
    });

    expect(caps.canRead).toBe(true);
    expect(caps.canEdit).toBe(true);
    expect(caps.canDelete).toBe(true);
    expect(caps.canRevoke).toBe(true);
    expect(caps.canManageDeleteProtection).toBe(true);
    expect(caps.canManageAccess).toBe(true);
    expect(caps.tier).toBe("full-access");
  });

  test("refuses an org member who is not in the Certificate Manager project and has no resource grant", async () => {
    const { service, userActor, userId, projectId, addOrgRole } = arrange();
    await addOrgRole({ userId });

    await expect(
      service.getResourcePermission({
        actor: userActor(),
        projectId,
        resourceType: ResourceType.CertificatePolicy,
        resourceId: randomUUID()
      })
    ).rejects.toBeInstanceOf(PermissionDeniedError);
  });

  test("forwards readFrom: Primary option to resource grant lookup", async () => {
    const { projects, service, userActor, userId, projectId, addProjectRole } = arrange();
    await addProjectRole({ userId }, ProjectMembershipRole.Member);
    const spy = vi.spyOn(projects.actorGrantsService, "getActorGrants");
    const resourceId = randomUUID();

    const perm = await service.getResourcePermission(
      {
        actor: userActor(),
        projectId,
        resourceType: ResourceType.CertificateProfile,
        resourceId
      },
      { readFrom: ReadFrom.Primary }
    );

    expect(
      perm.can({
        action: PkiResourcePermissionActions.Read,
        subject: PKI_RESOURCE_PERMISSION_SUB[ResourceType.CertificateProfile]
      })
    ).toBe(true);
    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: expect.objectContaining({
          scope: RESOURCE_SCOPE,
          resourceType: ResourceType.CertificateProfile,
          resourceId
        }) as unknown
      }),
      { readFrom: ReadFrom.Primary }
    );
  });

  test("refuses custom resource roles", async () => {
    const { projects, service, userActor, userId, orgId, projectId, addProjectRole } = arrange();
    await addProjectRole({ userId }, ProjectMembershipRole.Member);
    const customRole = await projects.seed.role({ owner: { orgId }, slug: "custom-pki" });
    const resourceId = randomUUID();
    await projects.seed.membership({
      scope: RESOURCE_SCOPE,
      orgId,
      projectId,
      resourceType: ResourceType.CertificateAuthority,
      resourceId,
      actor: { userId },
      roles: [{ role: "custom", customRoleId: customRole.id }]
    });

    await expect(
      service.getResourcePermission({
        actor: userActor(),
        projectId,
        resourceType: ResourceType.CertificateAuthority,
        resourceId
      })
    ).rejects.toBeInstanceOf(RuleViolationError);
  });
});
