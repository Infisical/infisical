import { randomUUID } from "node:crypto";

import type { Knex } from "knex";

import {
  AccessScope,
  OrgMembershipRole,
  ProjectMembershipRole,
  ProjectType,
  RESOURCE_SCOPE,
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

    const refusal = accessService.grantAccess({
      actor: actorForUser(memberUserId),
      projectId,
      resourceType: ResourceType.CertificateProfile,
      resourceId: profileId,
      actorType: PkiResourceMemberKind.User,
      actorId: secondMemberUserId,
      role: ResourceMembershipRole.Operator
    });
    await expect(refusal).rejects.toBeInstanceOf(PermissionDeniedError);
    await expect(refusal).rejects.toThrow(
      "You need Admin access on certificate profile 'web-tls' to manage who has access to it. An Admin of this certificate profile can grant it under Manage Access, and a Product Admin can use Get admin access to become one."
    );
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
    ).rejects.toThrow(
      "This group has no active Certificate Manager role (it isn't in Certificate Manager, its temporary role expired, or its only role is No Access), so access was not granted. Give it an active Certificate Manager role under Access Control, then assign it to this certificate authority."
    );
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
    ).rejects.toThrow(/^This user has no active Certificate Manager role/);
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

type TArranged = ReturnType<typeof arrange>;
type TSeedTarget = { userId: string } | { identityId: string } | { groupId: string };

const seedOrgRow = (ctx: TArranged, actor: TSeedTarget, isActive = true) =>
  ctx.projects.seed.membership({
    scope: AccessScope.Organization,
    orgId: ctx.orgId,
    actor,
    isActive,
    roles: [{ role: OrgMembershipRole.Member }]
  });

const seedProductRow = (ctx: TArranged, actor: TSeedTarget, role: string, temporaryAccessEndTime?: Date) =>
  ctx.projects.seed.membership({
    scope: AccessScope.Project,
    orgId: ctx.orgId,
    projectId: ctx.projectId,
    actor,
    roles: [{ role, temporaryAccessEndTime }]
  });

const seedResourceRow = (ctx: TArranged, actor: TSeedTarget, role: string, resourceType: string, resourceId: string) =>
  ctx.projects.seed.membership({
    scope: RESOURCE_SCOPE,
    orgId: ctx.orgId,
    projectId: ctx.projectId,
    resourceType,
    resourceId,
    actor,
    roles: [{ role }]
  });

const HOUR_MS = 60 * 60 * 1000;

const NO_LIVE_PRODUCT_ROLE = /has no active Certificate Manager role .*expired.*No Access/;
const NOT_IN_ORG = /not an active member of this organization|does not belong to this organization/;

type TTargetState = {
  state: string;
  mayBeGranted: boolean;
  refusal?: RegExp;
  countsAsAdmin: boolean;
  seed: (ctx: TArranged) => Promise<{ kind: PkiResourceMemberKind; id: string; seedActor: TSeedTarget }>;
};

const user = (id: string) => ({ kind: PkiResourceMemberKind.User, id, seedActor: { userId: id } });

