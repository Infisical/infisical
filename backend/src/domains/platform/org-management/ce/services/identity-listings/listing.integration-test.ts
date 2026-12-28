import {
  AccessScope,
  IdentityAuthMethod,
  OrgMembershipRole,
  ProjectMembershipRole,
  ProjectType,
  TableName
} from "@app/db/schemas";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { accessControlServices } from "@app/domains/platform/access-control/ce/testing/access-control-services";
import { buildIdentityReads } from "@app/domains/platform/machine-identities/ce/testing/identity-reads-integration";
import { buildProjectsModule } from "@app/domains/platform/projects/ce/testing/projects-module";
import { SearchResourceOperators } from "@app/lib/search-resource/search";
import { OrderByDirection } from "@app/lib/types";

import { OrgIdentityListing } from "./listing";
import { OrgIdentityOrderBy, OrgIdentitySearchOrderBy, SearchIdentitiesScope } from "./types";

const buildListing = (db: Parameters<typeof buildIdentityReads>[0]) =>
  new OrgIdentityListing({
    identityService: buildIdentityReads(db).identityService,
    membershipService: accessControlServices(db).membershipService,
    projectsService: buildProjectsModule(db).projectsService
  });

describe("OrgIdentityListing", () => {
  const h = setupIntegration();
  const listing = () => buildListing(h.db);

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
    identityId,
    orgId,
    projectId,
    role
  }: {
    identityId: string;
    orgId: string;
    projectId?: string;
    role: string;
  }): Promise<string> => {
    const [row] = await h
      .db(TableName.Membership)
      .insert({
        scope: projectId ? AccessScope.Project : AccessScope.Organization,
        scopeOrgId: orgId,
        scopeProjectId: projectId ?? null,
        actorIdentityId: identityId,
        isActive: true
      })
      .returning("id");
    const { id } = row as { id: string };
    await h.db(TableName.MembershipRole).insert({ membershipId: id, role });
    return id;
  };

  // An org with two org identities (one with Token Auth and metadata), a project identity, and a parent org's identity
  // that was only invited in.
  const seed = async () => {
    const parent = await h.factories.organization();
    const org = await h.factories.organization({ parentOrgId: parent.id, rootOrgId: parent.id });
    const { project } = await h.factories.project({ orgId: org.id });
    const { project: pam } = await h.factories.project({ orgId: org.id, type: ProjectType.PAM });

    const deployer = await identity({ orgId: org.id, name: "deployer" });
    await membership({ identityId: deployer, orgId: org.id, role: OrgMembershipRole.Admin });
    await membership({ identityId: deployer, orgId: org.id, projectId: pam.id, role: ProjectMembershipRole.Admin });
    await h.db(TableName.IdentityTokenAuth).insert({ identityId: deployer, accessTokenTrustedIps: JSON.stringify([]) });
    await h.db(TableName.IdentityMetadata).insert({ identityId: deployer, orgId: org.id, key: "team", value: "infra" });

    const auditor = await identity({ orgId: org.id, name: "auditor" });
    await membership({ identityId: auditor, orgId: org.id, role: OrgMembershipRole.NoAccess });

    const projectBot = await identity({ orgId: org.id, name: "project-bot", projectId: project.id });
    await membership({ identityId: projectBot, orgId: org.id, role: OrgMembershipRole.NoAccess });
    await membership({
      identityId: projectBot,
      orgId: org.id,
      projectId: project.id,
      role: ProjectMembershipRole.Admin
    });

    const inherited = await identity({ orgId: parent.id, name: "inherited" });
    await membership({ identityId: inherited, orgId: parent.id, role: OrgMembershipRole.Admin });
    await membership({ identityId: inherited, orgId: org.id, role: OrgMembershipRole.Member });

    return { parent, org, project, pam, deployer, auditor, projectBot, inherited };
  };

  test("lists the org's identity memberships by name, with auth methods and metadata, leaving out project identities", async () => {
    const { org, deployer } = await seed();

    const docs = await listing().listOrgIdentityMemberships({ orgId: org.id });

    expect(docs.map((doc) => doc.identity.name)).toEqual(["auditor", "deployer", "inherited"]);
    const deployerDoc = docs.find((doc) => doc.identityId === deployer);
    expect(deployerDoc).toMatchObject({ orgId: org.id, role: OrgMembershipRole.Admin });
    expect(deployerDoc?.identity.authMethods).toEqual([IdentityAuthMethod.TOKEN_AUTH]);
    expect(deployerDoc?.metadata).toEqual([expect.objectContaining({ key: "team", value: "infra" })]);
  });

  test("narrows the listing to one identity or a name search, and pages on identities", async () => {
    const { org, deployer } = await seed();

    expect(
      (await listing().listOrgIdentityMemberships({ orgId: org.id, identityId: deployer })).map((d) => d.identityId)
    ).toEqual([deployer]);
    expect(
      (await listing().listOrgIdentityMemberships({ orgId: org.id, search: "DEPLOY" })).map((d) => d.identity.name)
    ).toEqual(["deployer"]);
    expect(
      (await listing().listOrgIdentityMemberships({ orgId: org.id, limit: 1, offset: 1 })).map((d) => d.identity.name)
    ).toEqual(["deployer"]);
  });

  test("the v1 count includes project identities, unlike the listing", async () => {
    const { org } = await seed();

    expect(await listing().countOrgIdentityMemberships({ orgId: org.id })).toBe(4);
    expect(await listing().countOrgIdentityMemberships({ orgId: org.id, search: "bot" })).toBe(1);
  });

  test("the v1 search filters on name and role", async () => {
    const { org } = await seed();

    const byRole = await listing().searchOrgIdentityMemberships({
      orgId: org.id,
      searchFilter: { role: { [SearchResourceOperators.$in]: [OrgMembershipRole.Admin, OrgMembershipRole.Member] } }
    });
    expect(byRole.docs.map((doc) => doc.identity.name)).toEqual(["deployer", "inherited"]);
    expect(byRole.totalCount).toBe(2);

    const byName = await listing().searchOrgIdentityMemberships({
      orgId: org.id,
      searchFilter: { name: { [SearchResourceOperators.$eq]: "auditor" } }
    });
    expect(byName.docs.map((doc) => doc.identity.name)).toEqual(["auditor"]);
  });

  test("the v2 search returns org rows, a parent org's identities included, and project rows only in accessible projects", async () => {
    const { org, project, deployer, auditor, projectBot, inherited } = await seed();
    const scope = [SearchIdentitiesScope.OrganizationScope, SearchIdentitiesScope.ProjectScope];

    const visible = await listing().searchScopedIdentityMemberships({
      orgId: org.id,
      scope,
      accessibleProjectIds: [project.id]
    });
    expect(visible.docs.map((doc) => [doc.identityId, doc.scope])).toEqual(
      expect.arrayContaining([
        [deployer, SearchIdentitiesScope.OrganizationScope],
        [auditor, SearchIdentitiesScope.OrganizationScope],
        [inherited, SearchIdentitiesScope.OrganizationScope],
        [projectBot, SearchIdentitiesScope.ProjectScope]
      ])
    );
    expect(visible.totalCount).toBe(4);

    const hidden = await listing().searchScopedIdentityMemberships({ orgId: org.id, scope, accessibleProjectIds: [] });
    expect(hidden.docs.map((doc) => doc.identityId)).not.toContain(projectBot);

    expect(
      await listing().countScopedIdentityMemberships({ orgId: org.id, scope, accessibleProjectIds: [project.id] })
    ).toEqual({ organization: 3, project: 1 });
    expect(
      await listing().countScopedIdentityMemberships({
        orgId: org.id,
        scope,
        accessibleProjectIds: [project.id],
        visible: (rows) => rows.filter((row) => row.identityId !== projectBot)
      })
    ).toEqual({ organization: 3, project: 0 });
  });

  test("the v2 search pages, orders and filters", async () => {
    const { org, project, deployer, auditor, inherited, projectBot } = await seed();
    const search = {
      orgId: org.id,
      scope: [SearchIdentitiesScope.OrganizationScope, SearchIdentitiesScope.ProjectScope],
      accessibleProjectIds: [project.id]
    };

    const page = await listing().searchScopedIdentityMemberships({ ...search, limit: 2, offset: 1 });
    expect(page.docs.map((doc) => doc.identityId)).toEqual([deployer, inherited]);
    expect(page.totalCount).toBe(4);

    const byRoleDesc = await listing().searchScopedIdentityMemberships({
      ...search,
      orderBy: OrgIdentitySearchOrderBy.Role,
      orderDirection: OrderByDirection.DESC
    });
    expect(byRoleDesc.docs.map((doc) => doc.identityId)[0]).toBe(auditor);
    expect(byRoleDesc.docs).toHaveLength(4);

    const byLastLogin = await listing().searchScopedIdentityMemberships({
      ...search,
      orderBy: OrgIdentitySearchOrderBy.LastLogin,
      limit: 10
    });
    expect(byLastLogin.docs.map((doc) => doc.identityId).sort()).toEqual(
      [deployer, auditor, inherited, projectBot].sort()
    );

    const filtered = await listing().searchScopedIdentityMemberships({
      ...search,
      limit: 10,
      searchFilter: {
        name: { [SearchResourceOperators.$contains]: "bot" },
        role: { [SearchResourceOperators.$eq]: ProjectMembershipRole.Admin }
      }
    });
    expect(filtered.docs.map((doc) => doc.identityId)).toEqual([projectBot]);
    expect(filtered.totalCount).toBe(1);
  });

  test("the v1 lists and searches page on identities", async () => {
    const { org, project, pam, deployer } = await seed();

    const v1Search = await listing().searchOrgIdentityMemberships({
      orgId: org.id,
      limit: 1,
      offset: 1,
      orderBy: OrgIdentityOrderBy.Name,
      orderDirection: OrderByDirection.DESC
    });
    expect(v1Search.docs.map((doc) => doc.identity.name)).toEqual(["deployer"]);
    expect(v1Search.totalCount).toBe(3);

    await membership({ identityId: deployer, orgId: org.id, projectId: project.id, role: ProjectMembershipRole.Admin });
    const memberships = await listing().listIdentityProjectMemberships({
      identityId: deployer,
      orgId: org.id,
      limit: 1,
      offset: 0,
      orderDirection: OrderByDirection.DESC
    });
    expect(memberships.identityMemberships).toHaveLength(1);
    expect(memberships.totalCount).toBe(2);

    const pamName = (await h.db(TableName.Project).where({ id: pam.id }).first())?.name as string;
    const searched = await listing().listIdentityProjectMemberships({
      identityId: deployer,
      orgId: org.id,
      limit: 5,
      search: pamName
    });
    expect(searched.identityMemberships.map((doc) => doc.project.id)).toEqual([pam.id]);
  });

  test("the v1 search counts and pages memberships, not their role rows", async () => {
    const { org } = await seed();
    const deployerRow = (await h
      .db(TableName.Membership)
      .join(TableName.Identity, `${TableName.Identity}.id`, `${TableName.Membership}.actorIdentityId`)
      .where(`${TableName.Identity}.name`, "deployer")
      .where(`${TableName.Membership}.scope`, AccessScope.Organization)
      .first(`${TableName.Membership}.id`)) as { id: string };
    await h.db(TableName.MembershipRole).insert({ membershipId: deployerRow.id, role: OrgMembershipRole.Member });

    const first = await listing().searchOrgIdentityMemberships({ orgId: org.id, limit: 2, offset: 0 });
    const second = await listing().searchOrgIdentityMemberships({ orgId: org.id, limit: 2, offset: 2 });

    expect(first.docs.map((doc) => doc.identity.name)).toEqual(["auditor", "deployer"]);
    expect(second.docs.map((doc) => doc.identity.name)).toEqual(["inherited"]);
    expect(first.totalCount).toBe(3);
  });

  test("the v2 search counts and pages only the rows the caller may see", async () => {
    const { org, project, deployer } = await seed();

    const result = await listing().searchScopedIdentityMemberships({
      orgId: org.id,
      scope: [SearchIdentitiesScope.OrganizationScope, SearchIdentitiesScope.ProjectScope],
      accessibleProjectIds: [project.id],
      visible: (rows) => rows.filter((row) => row.identityId !== deployer),
      limit: 2
    });

    expect(result.docs.map((doc) => doc.identity.name)).toEqual(["auditor", "inherited"]);
    expect(result.totalCount).toBe(3);
  });

  test("the v2 search shows the login stamped on the owning org's row where a row has none", async () => {
    const { parent, org, inherited } = await seed();
    const loggedIn = new Date("2026-03-04T05:06:07.000Z");
    await h
      .db(TableName.Membership)
      .where({ actorIdentityId: inherited, scopeOrgId: parent.id, scope: AccessScope.Organization })
      .update({ lastLoginTime: loggedIn, lastLoginAuthMethod: IdentityAuthMethod.UNIVERSAL_AUTH });

    const { docs } = await listing().searchScopedIdentityMemberships({
      orgId: org.id,
      scope: [SearchIdentitiesScope.OrganizationScope],
      accessibleProjectIds: [],
      orderBy: OrgIdentitySearchOrderBy.LastLogin
    });

    expect(docs[0]).toMatchObject({
      identityId: inherited,
      lastLoginTime: loggedIn,
      lastLoginAuthMethod: IdentityAuthMethod.UNIVERSAL_AUTH
    });
  });

  test("lists an identity's project memberships, leaving out a product type on request", async () => {
    const { org, pam, deployer } = await seed();

    const all = await listing().listIdentityProjectMemberships({ identityId: deployer, orgId: org.id });
    expect(all.identityMemberships.map((doc) => doc.project.id)).toEqual([pam.id]);
    expect(all.identityMemberships[0].roles).toEqual([expect.objectContaining({ role: ProjectMembershipRole.Admin })]);
    expect(all.totalCount).toBe(1);

    const withoutPam = await listing().listIdentityProjectMemberships({
      identityId: deployer,
      orgId: org.id,
      excludeProjectType: ProjectType.PAM
    });
    expect(withoutPam.identityMemberships).toEqual([]);
  });
});

