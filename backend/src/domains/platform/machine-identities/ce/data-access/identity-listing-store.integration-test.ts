import {
  AccessScope,
  IdentityAuthMethod,
  OrgMembershipRole,
  ProjectMembershipRole,
  ProjectType,
  TableName
} from "@app/db/schemas";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { buildIdentityReads } from "../testing/identity-reads-integration";
import { IdentityListingStore } from "./identity-listing-store";

describe("IdentityListingStore", () => {
  const h = setupIntegration();
  const store = () => new IdentityListingStore(poolStoreConnection(h.db, () => h.db));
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

  test("reads an identity's details in its own scope only", async () => {
    const { org, project, deployer, projectBot } = await seed();

    expect(await store().findIdentityDetails({ identityId: deployer, orgId: org.id, projectId: null })).toMatchObject({
      id: deployer,
      authMethods: [IdentityAuthMethod.TOKEN_AUTH]
    });
    expect(
      await reads().identityDirectory.findIdentityDetails({ identityId: deployer, orgId: org.id, projectId: null })
    ).toMatchObject({ id: deployer, metadata: [expect.objectContaining({ key: "team", value: "infra" })] });
    expect(await store().findIdentityDetails({ identityId: projectBot, orgId: org.id, projectId: null })).toBeNull();
    expect(
      await store().findIdentityDetails({ identityId: projectBot, orgId: org.id, projectId: project.id })
    ).toMatchObject({ id: projectBot, projectId: project.id });
  });

  test("reads an identity with its auth methods whoever owns it, and through its org membership", async () => {
    const { parent, org, deployer, projectBot, inherited } = await seed();
    const { identityDirectory } = reads();

    expect(await store().findIdentityWithAuthMethods(inherited)).toMatchObject({ identity: { orgId: parent.id } });
    expect(await store().findIdentityWithAuthMethods("not-a-uuid")).toBeNull();
    expect(await identityDirectory.findOrgMemberIdentity({ identityId: deployer, orgId: org.id })).toMatchObject({
      identity: { id: deployer, orgId: org.id },
      authMethods: [IdentityAuthMethod.TOKEN_AUTH]
    });
    expect(await identityDirectory.findOrgMemberIdentity({ identityId: projectBot, orgId: org.id })).toMatchObject({
      identity: { id: projectBot }
    });
    expect(await identityDirectory.findOrgMemberIdentity({ identityId: inherited, orgId: org.id })).toMatchObject({
      identity: { id: inherited, orgId: parent.id }
    });
    expect(await identityDirectory.findOrgMemberIdentity({ identityId: deployer, orgId: parent.id })).toBeNull();
    expect(await identityDirectory.findOrgMemberIdentity({ identityId: "not-a-uuid", orgId: org.id })).toBeNull();
  });

  test("lists the identities an org or a project owns", async () => {
    const { org, project, projectBot } = await seed();

    const page = await store().listIdentities({ orgId: org.id, projectId: null, limit: 1, offset: 0 });
    expect(page.docs).toHaveLength(1);
    expect(page.count).toBe(2);

    const owned = await store().listIdentities({ orgId: org.id, projectId: null });
    expect(owned.docs.map((doc) => doc.name).sort()).toEqual(["auditor", "deployer"]);
    expect(owned.count).toBe(2);

    const inProject = await store().listIdentities({ orgId: org.id, projectId: project.id, search: "bot" });
    expect(inProject.docs.map((doc) => doc.id)).toEqual([projectBot]);
  });

  test("lists identities with their metadata, a page counting identities", async () => {
    const { org, deployer } = await seed();
    await h.db(TableName.IdentityMetadata).insert({ identityId: deployer, orgId: org.id, key: "env", value: "prod" });

    const { docs } = await reads().identityDirectory.listIdentities({
      orgId: org.id,
      projectId: null,
      search: "deploy"
    });
    const page = await reads().identityDirectory.listIdentities({ orgId: org.id, projectId: null, limit: 2 });

    expect(docs.map((doc) => doc.metadata.map((entry) => entry.key).sort())).toEqual([["env", "team"]]);
    expect(page.docs).toHaveLength(2);
  });

  test("finds the root org an identity belongs to", async () => {
    const { parent, inherited } = await seed();

    expect(await reads().identityService.getIdentityRootOrg(inherited)).toMatchObject({
      id: parent.id,
      role: OrgMembershipRole.Admin
    });
  });
});