const TARGET_STATES: TTargetState[] = [
  {
    state: "user with a permanent Product role",
    mayBeGranted: true,
    countsAsAdmin: true,
    seed: async (ctx) => {
      const id = randomUUID();
      await seedOrgRow(ctx, { userId: id });
      await seedProductRow(ctx, { userId: id }, ProjectMembershipRole.Member);
      return user(id);
    }
  },
  {
    state: "user with a temporary Product role that has not expired",
    mayBeGranted: true,
    countsAsAdmin: true,
    seed: async (ctx) => {
      const id = randomUUID();
      await seedOrgRow(ctx, { userId: id });
      await seedProductRow(ctx, { userId: id }, ProjectMembershipRole.Member, new Date(Date.now() + HOUR_MS));
      return user(id);
    }
  },
  {
    state: "user whose temporary Product role has expired",
    mayBeGranted: false,
    refusal: NO_LIVE_PRODUCT_ROLE,
    countsAsAdmin: false,
    seed: async (ctx) => {
      const id = randomUUID();
      await seedOrgRow(ctx, { userId: id });
      await seedProductRow(ctx, { userId: id }, ProjectMembershipRole.Member, new Date(Date.now() - HOUR_MS));
      return user(id);
    }
  },
  {
    state: "user whose only Product role is No Access",
    mayBeGranted: false,
    refusal: NO_LIVE_PRODUCT_ROLE,
    countsAsAdmin: false,
    seed: async (ctx) => {
      const id = randomUUID();
      await seedOrgRow(ctx, { userId: id });
      await seedProductRow(ctx, { userId: id }, ProjectMembershipRole.NoAccess);
      return user(id);
    }
  },
  {
    state: "user in the Product only through a group",
    mayBeGranted: true,
    countsAsAdmin: true,
    seed: async (ctx) => {
      const id = randomUUID();
      const group = await ctx.projects.seed.group({ orgId: ctx.orgId });
      await seedOrgRow(ctx, { userId: id });
      await seedOrgRow(ctx, { groupId: group.id });
      await seedProductRow(ctx, { groupId: group.id }, ProjectMembershipRole.Member);
      await ctx.projects.seed.groupMember({ groupId: group.id, userId: id });
      return user(id);
    }
  },
  {
    state: "user whose org membership is deactivated",
    mayBeGranted: false,
    refusal: NOT_IN_ORG,
    countsAsAdmin: false,
    seed: async (ctx) => {
      const id = randomUUID();
      await seedOrgRow(ctx, { userId: id }, false);
      await seedProductRow(ctx, { userId: id }, ProjectMembershipRole.Member);
      return user(id);
    }
  },
  {
    state: "user removed from the org",
    mayBeGranted: false,
    refusal: NOT_IN_ORG,
    countsAsAdmin: false,
    seed: async (ctx) => {
      const id = randomUUID();
      await seedProductRow(ctx, { userId: id }, ProjectMembershipRole.Member);
      return user(id);
    }
  },
  {
    state: "machine identity with a permanent Product role",
    mayBeGranted: true,
    countsAsAdmin: true,
    seed: async (ctx) => {
      const id = randomUUID();
      await seedOrgRow(ctx, { identityId: id });
      await seedProductRow(ctx, { identityId: id }, ProjectMembershipRole.Member);
      return { kind: PkiResourceMemberKind.Identity, id, seedActor: { identityId: id } };
    }
  },
  {
    state: "machine identity whose temporary Product role has expired",
    mayBeGranted: false,
    refusal: NO_LIVE_PRODUCT_ROLE,
    countsAsAdmin: false,
    seed: async (ctx) => {
      const id = randomUUID();
      await seedOrgRow(ctx, { identityId: id });
      await seedProductRow(ctx, { identityId: id }, ProjectMembershipRole.Member, new Date(Date.now() - HOUR_MS));
      return { kind: PkiResourceMemberKind.Identity, id, seedActor: { identityId: id } };
    }
  },
  {
    state: "group with a permanent Product role",
    mayBeGranted: true,
    countsAsAdmin: true,
    seed: async (ctx) => {
      const group = await ctx.projects.seed.group({ orgId: ctx.orgId });
      await seedOrgRow(ctx, { groupId: group.id });
      await seedProductRow(ctx, { groupId: group.id }, ProjectMembershipRole.Member);
      return { kind: PkiResourceMemberKind.Group, id: group.id, seedActor: { groupId: group.id } };
    }
  },
  {
    state: "group whose only Product role is No Access",
    mayBeGranted: false,
    refusal: NO_LIVE_PRODUCT_ROLE,
    countsAsAdmin: false,
    seed: async (ctx) => {
      const group = await ctx.projects.seed.group({ orgId: ctx.orgId });
      await seedOrgRow(ctx, { groupId: group.id });
      await seedProductRow(ctx, { groupId: group.id }, ProjectMembershipRole.NoAccess);
      return { kind: PkiResourceMemberKind.Group, id: group.id, seedActor: { groupId: group.id } };
    }
  }
];

