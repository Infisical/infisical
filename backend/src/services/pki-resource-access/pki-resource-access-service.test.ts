import { randomUUID } from "node:crypto";

import {
  AccessScope,
  OrgMembershipRole,
  PkiResourceRole,
  ProjectMembershipRole,
  ProjectType,
  ResourceType
} from "@app/db/schemas";
import { PkiResourcePermissionService } from "@app/domains/certificates/cert-manager/ce/services/pki-resource-permission/service";
import { PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import {
  actorContext,
  actorOrg,
  identityPrincipal,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { buildProjects } from "@app/domains/platform/projects/ce/testing/build-projects";
import { BadRequestError, NotFoundError } from "@app/lib/errors";

import { pkiResourceAccessServiceFactory } from "./pki-resource-access-service";
import { PkiResourceMemberKind } from "./pki-resource-access-types";

const arrange = () => {
  const projects = buildProjects();
  const org = actorOrg();
  const orgId = org.id;
  const projectId = projects.projectStore.add({ orgId, type: ProjectType.CertificateManager }).id;
  const adminUserId = randomUUID();
  const memberUserId = randomUUID();
  const secondMemberUserId = randomUUID();
  const identityId = randomUUID();
  const caId = randomUUID();
  const policyId = randomUUID();
  const profileId = randomUUID();

  const pkiResourcePermissionService = new PkiResourcePermissionService(
    projects.projectResourcePermissionService,
    projects.actorGrantsService
  );

  const accessService = pkiResourceAccessServiceFactory({
    membershipService: projects.membershipService,
    pkiResourcePermissionService,
    certificateAuthorityDAL: {
      findById: vi.fn(async (id: string) => (id === caId ? ({ id: caId, projectId, name: "corp-root-ca" } as never) : undefined))
    },
    certificatePolicyDAL: {
      findById: vi.fn(async (id: string) =>
        id === policyId ? ({ id: policyId, projectId, name: "tls-server" } as never) : undefined
      )
    },
    certificateProfileDAL: {
      findById: vi.fn(async (id: string) =>
        id === profileId ? ({ id: profileId, projectId, slug: "web-tls" } as never) : undefined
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
    identityDAL: {
      find: vi.fn(async () => [{ id: identityId, name: "terraform-bot", authMethod: "universal-auth" }]) as never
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
  };

  return {
    projects,
    orgId,
    projectId,
    adminUserId,
    memberUserId,
    secondMemberUserId,
    identityId,
    caId,
    policyId,
    profileId,
    accessService,
    actorForUser,
    actorForIdentity,
    seedOrgAndProject
  };
};

describe("pkiResourceAccessService", () => {
  test("allows an unowned Product Admin to grant themselves Full Access, then blocks removing the last permanent Full Access holder", async () => {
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

    const selfGrant = await accessService.grantAccess({
      actor: actorForUser(adminUserId),
      projectId,
      resourceType: ResourceType.CertificateAuthority,
      resourceId: caId,
      actorType: PkiResourceMemberKind.User,
      actorId: adminUserId,
      role: PkiResourceRole.FullAccess
    });
    expect(selfGrant.role).toBe(PkiResourceRole.FullAccess);
    expect(selfGrant.isTemporary).toBe(false);

    // Demoting the sole permanent Full Access holder to Edit must fail.
    await expect(
      accessService.updateAccess({
        actor: actorForUser(adminUserId),
        projectId,
        resourceType: ResourceType.CertificateAuthority,
        resourceId: caId,
        membershipId: selfGrant.id,
        role: PkiResourceRole.Edit
      })
    ).rejects.toThrow(/At least one permanent Full Access holder must remain/);

    // Revoking the sole permanent Full Access holder must fail.
    await expect(
      accessService.revokeAccess({
        actor: actorForUser(adminUserId),
        projectId,
        resourceType: ResourceType.CertificateAuthority,
        resourceId: caId,
        membershipId: selfGrant.id
      })
    ).rejects.toThrow(/At least one permanent Full Access holder must remain/);

    // Granting a second permanent Full Access holder lets the first one be demoted or revoked.
    await accessService.grantAccess({
      actor: actorForUser(adminUserId),
      projectId,
      resourceType: ResourceType.CertificateAuthority,
      resourceId: caId,
      actorType: PkiResourceMemberKind.User,
      actorId: memberUserId,
      role: PkiResourceRole.FullAccess
    });

    const demoted = await accessService.updateAccess({
      actor: actorForUser(adminUserId),
      projectId,
      resourceType: ResourceType.CertificateAuthority,
      resourceId: caId,
      membershipId: selfGrant.id,
      role: PkiResourceRole.Edit
    });
    expect(demoted.role).toBe(PkiResourceRole.Edit);
  });

  test("rejects temporary Full Access and allows temporary Edit for users and machine identities", async () => {
    const { accessService, actorForUser, adminUserId, identityId, projectId, policyId, seedOrgAndProject } = arrange();
    await seedOrgAndProject();

    await expect(
      accessService.grantAccess({
        actor: actorForUser(adminUserId),
        projectId,
        resourceType: ResourceType.CertificatePolicy,
        resourceId: policyId,
        actorType: PkiResourceMemberKind.Identity,
        actorId: identityId,
        role: PkiResourceRole.FullAccess,
        isTemporary: true,
        temporaryRange: "1h"
      })
    ).rejects.toBeInstanceOf(BadRequestError);

    const tempEdit = await accessService.grantAccess({
      actor: actorForUser(adminUserId),
      projectId,
      resourceType: ResourceType.CertificatePolicy,
      resourceId: policyId,
      actorType: PkiResourceMemberKind.Identity,
      actorId: identityId,
      role: PkiResourceRole.Edit,
      isTemporary: true,
      temporaryRange: "24h"
    });

    expect(tempEdit.actorType).toBe(PkiResourceMemberKind.Identity);
    expect(tempEdit.role).toBe(PkiResourceRole.Edit);
    expect(tempEdit.isTemporary).toBe(true);
    expect(tempEdit.temporaryRange).toBe("24h");
    expect(tempEdit.temporaryAccessEndTime).toBeInstanceOf(Date);
  });

  test("refuses Manage Access mutations from a Member with Read or Edit only", async () => {
    const { accessService, actorForUser, adminUserId, memberUserId, secondMemberUserId, projectId, profileId, seedOrgAndProject } =
      arrange();
    await seedOrgAndProject();

    await accessService.grantAccess({
      actor: actorForUser(adminUserId),
      projectId,
      resourceType: ResourceType.CertificateProfile,
      resourceId: profileId,
      actorType: PkiResourceMemberKind.User,
      actorId: memberUserId,
      role: PkiResourceRole.Edit
    });

    await expect(
      accessService.grantAccess({
        actor: actorForUser(memberUserId),
        projectId,
        resourceType: ResourceType.CertificateProfile,
        resourceId: profileId,
        actorType: PkiResourceMemberKind.User,
        actorId: secondMemberUserId,
        role: PkiResourceRole.Edit
      })
    ).rejects.toBeInstanceOf(PermissionDeniedError);
  });

  test("returns NotFoundError for cross-project or unknown resource IDs", async () => {
    const { accessService, actorForUser, adminUserId, projectId, seedOrgAndProject } = arrange();
    await seedOrgAndProject();

    await expect(
      accessService.listAccess({
        actor: actorForUser(adminUserId),
        projectId,
        resourceType: ResourceType.CertificateAuthority,
        resourceId: randomUUID()
      })
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  test("rejects an already-expired temporary Edit window without overwriting an existing active grant", async () => {
    const { accessService, actorForUser, adminUserId, memberUserId, projectId, caId, seedOrgAndProject } = arrange();
    await seedOrgAndProject();

    const active = await accessService.grantAccess({
      actor: actorForUser(adminUserId),
      projectId,
      resourceType: ResourceType.CertificateAuthority,
      resourceId: caId,
      actorType: PkiResourceMemberKind.User,
      actorId: memberUserId,
      role: PkiResourceRole.Edit
    });

    await expect(
      accessService.updateAccess({
        actor: actorForUser(adminUserId),
        projectId,
        resourceType: ResourceType.CertificateAuthority,
        resourceId: caId,
        membershipId: active.id,
        role: PkiResourceRole.Edit,
        isTemporary: true,
        temporaryRange: "1h",
        temporaryAccessStartTime: "2020-01-01T00:00:00.000Z"
      })
    ).rejects.toBeInstanceOf(BadRequestError);

    // Original permanent Edit grant must remain intact.
    const listed = await accessService.listAccess({
      actor: actorForUser(adminUserId),
      projectId,
      resourceType: ResourceType.CertificateAuthority,
      resourceId: caId
    });
    expect(listed.grants).toHaveLength(1);
    expect(listed.grants[0].role).toBe(PkiResourceRole.Edit);
    expect(listed.grants[0].isTemporary).toBe(false);
  });

  test("refuses re-granting access to a deactivated org member who still has a prior resource row", async () => {
    const { projects, accessService, actorForUser, adminUserId, memberUserId, orgId, projectId, caId, seedOrgAndProject } =
      arrange();
    await seedOrgAndProject();

    await accessService.grantAccess({
      actor: actorForUser(adminUserId),
      projectId,
      resourceType: ResourceType.CertificateAuthority,
      resourceId: caId,
      actorType: PkiResourceMemberKind.User,
      actorId: memberUserId,
      role: PkiResourceRole.Edit
    });

    // Deactivate member's org membership.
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
        role: PkiResourceRole.FullAccess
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
        role: PkiResourceRole.Edit
      })
    ).rejects.toBeInstanceOf(RuleViolationError);
  });
});
