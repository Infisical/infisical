import { AccessScope, IdentityAuthMethod, OrgMembershipRole, ProjectMembershipRole, TableName } from "@app/db/schemas";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { SearchResourceOperators } from "@app/lib/search-resource/search";
import { OrderByDirection } from "@app/lib/types";

import { buildIdentityReads } from "../testing/identity-reads-integration";

// The membership reads Org Management and Project Management list through.
describe("Identity membership reads", () => {
  const h = setupIntegration();
  // The reads composed with Access Control: a membership with its identity, and the identities that can be added.
  const reads = () => buildIdentityReads(h.db);
  const listing = () => reads().membershipListing;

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

  test("finds an identity's org membership with its roles, auth methods and metadata", async () => {
    const { org, deployer } = await seed();

    const found = await reads().identityDirectory.findIdentityMembership({
      scope: { scope: AccessScope.Organization, orgId: org.id },
      identityId: deployer
    });

    expect(found).toMatchObject({ scope: AccessScope.Organization, scopeOrgId: org.id, actorIdentityId: deployer });
    expect(found?.roles.map((role) => role.role)).toEqual([OrgMembershipRole.Admin]);
    expect(found?.identity).toMatchObject({ id: deployer, name: "deployer", hasDeleteProtection: false });
    expect(found?.identity.authMethods).toEqual([IdentityAuthMethod.TOKEN_AUTH]);
    expect(found?.identity.metadata).toEqual([expect.objectContaining({ key: "team", value: "infra" })]);
  });

  test("finds a project membership only in that project, and nothing for an identity outside the scope", async () => {
    const { org, project, deployer, auditor } = await seed();
    const projectScope = { scope: AccessScope.Project as const, orgId: org.id, projectId: project.id };

    const found = await reads().identityDirectory.findIdentityMembership({ scope: projectScope, identityId: deployer });
    const missing = await reads().identityDirectory.findIdentityMembership({
      scope: projectScope,
      identityId: auditor
    });

    expect(found?.scopeProjectId).toBe(project.id);
    expect(found?.roles.map((role) => role.role).sort()).toEqual(
      [ProjectMembershipRole.Admin, ProjectMembershipRole.Viewer].sort()
    );
    expect(missing).toBeNull();
  });

  test("pages the org's identity memberships, project identities included, counting every match", async () => {
    const { org, deployer, auditor, projectBot, inherited } = await seed();
    const scope = { scope: AccessScope.Organization as const, orgId: org.id };

    const all = await listing().pageIdentityMemberships({ scope });
    const page = await listing().pageIdentityMemberships({ scope, limit: 2, offset: 0 });

    expect(all.docs.map((doc) => doc.identityId).sort()).toEqual([deployer, auditor, projectBot, inherited].sort());
    expect(all.totalCount).toBe(4);
    expect(page.docs).toHaveLength(2);
    expect(page.totalCount).toBe(4);
  });

  test("filters the memberships by a name it contains and by any of the roles", async () => {
    const { org, auditor, projectBot, inherited } = await seed();
    const scope = { scope: AccessScope.Organization as const, orgId: org.id };

    const byName = await listing().pageIdentityMemberships({
      scope,
      searchFilter: { name: { [SearchResourceOperators.$contains]: "bot" } }
    });
    const byRole = await listing().pageIdentityMemberships({
      scope,
      searchFilter: {
        role: { [SearchResourceOperators.$in]: [OrgMembershipRole.NoAccess, OrgMembershipRole.Member] }
      }
    });

    expect(byName.docs.map((doc) => doc.identityId)).toEqual([projectBot]);
    expect(byName.totalCount).toBe(1);
    expect(byRole.docs.map((doc) => doc.identityId).sort()).toEqual([auditor, projectBot, inherited].sort());
    expect(byRole.totalCount).toBe(3);
  });

  test("pages a project's identity memberships only", async () => {
    const { org, project, deployer, projectBot } = await seed();

    const result = await listing().pageIdentityMemberships({
      scope: { scope: AccessScope.Project, orgId: org.id, projectId: project.id }
    });

    expect(result.docs.map((doc) => doc.identityId).sort()).toEqual([deployer, projectBot].sort());
    expect(result.docs.every((doc) => doc.scopeProjectId === project.id)).toBe(true);
  });

  test("lists the root org's identities not yet in the sub-org", async () => {
    const { root, org, spare } = await seed();
    await identity({
      orgId: root.id,
      name: "root-project-bot",
      projectId: (await h.factories.project({ orgId: root.id })).project.id
    });

    const available = await reads().identityService.listAvailableIdentities({
      scope: { scope: AccessScope.Organization, orgId: org.id },
      rootOrgId: root.id
    });

    expect(available).toEqual([{ id: spare, name: "spare", hasDeleteProtection: false }]);
  });

  test("lists the org identities with active org access not yet in the project", async () => {
    const { root, org, project, auditor, inherited } = await seed();
    const deactivated = await identity({ orgId: org.id, name: "deactivated" });
    await membership({ identityId: deactivated, orgId: org.id, roles: [OrgMembershipRole.Member], isActive: false });
    const viaGroup = await identity({ orgId: org.id, name: "via-group" });
    const [group] = await h
      .db(TableName.Groups)
      .insert({ orgId: org.id, name: "ops", slug: `ops-${org.id.slice(0, 8)}` })
      .returning("id");
    const groupId = (group as { id: string }).id;
    await h.db(TableName.IdentityGroupMembership).insert({ groupId, identityId: viaGroup });
    await membership({ groupId, orgId: org.id, roles: [OrgMembershipRole.Member] });

    const available = await reads().identityService.listAvailableIdentities({
      scope: { scope: AccessScope.Project, orgId: org.id, projectId: project.id },
      rootOrgId: root.id
    });

    expect(available.map((doc) => doc.id).sort()).toEqual([auditor, inherited, viaGroup].sort());
  });

  test("lists a project's identity members by name with the project, roles sorted by name", async () => {
    const { org, project, deployer, projectBot } = await seed();

    const members = await listing().listProjectIdentityMembers({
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

    const one = await listing().listProjectIdentityMembers({
      orgId: org.id,
      projectId: project.id,
      identityId: projectBot
    });
    const searched = await listing().listProjectIdentityMembers({
      orgId: org.id,
      projectId: project.id,
      search: "DEPLOY"
    });
    const paged = await listing().listProjectIdentityMembers({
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

    expect(await listing().countProjectIdentityMembers({ orgId: org.id, projectId: project.id })).toBe(2);
    expect(await listing().countProjectIdentityMembers({ orgId: org.id, projectId: project.id, search: "bot" })).toBe(
      1
    );
  });
});