describe("pkiResourceAccessService target member states", () => {
  test.each(TARGET_STATES)(
    "a $state may be granted a resource role: $mayBeGranted",
    async ({ seed, mayBeGranted, refusal }) => {
      const ctx = arrange();
      await ctx.seedOrgAndProject();
      const target = await seed(ctx);

      const grant = ctx.accessService.grantAccess({
        actor: ctx.actorForUser(ctx.adminUserId),
        projectId: ctx.projectId,
        resourceType: ResourceType.CertificateAuthority,
        resourceId: ctx.caId,
        actorType: target.kind,
        actorId: target.id,
        role: ResourceMembershipRole.Admin
      });

      if (mayBeGranted) {
        await expect(grant).resolves.toMatchObject({ grant: { actorId: target.id } });
      } else {
        await expect(grant).rejects.toBeInstanceOf(BadRequestError);
        await expect(grant).rejects.toThrow(refusal);
      }
    }
  );

  test.each(TARGET_STATES)(
    "a $state counts as an Admin for the last-Admin check: $countsAsAdmin",
    async ({ seed, countsAsAdmin }) => {
      const ctx = arrange();
      await ctx.seedOrgAndProject();
      const target = await seed(ctx);
      const ownAdminRow = await seedResourceRow(
        ctx,
        { userId: ctx.adminUserId },
        ResourceMembershipRole.Admin,
        ResourceType.CertificatePolicy,
        ctx.policyId
      );
      const targetAdminRow = await seedResourceRow(
        ctx,
        target.seedActor,
        ResourceMembershipRole.Admin,
        ResourceType.CertificatePolicy,
        ctx.policyId
      );

      const { adminCount, grants } = await ctx.accessService.listAccess({
        actor: ctx.actorForUser(ctx.adminUserId),
        projectId: ctx.projectId,
        resourceType: ResourceType.CertificatePolicy,
        resourceId: ctx.policyId
      });
      expect(adminCount).toBe(countsAsAdmin ? 2 : 1);
      expect(Object.fromEntries(grants.map((g) => [g.id, g.countsAsAdmin]))).toEqual({
        [ownAdminRow.id]: true,
        [targetAdminRow.id]: countsAsAdmin
      });

      const demoteSelf = ctx.accessService.updateAccess({
        actor: ctx.actorForUser(ctx.adminUserId),
        projectId: ctx.projectId,
        resourceType: ResourceType.CertificatePolicy,
        resourceId: ctx.policyId,
        membershipId: ownAdminRow.id,
        role: ResourceMembershipRole.Operator
      });
      const revokeSelf = () =>
        ctx.accessService.revokeAccess({
          actor: ctx.actorForUser(ctx.adminUserId),
          projectId: ctx.projectId,
          resourceType: ResourceType.CertificatePolicy,
          resourceId: ctx.policyId,
          membershipId: ownAdminRow.id
        });

      if (countsAsAdmin) {
        await expect(demoteSelf).resolves.toMatchObject({ grant: { role: ResourceMembershipRole.Operator } });
        await expect(revokeSelf()).resolves.toMatchObject({ membershipId: ownAdminRow.id });
      } else {
        await expect(demoteSelf).rejects.toThrow(/At least one Admin must remain/);
        await expect(revokeSelf()).rejects.toThrow(/At least one Admin must remain/);
      }
    }
  );
});

const runInTransaction = async (ctx: TArranged, work: (tx: Knex) => Promise<void>) =>
  ctx.projects.transactionRunner.run(async ({ tx }) => {
    const joined = ctx.projects.membershipService.within(tx);
    const within = vi.spyOn(ctx.projects.membershipService, "within").mockReturnValue(joined);
    try {
      await work({ executionPromise: Promise.resolve() } as unknown as Knex);
    } finally {
      within.mockRestore();
    }
  });

