import { randomUUID } from "node:crypto";

import { AccessScope, OrgMembershipRole, ProjectMembershipRole } from "@app/db/schemas";
import { Actor } from "@app/domains/lib/actor-context";
import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { Meter } from "@app/domains/platform/license/ce/module";
import { FakeUsageMeteringService } from "@app/domains/platform/license/ce/testing/fake-usage-metering-service";
import { Identity } from "@app/domains/platform/machine-identities/ce/module";
import { InMemoryIdentityStore } from "@app/domains/platform/machine-identities/ce/testing/in-memory-identity-store";
import {
  actorContext,
  actorOrg,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";

import { buildProjectManagement } from "../../testing/build-project-management";
import { TFolderAccessRosterCache } from "../dependencies";
import { ProjectIdentityListing } from "./listing";
import { IdentityProjectMembershipService, ProjectIdentityOrderBy } from "./service";

const member = [{ role: ProjectMembershipRole.Member, isTemporary: false }];

class RecordingRosterCache implements TFolderAccessRosterCache {
  readonly invalidated: string[] = [];

  async invalidate(projectId: string): Promise<void> {
    this.invalidated.push(projectId);
  }
}

// One org and project the acting user administers. Identities live in memory; the listing reads are stubs.
const arrange = async ({
  projectRole = ProjectMembershipRole.Admin,
  orgRole = OrgMembershipRole.Admin
}: { projectRole?: string; orgRole?: string } = {}) => {
  const projects = buildProjectManagement();
  const org = actorOrg();
  const project = projects.projectStore.add({ orgId: org.id });
  const scope = { scope: AccessScope.Project as const, orgId: org.id, projectId: project.id };
  const actorUserId = randomUUID();
  await projects.seed.membership({
    scope: AccessScope.Organization,
    orgId: org.id,
    actor: { userId: actorUserId },
    roles: [{ role: orgRole }]
  });
  await projects.seed.membership({ ...scope, actor: { userId: actorUserId }, roles: [{ role: projectRole }] });

  const identityStore = new InMemoryIdentityStore();
  const addIdentity = async ({ inOrg = true, projectId }: { inOrg?: boolean; projectId?: string } = {}) => {
    const identity = Identity.create({ name: `bot-${randomUUID()}`, orgId: org.id, projectId });
    await identityStore.insert(identity);
    if (inOrg) {
      await projects.seed.membership({
        scope: AccessScope.Organization,
        orgId: org.id,
        actor: { identityId: identity.id },
        roles: [{ role: OrgMembershipRole.NoAccess }]
      });
    }
    return identity;
  };
  const identityService = {
    findById: (identityId: string) => identityStore.findById(identityId),
    findIdentityMembership: vi.fn(),
    listAvailableIdentities: vi.fn(),
    listLockedAuthMethods: vi.fn<(identityId: string) => Promise<string[]>>(async () => []),
    withLockedAuthMethods: async <T extends { identity: { id: string } }>(rows: T[]) =>
      Promise.all(
        rows.map(async (row) => ({
          ...row,
          identity: {
            ...row.identity,
            activeLockoutAuthMethods: await identityService.listLockedAuthMethods(row.identity.id)
          }
        }))
      )
  };
  const usageMeteringService = new FakeUsageMeteringService();
  const rosterCache = new RecordingRosterCache();
  const listing = {
    pageMemberships: vi.fn<ProjectIdentityListing["pageMemberships"]>(),
    listMembers: vi.fn<ProjectIdentityListing["listMembers"]>(),
    countMembers: vi.fn<ProjectIdentityListing["countMembers"]>()
  };
  const service = new IdentityProjectMembershipService(
    projects.projectMembershipService,
    projects.membershipService,
    identityService,
    projects.projectsService,
    projects.orgPermissionService,
    projects.secretsPermissionService,
    projects.projectPermissionService,
    usageMeteringService,
    rosterCache,
    projects.projectManagementTransactionRunner,
    listing
  );
  const rolesOf = async (identityId: string) => {
    const membership = await projects.membershipService.getMember(scope, Actor.identity(identityId));
    return membership ? membership.roles.map((role) => role.role) : null;
  };
  return {
    ...projects,
    service,
    identityService,
    listing,
    usageMeteringService,
    rosterCache,
    org,
    project,
    scope,
    addIdentity,
    rolesOf,
    actor: () => actorContext({ principal: userPrincipal({ id: actorUserId }), org })
  };
};

describe("IdentityProjectMembershipService.createMembership", () => {
  test("should add an org identity to the project, count it on both meters and bump the folder access roster", async () => {
    // Setup
    const t = await arrange();
    const identity = await t.addIdentity();

    // Action
    const membership = await t.service.createMembership({
      actor: t.actor(),
      projectId: t.project.id,
      identityId: identity.id,
      roles: member
    });

    // Assert
    expect(membership).toMatchObject({ scopeProjectId: t.project.id, actorIdentityId: identity.id });
    expect(membership).not.toHaveProperty("roles");
    expect(await t.rolesOf(identity.id)).toEqual([ProjectMembershipRole.Member]);
    expect(t.usageMeteringService.emitted).toEqual([
      [t.org.id, Meter.SecretIdentities],
      [t.org.id, Meter.PamIdentities]
    ]);
    expect(t.rosterCache.invalidated).toEqual([t.project.id]);
  });

  test("should refuse an identity without active access to the org before looking it up", async () => {
    // Setup
    const t = await arrange();
    const identityId = randomUUID();

    // Action
    const result = t.service.createMembership({ actor: t.actor(), projectId: t.project.id, identityId, roles: member });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({
        message: `Machine identity '${identityId}' is not an active member of this organization`
      })
    );
  });

  test("should refuse an identity a project owns", async () => {
    // Setup
    const t = await arrange();
    const identity = await t.addIdentity({ projectId: randomUUID() });

    // Action
    const result = t.service.createMembership({
      actor: t.actor(),
      projectId: t.project.id,
      identityId: identity.id,
      roles: member
    });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({ message: "Failed to create project membership for a project scoped identity" })
    );
  });

  test("should refuse an identity already in the project and count nothing", async () => {
    // Setup
    const t = await arrange();
    const identity = await t.addIdentity();
    await t.service.createMembership({
      actor: t.actor(),
      projectId: t.project.id,
      identityId: identity.id,
      roles: member
    });
    t.usageMeteringService.emitted.length = 0;

    // Action
    const result = t.service.createMembership({
      actor: t.actor(),
      projectId: t.project.id,
      identityId: identity.id,
      roles: member
    });

    // Assert
    await expect(result).rejects.toThrow("Identity is already a member");
    expect(t.usageMeteringService.emitted).toEqual([]);
  });

  test("should check the caller's permission before the identity", async () => {
    // Setup
    const t = await arrange({ projectRole: ProjectMembershipRole.NoAccess });

    // Action
    const result = t.service.createMembership({
      actor: t.actor(),
      projectId: t.project.id,
      identityId: randomUUID(),
      roles: member
    });

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
  });
});

