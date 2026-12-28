import { randomUUID } from "node:crypto";

import {
  AccessScope,
  OrgMembershipRole,
  ProjectMembershipRole,
  ProjectType,
  RESOURCE_SCOPE,
  ResourceMembershipRole,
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
import { OauthScope } from "@app/lib/auth/oauth-scopes";

import {
  PKI_RESOURCE_PERMISSION_SUB,
  PkiResourcePermissionActions,
  TPkiManagedResourceType,
  TPkiResourceRole
} from "../../models/pki-resource-roles";
import { PkiResourcePermissionService, TGetPkiResourcePermissionInput } from "./service";

const callerCapabilities = async (
  service: PkiResourcePermissionService,
  input: TGetPkiResourcePermissionInput,
  options?: { readFrom: ReadFrom }
) =>
  PkiResourcePermissionService.capabilitiesFromPermission(
    input.resourceType,
    await service.getResourcePermission(input, options)
  );

const arrange = () => {
  const projects = buildProjects();
  const org = actorOrg();
  const orgId = org.id;
  const projectId = projects.projectStore.add({ orgId, type: ProjectType.CertificateManager }).id;
  const userId = randomUUID();
  const identityId = randomUUID();
  const groupId = randomUUID();
  const service = new PkiResourcePermissionService(
    projects.projectResourcePermissionService,
    projects.actorGrantsService
  );

  const userActor = () => actorContext({ principal: userPrincipal({ id: userId }), org });
  const identityActor = () => actorContext({ principal: identityPrincipal({ id: identityId }), org });

  type TTestSeedActor = { userId: string } | { identityId: string } | { groupId: string };

  const addOrgRole = (actor: TTestSeedActor) =>
    projects.seed.membership({
      scope: AccessScope.Organization,
      orgId,
      actor,
      roles: [{ role: OrgMembershipRole.Member }]
    });

  const addProjectRole = (actor: TTestSeedActor, role: ProjectMembershipRole) =>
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
    isActive = true
  }: {
    actor: TTestSeedActor;
    resourceType: TPkiManagedResourceType;
    resourceId: string;
    role: TPkiResourceRole;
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
      roles: [{ role }]
    });

  return {
    projects,
    orgId,
    projectId,
    userId,
    identityId,
    groupId,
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

    const caps = await callerCapabilities(service, {
      actor: userActor(),
      projectId,
      resourceType,
      resourceId
    });

    expect(caps).toEqual({
      canRead: true,
      canEdit: false,
      canDelete: false,
      canManageAccess: false,
      isProjectAdmin: false
    });
  });

  test("gives an unowned Product Admin Read + ManageAccess only (no implicit Edit/Delete)", async () => {
    const { service, userActor, userId, projectId, addProjectRole } = arrange();
    await addProjectRole({ userId }, ProjectMembershipRole.Admin);
    const resourceId = randomUUID();

    const caps = await callerCapabilities(service, {
      actor: userActor(),
      projectId,
      resourceType: ResourceType.CertificateAuthority,
      resourceId
    });

    expect(caps).toEqual({
      canRead: true,
      canEdit: false,
      canDelete: false,
      canManageAccess: true,
      isProjectAdmin: true
    });
  });

  test("gives a Member with Operator role Read + Edit, not Delete/ManageAccess", async () => {
    const { service, userActor, userId, projectId, addProjectRole, addResourceGrant } = arrange();
    await addProjectRole({ userId }, ProjectMembershipRole.Member);
    const resourceId = randomUUID();
    await addResourceGrant({
      actor: { userId },
      resourceType: ResourceType.CertificateAuthority,
      resourceId,
      role: ResourceMembershipRole.Operator
    });

    const caps = await callerCapabilities(service, {
      actor: userActor(),
      projectId,
      resourceType: ResourceType.CertificateAuthority,
      resourceId
    });

    expect(caps).toEqual({
      canRead: true,
      canEdit: true,
      canDelete: false,
      canManageAccess: false,
      isProjectAdmin: false
    });
  });

  describe("MCP connections", () => {
    const { Read, Edit, Delete, ManageAccess, ManageDeleteProtection } = PkiResourcePermissionActions;
    const read = [OauthScope.CertificateManagerRead];
    const readWrite = [OauthScope.CertificateManagerRead, OauthScope.CertificateManagerWrite];
    const cases: {
      holder: string;
      productRole: ProjectMembershipRole;
      role?: TPkiResourceRole;
      scopes: OauthScope[];
      allowed: PkiResourcePermissionActions[];
    }[] = [
      { holder: "Member with no role", productRole: ProjectMembershipRole.Member, scopes: read, allowed: [Read] },
      { holder: "Member with no role", productRole: ProjectMembershipRole.Member, scopes: readWrite, allowed: [Read] },
      {
        holder: "Operator",
        productRole: ProjectMembershipRole.Member,
        role: ResourceMembershipRole.Operator,
        scopes: readWrite,
        allowed: [Read, Edit]
      },
      {
        holder: "Admin",
        productRole: ProjectMembershipRole.Member,
        role: ResourceMembershipRole.Admin,
        scopes: read,
        allowed: [Read]
      },
      {
        holder: "Admin",
        productRole: ProjectMembershipRole.Member,
        role: ResourceMembershipRole.Admin,
        scopes: readWrite,
        allowed: [Read, Edit, Delete]
      },
      {
        holder: "Product Admin with no role",
        productRole: ProjectMembershipRole.Admin,
        scopes: readWrite,
        allowed: [Read]
      },
      {
        holder: "Admin",
        productRole: ProjectMembershipRole.Admin,
        role: ResourceMembershipRole.Admin,
        scopes: [OauthScope.SecretsRead],
        allowed: []
      }
    ];
    const types: TPkiManagedResourceType[] = [
      ResourceType.CertificateAuthority,
      ResourceType.CertificatePolicy,
      ResourceType.CertificateProfile
    ];

    test.each(types.flatMap((resourceType) => cases.map((entry) => ({ resourceType, ...entry }))))(
      "$holder ($productRole) of a $resourceType keeps $allowed with $scopes",
      async ({ resourceType, productRole, role, scopes, allowed }) => {
        const { service, orgId, projectId, userId, addOrgRole, addProjectRole, addResourceGrant } = arrange();
        const resourceId = randomUUID();
        await addOrgRole({ userId });
        await addProjectRole({ userId }, productRole);
        if (role) await addResourceGrant({ actor: { userId }, resourceType, resourceId, role });

        const permission = await service.getResourcePermission({
          actor: actorContext({
            principal: userPrincipal({ id: userId, oauth: { clientId: "mcp-client", scopes } }),
            org: actorOrg({ id: orgId })
          }),
          projectId,
          resourceType,
          resourceId
        });

        const subject = PKI_RESOURCE_PERMISSION_SUB[resourceType];
        expect(
          [Read, Edit, Delete, ManageAccess, ManageDeleteProtection].filter((action) =>
            permission.can({ action, subject })
          )
        ).toEqual(allowed);
      }
    );
  });

  test("reads an upper-case resource ID as the same resource", async () => {
    const { service, userActor, userId, projectId, addProjectRole, addResourceGrant } = arrange();
    await addProjectRole({ userId }, ProjectMembershipRole.Member);
    const resourceId = randomUUID();
    await addResourceGrant({
      actor: { userId },
      resourceType: ResourceType.CertificatePolicy,
      resourceId,
      role: ResourceMembershipRole.Operator
    });

    const [lower, upper] = await Promise.all(
      [resourceId, resourceId.toUpperCase()].map((id) =>
        callerCapabilities(service, {
          actor: userActor(),
          projectId,
          resourceType: ResourceType.CertificatePolicy,
          resourceId: id
        })
      )
    );

    expect(lower.canEdit).toBe(true);
    expect(upper).toEqual(lower);
  });

  test("grants a user Admin capabilities and editable IDs through a Group resource grant", async () => {
    const { projects, service, userActor, userId, groupId, projectId, addProjectRole, addResourceGrant } = arrange();
    await addProjectRole({ userId }, ProjectMembershipRole.Member);
    await projects.seed.groupMember({ groupId, userId });
    const caId = randomUUID();
    await addResourceGrant({
      actor: { groupId },
      resourceType: ResourceType.CertificateAuthority,
      resourceId: caId,
      role: ResourceMembershipRole.Admin
    });

    const caps = await callerCapabilities(service, {
      actor: userActor(),
      projectId,
      resourceType: ResourceType.CertificateAuthority,
      resourceId: caId
    });
    expect(caps.canEdit).toBe(true);
    expect(caps.canDelete).toBe(true);
    expect(caps.canManageAccess).toBe(true);

    const editableIds = await service.getEditableResourceIds({
      actor: userActor(),
      projectId,
      resourceType: ResourceType.CertificateAuthority
    });
    expect(editableIds.has(caId)).toBe(true);
  });

  test("gives a machine identity with Admin role full CA capabilities", async () => {
    const { service, identityActor, identityId, projectId, addProjectRole, addResourceGrant } = arrange();
    await addProjectRole({ identityId }, ProjectMembershipRole.Member);
    const resourceId = randomUUID();
    await addResourceGrant({
      actor: { identityId },
      resourceType: ResourceType.CertificateAuthority,
      resourceId,
      role: ResourceMembershipRole.Admin
    });

    const caps = await callerCapabilities(service, {
      actor: identityActor(),
      projectId,
      resourceType: ResourceType.CertificateAuthority,
      resourceId
    });

    expect(caps.canRead).toBe(true);
    expect(caps.canEdit).toBe(true);
    expect(caps.canDelete).toBe(true);
    expect(caps.canManageAccess).toBe(true);
  });

  describe.each([
    ResourceType.CertificateAuthority,
    ResourceType.CertificatePolicy,
    ResourceType.CertificateProfile
  ] as const)("a caller with no live Certificate Manager membership and no grant on a %s", (resourceType) => {
    test.each([
      { label: "an org member who is not in Certificate Manager", role: null, expired: false },
      { label: "a user whose temporary Product role has expired", role: ProjectMembershipRole.Member, expired: true },
      { label: "a user whose only Product role is No Access", role: ProjectMembershipRole.NoAccess, expired: false }
    ])("refuses $label in product words, never the internal resource type", async ({ role, expired }) => {
      const { projects, service, userActor, userId, orgId, projectId, addOrgRole } = arrange();
      await addOrgRole({ userId });
      if (role) {
        await projects.seed.membership({
          scope: AccessScope.Project,
          orgId,
          projectId,
          actor: { userId },
          roles: [{ role, temporaryAccessEndTime: expired ? new Date(Date.now() - 60_000) : undefined }]
        });
      }

      const refusal = service.getResourcePermission({
        actor: userActor(),
        projectId,
        resourceType,
        resourceId: randomUUID()
      });

      await expect(refusal).rejects.toBeInstanceOf(PermissionDeniedError);
      const message = await refusal.catch((err: Error) => err.message);
      expect(message).toMatch(/not a member of Certificate Manager/);
      expect(message).not.toMatch(/certificate-(authority|policy|profile)/);
    });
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

  test("refuses a user with a stale resource Admin grant after they are removed from Certificate Manager", async () => {
    const { service, userActor, userId, projectId, addOrgRole, addResourceGrant } = arrange();
    await addOrgRole({ userId });
    const resourceId = randomUUID();
    await addResourceGrant({
      actor: { userId },
      resourceType: ResourceType.CertificateAuthority,
      resourceId,
      role: ResourceMembershipRole.Admin
    });

    await expect(
      service.getResourcePermission({
        actor: userActor(),
        projectId,
        resourceType: ResourceType.CertificateAuthority,
        resourceId
      })
    ).rejects.toThrow(/not a member of Certificate Manager/);
  });

  test.each([
    { label: "whose temporary Product Member role has expired", expired: true, role: ProjectMembershipRole.Member },
    { label: "who only holds NoAccess on Certificate Manager", expired: false, role: ProjectMembershipRole.NoAccess }
  ])("refuses a user $label even with an active resource Admin grant", async ({ expired, role }) => {
    const { projects, service, userActor, userId, orgId, projectId, addOrgRole, addResourceGrant } = arrange();
    await addOrgRole({ userId });
    await projects.seed.membership({
      scope: AccessScope.Project,
      orgId,
      projectId,
      actor: { userId },
      roles: [{ role, temporaryAccessEndTime: expired ? new Date(Date.now() - 60_000) : undefined }]
    });
    const resourceId = randomUUID();
    await addResourceGrant({
      actor: { userId },
      resourceType: ResourceType.CertificateAuthority,
      resourceId,
      role: ResourceMembershipRole.Admin
    });

    const refusal = service.getResourcePermission({
      actor: userActor(),
      projectId,
      resourceType: ResourceType.CertificateAuthority,
      resourceId
    });

    await expect(refusal).rejects.toBeInstanceOf(PermissionDeniedError);
    await expect(refusal).rejects.toThrow(/not a member of Certificate Manager/);
  });

  describe("getMyResourceRoles and getEditableResourceIds", () => {
    test.each([
      { label: "an org member who is not in Certificate Manager", role: null, expired: false },
      { label: "a user whose temporary Product role has expired", role: ProjectMembershipRole.Member, expired: true },
      { label: "a user whose only Product role is No Access", role: ProjectMembershipRole.NoAccess, expired: false }
    ])("refuses $label even with a resource Operator grant, as the action would", async ({ role, expired }) => {
      const { projects, service, userActor, userId, orgId, projectId, addOrgRole, addResourceGrant } = arrange();
      await addOrgRole({ userId });
      if (role) {
        await projects.seed.membership({
          scope: AccessScope.Project,
          orgId,
          projectId,
          actor: { userId },
          roles: [{ role, temporaryAccessEndTime: expired ? new Date(Date.now() - 60_000) : undefined }]
        });
      }
      const resourceId = randomUUID();
      await addResourceGrant({
        actor: { userId },
        resourceType: ResourceType.CertificateAuthority,
        resourceId,
        role: ResourceMembershipRole.Operator
      });
      const input = { actor: userActor(), projectId, resourceType: ResourceType.CertificateAuthority } as const;

      await expect(
        service.getResourcePermission({ ...input, resourceId }, { readFrom: ReadFrom.Primary })
      ).rejects.toThrow(/not a member of Certificate Manager/);
      await expect(service.getMyResourceRoles(input)).rejects.toThrow(/not a member of Certificate Manager/);
      await expect(service.getEditableResourceIds(input)).rejects.toThrow(/not a member of Certificate Manager/);
    });

    test("lists the role of a user in Certificate Manager only through a group", async () => {
      const { projects, service, userActor, userId, groupId, projectId, addOrgRole, addProjectRole, addResourceGrant } =
        arrange();
      await addOrgRole({ userId });
      await projects.seed.groupMember({ groupId, userId });
      await addProjectRole({ groupId }, ProjectMembershipRole.Member);
      const resourceId = randomUUID();
      await addResourceGrant({
        actor: { userId },
        resourceType: ResourceType.CertificateAuthority,
        resourceId,
        role: ResourceMembershipRole.Operator
      });
      const input = { actor: userActor(), projectId, resourceType: ResourceType.CertificateAuthority } as const;

      const caps = await callerCapabilities(service, { ...input, resourceId }, { readFrom: ReadFrom.Primary });
      const myRoles = await service.getMyResourceRoles(input);
      const editable = await service.getEditableResourceIds(input);

      expect(caps.canEdit).toBe(true);
      expect(myRoles).toEqual({ isProjectAdmin: false, rolesByResourceId: { [resourceId]: "operator" } });
      expect([...editable]).toEqual([resourceId]);
    });

    test("reads the caller's Product and resource memberships from the primary, as the action does", async () => {
      const { projects, service, userActor, userId, projectId, addProjectRole } = arrange();
      await addProjectRole({ userId }, ProjectMembershipRole.Member);
      const grantsSpy = vi.spyOn(projects.actorGrantsService, "getActorGrants");
      const resourcesSpy = vi.spyOn(projects.actorGrantsService, "listResourceMemberships");

      await service.getMyResourceRoles({
        actor: userActor(),
        projectId,
        resourceType: ResourceType.CertificateAuthority
      });

      expect(grantsSpy).toHaveBeenCalledWith(expect.anything(), { readFrom: ReadFrom.Primary });
      expect(resourcesSpy).toHaveBeenCalledWith(expect.anything(), { readFrom: ReadFrom.Primary });
    });
  });

  test("agrees on isProjectAdmin between getMyResourceRoles and the capabilities listAccess returns for a custom project role slugged admin", async () => {
    const { projects, service, userActor, userId, orgId, projectId } = arrange();
    const customAdminRole = await projects.seed.role({ owner: { projectId }, slug: ProjectMembershipRole.Admin });
    await projects.seed.membership({
      scope: AccessScope.Project,
      orgId,
      projectId,
      actor: { userId },
      roles: [{ role: "custom", customRoleId: customAdminRole.id }]
    });
    const resourceId = randomUUID();

    const [myRoles, caps] = await Promise.all([
      service.getMyResourceRoles({
        actor: userActor(),
        projectId,
        resourceType: ResourceType.CertificateAuthority
      }),
      callerCapabilities(service, {
        actor: userActor(),
        projectId,
        resourceType: ResourceType.CertificateAuthority,
        resourceId
      })
    ]);

    expect(myRoles.isProjectAdmin).toBe(true);
    expect(caps.isProjectAdmin).toBe(true);
  });
});