const rosterOf = async (ctx: TArranged, resourceId: string = ctx.caId) => {
  const labels = new Map<string, string>([
    [ctx.adminUserId, "admin"],
    [ctx.memberUserId, "member"],
    [ctx.identityId, "identity"],
    [ctx.groupId, "group"]
  ]);
  const { grants } = await ctx.accessService.listAccess({
    actor: ctx.actorForUser(ctx.adminUserId),
    projectId: ctx.projectId,
    resourceType: ResourceType.CertificateAuthority,
    resourceId
  });
  return grants.map((g) => `${labels.get(g.actorId) ?? g.actorId}:${g.role}`).sort();
};

type TIdCase = (id: string) => string;

const seedCaAdmins = async (ctx: TArranged) => {
  await ctx.seedOrgAndProject();
  const admin = await seedResourceRow(
    ctx,
    { userId: ctx.adminUserId },
    ResourceMembershipRole.Admin,
    ResourceType.CertificateAuthority,
    ctx.caId
  );
  const member = await seedResourceRow(
    ctx,
    { userId: ctx.memberUserId },
    ResourceMembershipRole.Admin,
    ResourceType.CertificateAuthority,
    ctx.caId
  );
  return { admin, member };
};

const ID_CASE_METHODS: {
  method: string;
  expected: string[];
  run: (ctx: TArranged, id: TIdCase) => Promise<string[] | void>;
}[] = [
  {
    method: "listAccess",
    expected: ["admin:admin", "member:admin"],
    run: async (ctx, id) => {
      await seedCaAdmins(ctx);
      return rosterOf(ctx, id(ctx.caId));
    }
  },
  {
    method: "grantAccess",
    expected: ["group:operator", "identity:operator", "member:operator"],
    run: async (ctx, id) => {
      await ctx.seedOrgAndProject();
      const targets: [PkiResourceMemberKind, string][] = [
        [PkiResourceMemberKind.User, ctx.memberUserId],
        [PkiResourceMemberKind.Identity, ctx.identityId],
        [PkiResourceMemberKind.Group, ctx.groupId]
      ];
      for (const [actorType, actorId] of targets) {
        // eslint-disable-next-line no-await-in-loop
        await ctx.accessService.grantAccess({
          actor: ctx.actorForUser(ctx.adminUserId),
          projectId: ctx.projectId,
          resourceType: ResourceType.CertificateAuthority,
          resourceId: id(ctx.caId),
          actorType,
          actorId: id(actorId),
          role: ResourceMembershipRole.Operator
        });
      }
    }
  },
  {
    method: "updateAccess",
    expected: ["admin:admin", "member:operator"],
    run: async (ctx, id) => {
      const { member } = await seedCaAdmins(ctx);
      await ctx.accessService.updateAccess({
        actor: ctx.actorForUser(ctx.adminUserId),
        projectId: ctx.projectId,
        resourceType: ResourceType.CertificateAuthority,
        resourceId: id(ctx.caId),
        membershipId: member.id,
        role: ResourceMembershipRole.Operator
      });
    }
  },
  {
    method: "revokeAccess",
    expected: ["admin:admin"],
    run: async (ctx, id) => {
      const { member } = await seedCaAdmins(ctx);
      await ctx.accessService.revokeAccess({
        actor: ctx.actorForUser(ctx.adminUserId),
        projectId: ctx.projectId,
        resourceType: ResourceType.CertificateAuthority,
        resourceId: id(ctx.caId),
        membershipId: member.id
      });
    }
  },
  {
    method: "grantActorsFullAccess",
    expected: ["group:admin", "identity:admin", "member:admin"],
    run: async (ctx, id) => {
      await ctx.seedOrgAndProject();
      await runInTransaction(ctx, (tx) =>
        ctx.accessService.grantActorsFullAccess(
          {
            orgId: ctx.orgId,
            projectId: ctx.projectId,
            resourceType: ResourceType.CertificateAuthority,
            resourceId: id(ctx.caId),
            userIds: [id(ctx.memberUserId)],
            identityIds: [id(ctx.identityId)],
            groupIds: [id(ctx.groupId)]
          },
          tx
        )
      );
    }
  },
  {
    method: "grantCreatorFullAccess",
    expected: ["admin:admin"],
    run: async (ctx, id) => {
      await ctx.seedOrgAndProject();
      await runInTransaction(ctx, (tx) =>
        ctx.accessService.grantCreatorFullAccess(
          {
            orgId: ctx.orgId,
            projectId: ctx.projectId,
            resourceType: ResourceType.CertificateAuthority,
            resourceId: id(ctx.caId),
            actor: ctx.actorForUser(id(ctx.adminUserId))
          },
          tx
        )
      );
    }
  },
  {
    method: "deleteAllResourceGrants",
    expected: [],
    run: async (ctx, id) => {
      await seedCaAdmins(ctx);
      await runInTransaction(ctx, (tx) =>
        ctx.accessService.deleteAllResourceGrants(
          {
            orgId: ctx.orgId,
            projectId: ctx.projectId,
            resourceType: ResourceType.CertificateAuthority,
            resourceId: id(ctx.caId)
          },
          tx
        )
      );
    }
  }
];