describe("IdentityProjectMembershipService.updateMembership", () => {
  test("should replace the identity's roles and tag each with the membership id", async () => {
    // Setup
    const t = await arrange();
    const identity = await t.addIdentity();
    await t.service.createMembership({
      actor: t.actor(),
      projectId: t.project.id,
      identityId: identity.id,
      roles: member
    });

    // Action
    const membership = await t.service.updateMembership({
      actor: t.actor(),
      projectId: t.project.id,
      identityId: identity.id,
      roles: [{ role: ProjectMembershipRole.Viewer, isTemporary: false }]
    });

    // Assert
    expect(membership.roles).toEqual([
      expect.objectContaining({ role: ProjectMembershipRole.Viewer, membershipId: membership.id })
    ]);
    expect(await t.rolesOf(identity.id)).toEqual([ProjectMembershipRole.Viewer]);
  });

  test("should refuse an identity another project owns", async () => {
    // Setup
    const t = await arrange();
    const identity = await t.addIdentity({ projectId: randomUUID() });
    await t.seed.membership({ ...t.scope, actor: { identityId: identity.id }, roles: [{ role: "member" }] });

    // Action
    const result = t.service.updateMembership({
      actor: t.actor(),
      projectId: t.project.id,
      identityId: identity.id,
      roles: member
    });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({ message: "Failed to update project membership for a project scoped identity" })
    );
  });

  test("should update the project's own identity without checking its org access", async () => {
    // Setup
    const t = await arrange();
    const identity = await t.addIdentity({ inOrg: false, projectId: t.project.id });
    await t.seed.membership({ ...t.scope, actor: { identityId: identity.id }, roles: [{ role: "member" }] });

    // Action
    await t.service.updateMembership({
      actor: t.actor(),
      projectId: t.project.id,
      identityId: identity.id,
      roles: [{ role: ProjectMembershipRole.Viewer, isTemporary: false }]
    });

    // Assert
    expect(await t.rolesOf(identity.id)).toEqual([ProjectMembershipRole.Viewer]);
  });
});

