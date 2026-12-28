import { AccessScope, IdentityAuthMethod, OrgMembershipRole, ProjectMembershipRole, TableName } from "@app/db/schemas";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { buildIdentityReads } from "../testing/identity-reads-integration";

// The membership reads Org Management and Project Management list through.
describe("Identity membership reads", () => {
  const h = setupIntegration();
  // The reads composed with Access Control: a membership with its identity, and the identities that can be added.
  const reads = () => buildIdentityReads(h.db);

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
});