describe("pkiResourceAccessService id casing", () => {
  test.each(ID_CASE_METHODS)(
    "$method gives the same result for upper-case resource and actor ids as for lower case",
    async ({ run, expected }) => {
      const results: { returned: string[] | void; roster: string[] }[] = [];
      for (const toCase of [(v: string) => v.toLowerCase(), (v: string) => v.toUpperCase()]) {
        const ctx = arrange();
        // eslint-disable-next-line no-await-in-loop
        const returned = await run(ctx, toCase);
        // eslint-disable-next-line no-await-in-loop
        results.push({ returned, roster: await rosterOf(ctx) });
      }
      expect(results[0].roster).toEqual(expected);
      expect(results[1]).toEqual(results[0]);
    }
  );
});

describe("pkiResourceAccessService last-Admin rule during a concurrent handoff", () => {
  const arrangeHandoff = async () => {
    const ctx = arrange();
    await ctx.seedOrgAndProject();
    const adminA = await seedResourceRow(
      ctx,
      { userId: ctx.adminUserId },
      ResourceMembershipRole.Admin,
      ResourceType.CertificateAuthority,
      ctx.caId
    );
    const operatorB = await seedResourceRow(
      ctx,
      { userId: ctx.memberUserId },
      ResourceMembershipRole.Operator,
      ResourceType.CertificateAuthority,
      ctx.caId
    );
    const { membershipService } = ctx.projects;
    const promoteBThenRemoveA = async () => {
      await membershipService.changeMembership({
        membershipId: operatorB.id,
        roles: [{ role: ResourceMembershipRole.Admin, isTemporary: false }],
        builtInRoles: [ResourceMembershipRole.Operator, ResourceMembershipRole.Admin],
        plan: { customRoles: false, temporaryAccess: false }
      });
      await membershipService.removeMembers({
        scope: {
          scope: RESOURCE_SCOPE,
          orgId: ctx.orgId,
          projectId: ctx.projectId,
          resourceType: ResourceType.CertificateAuthority,
          resourceId: ctx.caId
        },
        membershipIds: [adminA.id]
      });
    };
    const rolesOfB = async () =>
      (await membershipService.getMemberById(operatorB.id))?.roles.map((assignment) => assignment.role);
    return { ctx, operatorB, membershipService, promoteBThenRemoveA, rolesOfB };
  };

  test("refuses removing an Admin promoted after the Admins were read when they are now the only one", async () => {
    const { ctx, operatorB, membershipService, promoteBThenRemoveA, rolesOfB } = await arrangeHandoff();
    const removeMembers = membershipService.removeMembers.bind(membershipService);
    vi.spyOn(membershipService, "removeMembers").mockImplementationOnce(async (input) => {
      await promoteBThenRemoveA();
      return removeMembers(input);
    });

    const revoke = ctx.accessService.revokeAccess({
      actor: ctx.actorForUser(ctx.adminUserId),
      projectId: ctx.projectId,
      resourceType: ResourceType.CertificateAuthority,
      resourceId: ctx.caId,
      membershipId: operatorB.id
    });

    await expect(revoke).rejects.toThrow(/At least one Admin must remain/);
    expect(await rolesOfB()).toEqual([ResourceMembershipRole.Admin]);
  });

  test("refuses demoting an Admin promoted after the Admins were read when they are now the only one", async () => {
    const { ctx, operatorB, membershipService, promoteBThenRemoveA, rolesOfB } = await arrangeHandoff();
    const changeMembership = membershipService.changeMembership.bind(membershipService);
    vi.spyOn(membershipService, "changeMembership").mockImplementationOnce(async (input) => {
      await promoteBThenRemoveA();
      return changeMembership(input);
    });

    const demote = ctx.accessService.updateAccess({
      actor: ctx.actorForUser(ctx.adminUserId),
      projectId: ctx.projectId,
      resourceType: ResourceType.CertificateAuthority,
      resourceId: ctx.caId,
      membershipId: operatorB.id,
      role: ResourceMembershipRole.Operator
    });

    await expect(demote).rejects.toThrow(/At least one Admin must remain/);
    expect(await rolesOfB()).toEqual([ResourceMembershipRole.Admin]);
  });
});