describe("IdentityProjectMembershipService.listMemberships", () => {
  test("should page the project's identity memberships with each identity's locked auth methods", async () => {
    // Setup
    const t = await arrange();
    const doc = { id: "m1", identity: { id: "i1", name: "bot" }, roles: [] };
    t.listing.pageMemberships.mockResolvedValue({ docs: [doc], totalCount: 3 } as never);
    t.identityService.listLockedAuthMethods.mockResolvedValue(["ldap-auth"]);

    // Action
    const result = await t.service.listMemberships({
      actor: t.actor(),
      projectId: t.project.id,
      limit: 20,
      offset: 0,
      identityName: "bot",
      roles: ["viewer"]
    });

    // Assert
    expect(t.listing.pageMemberships).toHaveBeenCalledWith({
      orgId: t.org.id,
      projectId: t.project.id,
      limit: 20,
      offset: 0,
      name: "bot",
      roles: ["viewer"]
    });
    expect(result).toEqual({
      docs: [{ ...doc, identity: { ...doc.identity, activeLockoutAuthMethods: ["ldap-auth"] } }],
      totalCount: 3
    });
  });

  test("should refuse a caller who can't read the project's identities", async () => {
    // Setup
    const t = await arrange({ projectRole: ProjectMembershipRole.NoAccess });

    // Action
    const result = t.service.listMemberships({ actor: t.actor(), projectId: t.project.id });

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
    expect(t.listing.pageMemberships).not.toHaveBeenCalled();
  });
});

describe("IdentityProjectMembershipService.getMembership", () => {
  test("should answer an identity without a membership in the project as not found", async () => {
    // Setup
    const t = await arrange();
    t.identityService.findIdentityMembership.mockResolvedValue(null);

    // Action
    const result = t.service.getMembership({ actor: t.actor(), projectId: t.project.id, identityId: randomUUID() });

    // Assert
    await expect(result).rejects.toThrow(new EntityNotFoundError({ message: "Identity membership not found" }));
  });
});

describe("IdentityProjectMembershipService.listAvailableIdentities", () => {
  test("should list the org identities available to the project", async () => {
    // Setup
    const t = await arrange();
    const available = [{ id: "i1", name: "bot", hasDeleteProtection: false }];
    t.identityService.listAvailableIdentities.mockResolvedValue(available);

    // Action
    const result = await t.service.listAvailableIdentities({ actor: t.actor(), projectId: t.project.id });

    // Assert
    expect(result).toEqual(available);
    expect(t.identityService.listAvailableIdentities).toHaveBeenCalledWith({
      scope: t.scope,
      rootOrgId: t.org.rootOrgId
    });
  });

  test("should answer another org's project as not found", async () => {
    // Setup
    const t = await arrange();
    const elsewhere = t.projectStore.add({ orgId: randomUUID() });

    // Action
    const result = t.service.listAvailableIdentities({ actor: t.actor(), projectId: elsewhere.id });

    // Assert
    await expect(result).rejects.toThrow(
      new EntityNotFoundError({ message: `Project with ID '${elsewhere.id}' not found` })
    );
  });

  test("should check org identity read before the project", async () => {
    // Setup
    const t = await arrange({ orgRole: OrgMembershipRole.NoAccess });

    // Action
    const result = t.service.listAvailableIdentities({ actor: t.actor(), projectId: randomUUID() });

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
  });
});