describe("OrgIdentityListing.pageOrgMemberships", () => {
  const h = setupIntegration();
  const listing = () => buildListing(h.db);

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

  test("pages the org's identity memberships, project identities included, counting every match", async () => {
    const { org, deployer, auditor, projectBot, inherited } = await seed();

    const all = await listing().pageOrgMemberships({ orgId: org.id });
    const page = await listing().pageOrgMemberships({ orgId: org.id, limit: 2, offset: 0 });

    expect(all.docs.map((doc) => doc.identityId).sort()).toEqual([deployer, auditor, projectBot, inherited].sort());
    expect(all.totalCount).toBe(4);
    expect(page.docs).toHaveLength(2);
    expect(page.totalCount).toBe(4);
  });

  test("filters the memberships by a name it contains and by any of the roles", async () => {
    const { org, auditor, projectBot, inherited } = await seed();

    const byName = await listing().pageOrgMemberships({ orgId: org.id, name: "bot" });
    const byRole = await listing().pageOrgMemberships({
      orgId: org.id,
      roles: [OrgMembershipRole.NoAccess, OrgMembershipRole.Member]
    });

    expect(byName.docs.map((doc) => doc.identityId)).toEqual([projectBot]);
    expect(byName.totalCount).toBe(1);
    expect(byRole.docs.map((doc) => doc.identityId).sort()).toEqual([auditor, projectBot, inherited].sort());
    expect(byRole.totalCount).toBe(3);
  });
});