describe("pkiResourceAccessService last-Admin rule on an item with no Admin who can act", () => {
  const arrangeOnlyAdminWhoCannotAct = async () => {
    const ctx = arrange();
    await ctx.seedOrgAndProject();
    const noAccessUserId = randomUUID();
    await seedOrgRow(ctx, { userId: noAccessUserId });
    await seedProductRow(ctx, { userId: noAccessUserId }, ProjectMembershipRole.NoAccess);
    const adminWhoCannotAct = await seedResourceRow(
      ctx,
      { userId: noAccessUserId },
      ResourceMembershipRole.Admin,
      ResourceType.CertificateAuthority,
      ctx.caId
    );
    return { ctx, adminWhoCannotAct };
  };

  test("allows a Product Admin to remove an Admin with no live Certificate Manager role", async () => {
    const { ctx, adminWhoCannotAct } = await arrangeOnlyAdminWhoCannotAct();

    const revoke = ctx.accessService.revokeAccess({
      actor: ctx.actorForUser(ctx.adminUserId),
      projectId: ctx.projectId,
      resourceType: ResourceType.CertificateAuthority,
      resourceId: ctx.caId,
      membershipId: adminWhoCannotAct.id
    });

    await expect(revoke).resolves.toMatchObject({ membershipId: adminWhoCannotAct.id });
    expect(await ctx.projects.membershipService.getMemberById(adminWhoCannotAct.id)).toBeNull();
  });

  test("allows a Product Admin to demote an Admin with no live Certificate Manager role to Operator", async () => {
    const { ctx, adminWhoCannotAct } = await arrangeOnlyAdminWhoCannotAct();

    const demote = ctx.accessService.updateAccess({
      actor: ctx.actorForUser(ctx.adminUserId),
      projectId: ctx.projectId,
      resourceType: ResourceType.CertificateAuthority,
      resourceId: ctx.caId,
      membershipId: adminWhoCannotAct.id,
      role: ResourceMembershipRole.Operator
    });

    await expect(demote).resolves.toMatchObject({ grant: { role: ResourceMembershipRole.Operator } });
  });
});
