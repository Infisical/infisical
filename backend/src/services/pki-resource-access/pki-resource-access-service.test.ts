import { randomUUID } from "node:crypto";

import {
  AccessScope,
  OrgMembershipRole,
  ProjectMembershipRole,
  ProjectType,
  ResourceMembershipRole,
  ResourceType
} from "@app/db/schemas";
import { PkiResourcePermissionService } from "@app/domains/certificates/cert-manager/ce/module";
import { PermissionDeniedError } from "@app/domains/lib/errors";
import {
  actorContext,
  actorOrg,
  identityPrincipal,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { buildProjects } from "@app/domains/platform/projects/ce/testing/build-projects";
import { BadRequestError, DatabaseError, NotFoundError } from "@app/lib/errors";

import { pkiResourceAccessServiceFactory } from "./pki-resource-access-service";
import { PkiResourceMemberKind } from "./pki-resource-access-types";

const arrange = () => {
  const projects = buildProjects();
  const org = actorOrg();
  const orgId = org.id;
  const projectId = projects.projectStore.add({ orgId, type: ProjectType.CertificateManager }).id;
  const otherProjectId = projects.projectStore.add({ orgId, type: ProjectType.CertificateManager }).id;
  const adminUserId = randomUUID();
  const memberUserId = randomUUID();
  const secondMemberUserId = randomUUID();
  const identityId = randomUUID();
  const groupId = randomUUID();
  const caId = randomUUID();
  const otherProjectCaId = randomUUID();
  const policyId = randomUUID();
  const profileId = randomUUID();

  const pkiResourcePermissionService = new PkiResourcePermissionService(
    projects.projectResourcePermissionService,
    projects.actorGrantsService
  );

  const accessService = pkiResourceAccessServiceFactory({
    membershipService: projects.membershipService,
    actorGrantsService: projects.actorGrantsService,
    pkiResourcePermissionService,
    certificateAuthorityDAL: {
      findById: vi.fn(async (id: string) => {
        if (id === caId) return { id: caId, projectId, name: "corp-root-ca" } as never;
        if (id === otherProjectCaId)
          return { id: otherProjectCaId, projectId: otherProjectId, name: "other-ca" } as never;
        return undefined as never;
      })
    },
    certificatePolicyDAL: {
      findById: vi.fn(
        async (id: string) => (id === policyId ? { id: policyId, projectId, name: "tls-server" } : null) as never
      )
    },
    certificateProfileDAL: {
      findById: vi.fn(
        async (id: string) => (id === profileId ? { id: profileId, projectId, slug: "web-tls" } : null) as never
      )
    },
    userDAL: {
      find: vi.fn(async () => [
        { id: adminUserId, firstName: "Admin", lastName: "One", email: "admin@example.com", username: "admin" },
        { id: memberUserId, firstName: "Member", lastName: "One", email: "member@example.com", username: "member" },
        {
          id: secondMemberUserId,
          firstName: "Member",
          lastName: "Two",
          email: "member2@example.com",
          username: "member2"
        }
      ]) as never
    },
    machineIdentityService: {
      findByIds: vi.fn(async () => [
        { toJSON: () => ({ id: identityId, name: "terraform-bot", authMethod: "universal-auth" }) }
      ]) as never
    },
    groupDAL: {
      find: vi.fn(async () => [{ id: groupId, name: "PKI Team", slug: "pki-team" }]) as never
    }
  });

  const actorForUser = (id: string) => actorContext({ principal: userPrincipal({ id }), org });
  const actorForIdentity = (id: string) => actorContext({ principal: identityPrincipal({ id }), org });

  const seedOrgAndProject = async () => {
    for (const userId of [adminUserId, memberUserId, secondMemberUserId]) {
      // eslint-disable-next-line no-await-in-loop
      await projects.seed.membership({
        scope: AccessScope.Organization,
        orgId,
        actor: { userId },
        roles: [{ role: OrgMembershipRole.Member }]
      });
    }
    await projects.seed.membership({
      scope: AccessScope.Organization,
      orgId,
      actor: { identityId },
      roles: [{ role: OrgMembershipRole.Member }]
    });
    await projects.seed.membership({
      scope: AccessScope.Organization,
      orgId,
      actor: { groupId },
      roles: [{ role: OrgMembershipRole.Member }]
    });

    await projects.seed.membership({
      scope: AccessScope.Project,
      orgId,
      projectId,
      actor: { userId: adminUserId },
      roles: [{ role: ProjectMembershipRole.Admin }]
    });
    for (const userId of [memberUserId, secondMemberUserId]) {
      // eslint-disable-next-line no-await-in-loop
      await projects.seed.membership({
        scope: AccessScope.Project,
        orgId,
        projectId,
        actor: { userId },
        roles: [{ role: ProjectMembershipRole.Member }]
      });
    }
    await projects.seed.membership({
      scope: AccessScope.Project,
      orgId,
      projectId,
      actor: { identityId },
      roles: [{ role: ProjectMembershipRole.Member }]
    });
    await projects.seed.membership({
      scope: AccessScope.Project,
      orgId,
      projectId,
      actor: { groupId },
      roles: [{ role: ProjectMembershipRole.Member }]
    });
  };

  return {
    projects,
    orgId,
    projectId,
    otherProjectId,
    adminUserId,
    memberUserId,
    secondMemberUserId,
    identityId,
    groupId,
    caId,
    otherProjectCaId,
    policyId,
    profileId,
    accessService,
    actorForUser,
    actorForIdentity,
    seedOrgAndProject
  };
};

describe("pkiResourceAccessService", () => {
  test("allows an unowned Product Admin to add themselves as Admin, then blocks removing the last Admin", async () => {
    const { accessService, actorForUser, adminUserId, memberUserId, projectId, caId, seedOrgAndProject } = arrange();
    await seedOrgAndProject();

    const initial = await accessService.listAccess({
      actor: actorForUser(adminUserId),
      projectId,
      resourceType: ResourceType.CertificateAuthority,
      resourceId: caId
    });
    expect(initial.callerCapabilities.canManageAccess).toBe(true);
    expect(initial.callerCapabilities.canEdit).toBe(false);
    expect(initial.grants).toHaveLength(0);

    const { grant: selfGrant } = await accessService.grantAccess({
      actor: actorForUser(adminUserId),
      projectId,
      resourceType: ResourceType.CertificateAuthority,
      resourceId: caId,
      actorType: PkiResourceMemberKind.User,
      actorId: adminUserId,
      role: ResourceMembershipRole.Admin
    });
    expect(selfGrant.role).toBe(ResourceMembershipRole.Admin);

    // Demoting the sole Admin to Operator must fail.
    await expect(
      accessService.updateAccess({
        actor: actorForUser(adminUserId),
        projectId,
        resourceType: ResourceType.CertificateAuthority,
        resourceId: caId,
        membershipId: selfGrant.id,
        role: ResourceMembershipRole.Operator
      })
    ).rejects.toThrow(/At least one Admin must remain/);

    // Removing the sole Admin must fail.
    await expect(
      accessService.revokeAccess({
        actor: actorForUser(adminUserId),
        projectId,
        resourceType: ResourceType.CertificateAuthority,
        resourceId: caId,
        membershipId: selfGrant.id
      })
    ).rejects.toThrow(/At least one Admin must remain/);

    // Granting a second Admin lets the first one be switched to Operator.
    await accessService.grantAccess({
      actor: actorForUser(adminUserId),
      projectId,
      resourceType: ResourceType.CertificateAuthority,
      resourceId: caId,
      actorType: PkiResourceMemberKind.User,
      actorId: memberUserId,
      role: ResourceMembershipRole.Admin
    });

    const { grant: demoted } = await accessService.updateAccess({
      actor: actorForUser(adminUserId),
      projectId,
      resourceType: ResourceType.CertificateAuthority,
      resourceId: caId,
      membershipId: selfGrant.id,
      role: ResourceMembershipRole.Operator
    });
    expect(demoted.role).toBe(ResourceMembershipRole.Operator);
  });

  test("grants Operator and Admin access to machine identities and groups", async () => {
    const { accessService, actorForUser, adminUserId, identityId, groupId, projectId, policyId, seedOrgAndProject } =
      arrange();
    await seedOrgAndProject();

    const { grant: identityGrant } = await accessService.grantAccess({
      actor: actorForUser(adminUserId),
      projectId,
      resourceType: ResourceType.CertificatePolicy,
      resourceId: policyId,
      actorType: PkiResourceMemberKind.Identity,
      actorId: identityId,
      role: ResourceMembershipRole.Operator
    });
    expect(identityGrant.actorType).toBe(PkiResourceMemberKind.Identity);
    expect(identityGrant.role).toBe(ResourceMembershipRole.Operator);
    expect(identityGrant.details).toEqual({ name: "terraform-bot", authMethod: "universal-auth" });

    const { grant: groupGrant } = await accessService.grantAccess({
      actor: actorForUser(adminUserId),
      projectId,
      resourceType: ResourceType.CertificatePolicy,
      resourceId: policyId,
      actorType: PkiResourceMemberKind.Group,
      actorId: groupId,
      role: ResourceMembershipRole.Admin
    });
    expect(groupGrant.actorType).toBe(PkiResourceMemberKind.Group);
    expect(groupGrant.role).toBe(ResourceMembershipRole.Admin);
    expect(groupGrant.details).toEqual({ name: "PKI Team", slug: "pki-team" });
  });

  test("refuses Manage Access mutations from a Member with Read or Operator only", async () => {
    const {
      accessService,
      actorForUser,
      adminUserId,
      memberUserId,
      secondMemberUserId,
      projectId,
      profileId,
      seedOrgAndProject
    } = arrange();
    await seedOrgAndProject();

    await accessService.grantAccess({
      actor: actorForUser(adminUserId),
      projectId,
      resourceType: ResourceType.CertificateProfile,
      resourceId: profileId,
      actorType: PkiResourceMemberKind.User,
      actorId: memberUserId,
      role: ResourceMembershipRole.Operator
    });

    await expect(
      accessService.grantAccess({
        actor: actorForUser(memberUserId),
        projectId,
        resourceType: ResourceType.CertificateProfile,
        resourceId: profileId,
        actorType: PkiResourceMemberKind.User,
        actorId: secondMemberUserId,
        role: ResourceMembershipRole.Operator
      })
    ).rejects.toBeInstanceOf(PermissionDeniedError);
  });

  test("returns NotFoundError for cross-project or unknown resource IDs", async () => {
    const { accessService, actorForUser, adminUserId, projectId, otherProjectCaId, seedOrgAndProject } = arrange();
    await seedOrgAndProject();

    await expect(
      accessService.listAccess({
        actor: actorForUser(adminUserId),
        projectId,
        resourceType: ResourceType.CertificateAuthority,
        resourceId: otherProjectCaId
      })
    ).rejects.toBeInstanceOf(NotFoundError);

    await expect(
      accessService.listAccess({
        actor: actorForUser(adminUserId),
        projectId,
        resourceType: ResourceType.CertificateAuthority,
        resourceId: randomUUID()
      })
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  test("refuses POST grantAccess when the actor already has direct access and points to PATCH", async () => {
    const { accessService, actorForUser, adminUserId, memberUserId, projectId, caId, seedOrgAndProject } = arrange();
    await seedOrgAndProject();

    await accessService.grantAccess({
      actor: actorForUser(adminUserId),
      projectId,
      resourceType: ResourceType.CertificateAuthority,
      resourceId: caId,
      actorType: PkiResourceMemberKind.User,
      actorId: memberUserId,
      role: ResourceMembershipRole.Operator
    });

    await expect(
      accessService.grantAccess({
        actor: actorForUser(adminUserId),
        projectId,
        resourceType: ResourceType.CertificateAuthority,
        resourceId: caId,
        actorType: PkiResourceMemberKind.User,
        actorId: memberUserId,
        role: ResourceMembershipRole.Admin
      })
    ).rejects.toThrow(/already has direct access.*Use PATCH/);
  });

  test("translates Postgres 23505 unique violation on concurrent grantAccess into BadRequestError", async () => {
    const { projects, accessService, actorForUser, adminUserId, memberUserId, projectId, caId, seedOrgAndProject } =
      arrange();
    await seedOrgAndProject();

    vi.spyOn(projects.membershipService, "addMembers").mockRejectedValueOnce(
      new DatabaseError({
        name: "Insert membership",
        error: Object.assign(new Error("duplicate key value violates unique constraint"), { code: "23505" })
      })
    );

    await expect(
      accessService.grantAccess({
        actor: actorForUser(adminUserId),
        projectId,
        resourceType: ResourceType.CertificateAuthority,
        resourceId: caId,
        actorType: PkiResourceMemberKind.User,
        actorId: memberUserId,
        role: ResourceMembershipRole.Operator
      })
    ).rejects.toThrow(/already has direct access.*Use PATCH/);
  });

  test("refuses granting access to a group not in Certificate Manager with Product Admin guidance", async () => {
    const { projects, accessService, actorForUser, adminUserId, groupId, orgId, projectId, caId } = arrange();
    await projects.seed.membership({
      scope: AccessScope.Organization,
      orgId,
      actor: { userId: adminUserId },
      roles: [{ role: OrgMembershipRole.Member }]
    });
    await projects.seed.membership({
      scope: AccessScope.Project,
      orgId,
      projectId,
      actor: { userId: adminUserId },
      roles: [{ role: ProjectMembershipRole.Admin }]
    });
    await projects.seed.membership({
      scope: AccessScope.Organization,
      orgId,
      actor: { groupId },
      roles: [{ role: OrgMembershipRole.Member }]
    });

    await expect(
      accessService.grantAccess({
        actor: actorForUser(adminUserId),
        projectId,
        resourceType: ResourceType.CertificateAuthority,
        resourceId: caId,
        actorType: PkiResourceMemberKind.Group,
        actorId: groupId,
        role: ResourceMembershipRole.Operator
      })
    ).rejects.toThrow(/Ask a Product Admin to add them to Certificate Manager under Access Control first/);
  });

  test("refuses re-granting access to a deactivated org member who still has a prior resource row", async () => {
    const {
      projects,
      accessService,
      actorForUser,
      adminUserId,
      memberUserId,
      orgId,
      projectId,
      caId,
      seedOrgAndProject
    } = arrange();
    await seedOrgAndProject();

    await accessService.grantAccess({
      actor: actorForUser(adminUserId),
      projectId,
      resourceType: ResourceType.CertificateAuthority,
      resourceId: caId,
      actorType: PkiResourceMemberKind.User,
      actorId: memberUserId,
      role: ResourceMembershipRole.Operator
    });

    const orgMemberships = await projects.membershipService.listMembers({
      scope: AccessScope.Organization,
      orgId
    });
    const memberOrgRow = orgMemberships.find((m) => m.actor.id === memberUserId);
    expect(memberOrgRow).toBeDefined();
    await projects.membershipService.changeMembership({
      membershipId: memberOrgRow!.id,
      isActive: false
    });

    await expect(
      accessService.grantAccess({
        actor: actorForUser(adminUserId),
        projectId,
        resourceType: ResourceType.CertificateAuthority,
        resourceId: caId,
        actorType: PkiResourceMemberKind.User,
        actorId: memberUserId,
        role: ResourceMembershipRole.Admin
      })
    ).rejects.toBeInstanceOf(BadRequestError);
  });

  test("refuses granting access to an actor not in the organization", async () => {
    const { accessService, actorForUser, adminUserId, projectId, caId, seedOrgAndProject } = arrange();
    await seedOrgAndProject();

    await expect(
      accessService.grantAccess({
        actor: actorForUser(adminUserId),
        projectId,
        resourceType: ResourceType.CertificateAuthority,
        resourceId: caId,
        actorType: PkiResourceMemberKind.User,
        actorId: randomUUID(),
        role: ResourceMembershipRole.Operator
      })
    ).rejects.toBeInstanceOf(BadRequestError);

    // Foreign group not belonging to this organization must also be refused.
    await expect(
      accessService.grantAccess({
        actor: actorForUser(adminUserId),
        projectId,
        resourceType: ResourceType.CertificateAuthority,
        resourceId: caId,
        actorType: PkiResourceMemberKind.Group,
        actorId: randomUUID(),
        role: ResourceMembershipRole.Admin
      })
    ).rejects.toBeInstanceOf(BadRequestError);
  });

  test("refuses granting access to an active org member who is not in Certificate Manager", async () => {
    const { accessService, actorForUser, adminUserId, memberUserId, projectId, caId, orgId, projects } = arrange();
    await projects.seed.membership({
      scope: AccessScope.Organization,
      orgId,
      actor: { userId: adminUserId },
      roles: [{ role: OrgMembershipRole.Member }]
    });
    await projects.seed.membership({
      scope: AccessScope.Project,
      orgId,
      projectId,
      actor: { userId: adminUserId },
      roles: [{ role: ProjectMembershipRole.Admin }]
    });
    await projects.seed.membership({
      scope: AccessScope.Organization,
      orgId,
      actor: { userId: memberUserId },
      roles: [{ role: OrgMembershipRole.Member }]
    });

    await expect(
      accessService.grantAccess({
        actor: actorForUser(adminUserId),
        projectId,
        resourceType: ResourceType.CertificateAuthority,
        resourceId: caId,
        actorType: PkiResourceMemberKind.User,
        actorId: memberUserId,
        role: ResourceMembershipRole.Operator
      })
    ).rejects.toThrow(/Grant them access under Access Control first/);
  });

  test("normalizes uppercase resourceId across grantAccess, listAccess, and updateAccess", async () => {
    const { accessService, actorForUser, adminUserId, memberUserId, projectId, caId, seedOrgAndProject } = arrange();
    await seedOrgAndProject();
    const upperCaId = caId.toUpperCase();

    const { grant: firstAdmin } = await accessService.grantAccess({
      actor: actorForUser(adminUserId),
      projectId,
      resourceType: ResourceType.CertificateAuthority,
      resourceId: upperCaId,
      actorType: PkiResourceMemberKind.User,
      actorId: adminUserId,
      role: ResourceMembershipRole.Admin
    });

    await expect(
      accessService.grantAccess({
        actor: actorForUser(adminUserId),
        projectId,
        resourceType: ResourceType.CertificateAuthority,
        resourceId: upperCaId,
        actorType: PkiResourceMemberKind.User,
        actorId: adminUserId,
        role: ResourceMembershipRole.Operator
      })
    ).rejects.toThrow(/already has direct access.*Use PATCH/);

    await expect(
      accessService.updateAccess({
        actor: actorForUser(adminUserId),
        projectId,
        resourceType: ResourceType.CertificateAuthority,
        resourceId: upperCaId,
        membershipId: firstAdmin.id,
        role: ResourceMembershipRole.Operator
      })
    ).rejects.toThrow(/At least one Admin must remain/);

    const listedUpper = await accessService.listAccess({
      actor: actorForUser(adminUserId),
      projectId,
      resourceType: ResourceType.CertificateAuthority,
      resourceId: upperCaId
    });
    const listedLower = await accessService.listAccess({
      actor: actorForUser(adminUserId),
      projectId,
      resourceType: ResourceType.CertificateAuthority,
      resourceId: caId
    });
    expect(listedUpper.grants.map((g) => g.id)).toEqual([firstAdmin.id]);
    expect(listedLower.grants.map((g) => g.id)).toEqual([firstAdmin.id]);

    await accessService.grantAccess({
      actor: actorForUser(adminUserId),
      projectId,
      resourceType: ResourceType.CertificateAuthority,
      resourceId: upperCaId,
      actorType: PkiResourceMemberKind.User,
      actorId: memberUserId,
      role: ResourceMembershipRole.Admin
    });

    const { grant: demoted } = await accessService.updateAccess({
      actor: actorForUser(adminUserId),
      projectId,
      resourceType: ResourceType.CertificateAuthority,
      resourceId: upperCaId,
      membershipId: firstAdmin.id,
      role: ResourceMembershipRole.Operator
    });
    expect(demoted.role).toBe(ResourceMembershipRole.Operator);
  });
});