describe("IdentityProjectMembershipService.listProjectIdentities", () => {
  test("should list with the filters asked for and count every match", async () => {
    // Setup
    const t = await arrange();
    const members = [{ id: "m1", identity: { id: "i1" } }];
    t.listing.listMembers.mockResolvedValue(members as never);
    t.listing.countMembers.mockResolvedValue(42);

    // Action
    const result = await t.service.listProjectIdentities({
      actor: t.actor(),
      projectId: t.project.id,
      limit: 10,
      offset: 5,
      orderBy: ProjectIdentityOrderBy.Name,
      search: "bot"
    });

    // Assert
    expect(t.listing.listMembers).toHaveBeenCalledWith({
      orgId: t.org.id,
      projectId: t.project.id,
      limit: 10,
      offset: 5,
      orderBy: ProjectIdentityOrderBy.Name,
      orderDirection: undefined,
      search: "bot"
    });
    expect(t.listing.countMembers).toHaveBeenCalledWith({
      orgId: t.org.id,
      projectId: t.project.id,
      search: "bot"
    });
    expect(result).toEqual({ identityMemberships: members, totalCount: 42 });
  });
});

describe("IdentityProjectMembershipService.getProjectIdentityByIdentityId", () => {
  test("should answer an identity outside the project as not found", async () => {
    // Setup
    const t = await arrange();
    t.listing.listMembers.mockResolvedValue([]);
    const identityId = randomUUID();

    // Action
    const result = t.service.getProjectIdentityByIdentityId({ actor: t.actor(), projectId: t.project.id, identityId });

    // Assert
    await expect(result).rejects.toThrow(
      new EntityNotFoundError({
        message: `Project membership for identity with ID '${identityId} in project with ID '${t.project.id}' not found`
      })
    );
  });
});

describe("IdentityProjectMembershipService.getProjectIdentityByMembershipId", () => {
  test("should return the identity member the membership id names", async () => {
    // Setup
    const t = await arrange();
    const identity = await t.addIdentity();
    const membership = await t.seed.membership({ ...t.scope, actor: { identityId: identity.id } });
    const found = { id: membership.id, identity: { id: identity.id } };
    t.listing.listMembers.mockResolvedValue([found] as never);

    // Action
    const result = await t.service.getProjectIdentityByMembershipId({
      actor: t.actor(),
      identityMembershipId: membership.id
    });

    // Assert
    expect(result).toBe(found);
    expect(t.listing.listMembers).toHaveBeenCalledWith({
      orgId: t.org.id,
      projectId: t.project.id,
      identityId: identity.id
    });
  });

  test("should answer a user's project membership as not found", async () => {
    // Setup
    const t = await arrange();
    const membership = await t.seed.membership({ ...t.scope, actor: { userId: randomUUID() } });

    // Action
    const result = t.service.getProjectIdentityByMembershipId({
      actor: t.actor(),
      identityMembershipId: membership.id
    });

    // Assert
    await expect(result).rejects.toThrow(
      new EntityNotFoundError({ message: `Project membership with ID '${membership.id}' not found` })
    );
  });

  test("should answer another org's membership as not found", async () => {
    // Setup
    const t = await arrange();
    const membership = await t.seed.membership({
      scope: AccessScope.Project,
      orgId: randomUUID(),
      projectId: randomUUID(),
      actor: { identityId: randomUUID() }
    });

    // Action
    const result = t.service.getProjectIdentityByMembershipId({
      actor: t.actor(),
      identityMembershipId: membership.id
    });

    // Assert
    await expect(result).rejects.toBeInstanceOf(EntityNotFoundError);
  });
});
