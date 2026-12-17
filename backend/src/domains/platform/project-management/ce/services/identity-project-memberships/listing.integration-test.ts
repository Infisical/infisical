import { AccessScope, IdentityAuthMethod, OrgMembershipRole, ProjectMembershipRole, TableName } from "@app/db/schemas";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { accessControlServices } from "@app/domains/platform/access-control/ce/testing/access-control-services";
import { buildIdentityReads } from "@app/domains/platform/machine-identities/ce/testing/identity-reads-integration";
import { buildProjectsModule } from "@app/domains/platform/projects/ce/testing/projects-module";
import { OrderByDirection } from "@app/lib/types";

import { ProjectIdentityListing } from "./listing";

describe("ProjectIdentityListing", () => {
  const h = setupIntegration();
  const listing = () =>
    new ProjectIdentityListing({
      identityService: buildIdentityReads(h.db).identityService,
      membershipService: accessControlServices(h.db).membershipService,
      projectsService: buildProjectsModule(h.db).projectsService
    });

  const identity = async ({
    orgId,
    name,
    projectId = null
  }: {
    orgId: string;
    name: string;
    projectId?: string | null;
  }): Promise<string> => {
    const [row] = await h.db(TableName.Identity).insert({ name, orgId, projectId }).returning("id");
    return (row as { id: string }).id;
  };

  const membership = async ({
    orgId,
    projectId,
    identityId,
    groupId,
    roles,
    isActive = true
  }: {
    orgId: string;
    projectId?: string;
    identityId?: string;
    groupId?: string;
    roles: string[];
    isActive?: boolean;
  }): Promise<string> => {
    const [row] = await h
      .db(TableName.Membership)
      .insert({
        scope: projectId ? AccessScope.Project : AccessScope.Organization,
        scopeOrgId: orgId,
        scopeProjectId: projectId ?? null,
        actorIdentityId: identityId ?? null,
        actorGroupId: groupId ?? null,
        isActive
      })
      .returning("id");
    const { id } = row as { id: string };
    for (const role of roles) {
      // eslint-disable-next-line no-await-in-loop
      await h.db(TableName.MembershipRole).insert({ membershipId: id, role });
    }
    return id;
  };

  // A root org with a sub-org and a project in the sub-org. "deployer" (Token Auth, metadata) and "auditor" are the
  // sub-org's own; "project-bot" belongs to the project; "inherited" is the root org's, invited into the sub-org;
  // "spare" is the root org's and not invited.
  const seed = async () => {
    const root = await h.factories.organization();
    const org = await h.factories.organization({ parentOrgId: root.id, rootOrgId: root.id });
    const { project } = await h.factories.project({ orgId: org.id, name: "payments" });

    const deployer = await identity({ orgId: org.id, name: "deployer" });
    await membership({ identityId: deployer, orgId: org.id, roles: [OrgMembershipRole.Admin] });
    await membership({
      identityId: deployer,
      orgId: org.id,
      projectId: project.id,
      roles: [ProjectMembershipRole.Viewer, ProjectMembershipRole.Admin]
    });
    await h.db(TableName.IdentityTokenAuth).insert({ identityId: deployer, accessTokenTrustedIps: JSON.stringify([]) });
    await h.db(TableName.IdentityMetadata).insert({ identityId: deployer, orgId: org.id, key: "team", value: "infra" });

    const auditor = await identity({ orgId: org.id, name: "auditor" });
    await membership({ identityId: auditor, orgId: org.id, roles: [OrgMembershipRole.NoAccess] });

    const projectBot = await identity({ orgId: org.id, name: "project-bot", projectId: project.id });
    await membership({ identityId: projectBot, orgId: org.id, roles: [OrgMembershipRole.NoAccess] });
    await membership({
      identityId: projectBot,
      orgId: org.id,
      projectId: project.id,
      roles: [ProjectMembershipRole.Member]
    });

    const inherited = await identity({ orgId: root.id, name: "inherited" });
    await membership({ identityId: inherited, orgId: root.id, roles: [OrgMembershipRole.Admin] });
    await membership({ identityId: inherited, orgId: org.id, roles: [OrgMembershipRole.Member] });

    const spare = await identity({ orgId: root.id, name: "spare" });
    await membership({ identityId: spare, orgId: root.id, roles: [OrgMembershipRole.Member] });

    return { root, org, project, deployer, auditor, projectBot, inherited, spare };
  };

  test("pages a project's identity memberships only", async () => {
    const { org, project, deployer, projectBot } = await seed();

    const result = await listing().pageMemberships({ orgId: org.id, projectId: project.id });

    expect(result.docs.map((doc) => doc.identityId).sort()).toEqual([deployer, projectBot].sort());
    expect(result.docs.every((doc) => doc.scopeProjectId === project.id)).toBe(true);
  });

  test("lists a project's identity members by name with the project, roles sorted by name", async () => {
    const { org, project, deployer, projectBot } = await seed();

    const members = await listing().listMembers({
      orgId: org.id,
      projectId: project.id,
      orderBy: "name"
    });

    expect(members.map((member) => member.identityId)).toEqual([deployer, projectBot]);
    expect(members[0]).toMatchObject({
      identity: { id: deployer, name: "deployer", projectId: null, authMethods: [IdentityAuthMethod.TOKEN_AUTH] },
      project: { id: project.id, name: "payments" }
    });
    expect(members[0].roles.map((role) => role.role)).toEqual([
      ProjectMembershipRole.Admin,
      ProjectMembershipRole.Viewer
    ]);
  });

  test("narrows the project's identity members to one identity, a name search or a page", async () => {
    const { org, project, deployer, projectBot } = await seed();

    const one = await listing().listMembers({
      orgId: org.id,
      projectId: project.id,
      identityId: projectBot
    });
    const searched = await listing().listMembers({
      orgId: org.id,
      projectId: project.id,
      search: "DEPLOY"
    });
    const paged = await listing().listMembers({
      orgId: org.id,
      projectId: project.id,
      orderBy: "name",
      orderDirection: OrderByDirection.DESC,
      limit: 1,
      offset: 0
    });

    expect(one.map((member) => member.identityId)).toEqual([projectBot]);
    expect(searched.map((member) => member.identityId)).toEqual([deployer]);
    expect(paged.map((member) => member.identityId)).toEqual([projectBot]);
  });

  test("counts a project's identity members, narrowed by a name search", async () => {
    const { org, project } = await seed();

    expect(await listing().countMembers({ orgId: org.id, projectId: project.id })).toBe(2);
    expect(await listing().countMembers({ orgId: org.id, projectId: project.id, search: "bot" })).toBe(1);
  });
});
