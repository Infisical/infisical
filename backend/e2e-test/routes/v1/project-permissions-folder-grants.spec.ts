import crypto from "node:crypto";

import { packRules, unpackRules } from "@casl/ability/extra";

import { AccessScope, OrgMembershipRole, ProjectMembershipRole, SecretFolderRole, TableName } from "@app/db/schemas";
import { seedData1 } from "@app/db/seed-data";
import { ProjectPermissionSub } from "@app/domains/platform/projects/ce/module";

import { addUserMembership, createUser, createUserAccessToken, deleteUsers } from "../../testUtils/users";

const projectId = seedData1.project.id;
const orgId = seedData1.organization.id;

// The member's role grants no secret access, so whatever it can see comes from its folder grant.
describe("Project permission checks that count a member's folder grants", () => {
  let userId: string;
  let memberToken: string;
  let folderId: string;

  beforeAll(async () => {
    ({ userId } = await createUser("folder-grant-member"));
    await addUserMembership({ userId, orgId, role: OrgMembershipRole.Member });
    await addUserMembership({ userId, orgId, projectId, role: ProjectMembershipRole.NoAccess });
    memberToken = await createUserAccessToken({ userId, orgId });

    const res = await testServer.inject({
      method: "POST",
      url: "/api/v2/folders",
      headers: { authorization: `Bearer ${jwtAuthToken}` },
      body: { projectId, environment: seedData1.environment.slug, path: "/", name: "granted-folder" }
    });
    expect(res.statusCode, res.payload).toBe(200);
    folderId = res.json().folder.id;

    await testDb(TableName.AdditionalPrivilege).insert({
      name: "e2e-folder-grant-member",
      actorUserId: userId,
      projectId,
      folderId,
      role: SecretFolderRole.Read,
      permissions: null,
      isTemporary: false
    });
  });

  afterAll(async () => {
    await testDb(TableName.AdditionalPrivilege).where({ actorUserId: userId }).delete();
    await testServer.inject({
      method: "DELETE",
      url: `/api/v2/folders/${folderId}`,
      headers: { authorization: `Bearer ${jwtAuthToken}` },
      body: { projectId, environment: seedData1.environment.slug, path: "/", forceDelete: true }
    });
    await deleteUsers([userId]);
  });

  test("should return the folder grant's rules with the member's own permissions, for the UI to gate on", async () => {
    // Action
    const res = await testServer.inject({
      method: "GET",
      url: `/api/v1/projects/${projectId}/permissions`,
      headers: { authorization: `Bearer ${memberToken}` }
    });

    // Assert
    expect(res.statusCode, res.payload).toBe(200);
    const rules = unpackRules(res.json().data.permissions) as {
      subject: string | string[];
      inverted?: boolean;
      conditions?: { secretPath?: unknown };
    }[];
    expect(
      rules.some(
        (rule) =>
          !rule.inverted &&
          [rule.subject].flat().includes(ProjectPermissionSub.Secrets) &&
          rule.conditions?.secretPath === "/granted-folder"
      )
    ).toBe(true);
  });

  test("should let a member whose secret access comes only from a folder grant read the upgrade status", async () => {
    // Action
    const res = await testServer.inject({
      method: "GET",
      url: `/api/v1/projects/${projectId}/upgrade/status`,
      headers: { authorization: `Bearer ${memberToken}` }
    });

    // Assert
    expect(res.statusCode, res.payload).toBe(200);
  });
});

// Folder grants only touch secret subjects, so member, role and privilege changes are bounded by the actor's project
// roles and privileges alone. Before Project Management, a Read folder grant narrowed the actor's secret rights at its
// folder and so stopped a Member from granting the Member role it holds.
describe("Project membership bounds that ignore the actor's folder grants", () => {
  let project: { id: string };
  let actorIdentityId: string;
  let actorToken: string;
  let targetIdentityId: string;
  let folderId: string;

  const adminHeaders = () => ({ authorization: `Bearer ${jwtAuthToken}` });

  const createIdentity = async (name: string) => {
    const res = await testServer.inject({
      method: "POST",
      url: "/api/v1/identities",
      headers: adminHeaders(),
      body: { name, role: "member", organizationId: orgId }
    });
    expect(res.statusCode, res.payload).toBe(200);
    return res.json().identity.id as string;
  };

  beforeAll(async () => {
    const projRes = await testServer.inject({
      method: "POST",
      url: "/api/v1/projects",
      headers: adminHeaders(),
      body: { projectName: `e2e-folder-grant-bounds-${crypto.randomUUID()}` }
    });
    expect(projRes.statusCode, projRes.payload).toBe(200);
    project = projRes.json().project;

    actorIdentityId = await createIdentity(`e2e-fg-actor-${crypto.randomUUID()}`);
    targetIdentityId = await createIdentity(`e2e-fg-target-${crypto.randomUUID()}`);

    const ua = await testServer.inject({
      method: "POST",
      url: `/api/v1/auth/universal-auth/identities/${actorIdentityId}`,
      headers: adminHeaders(),
      body: { accessTokenTTL: 2592000, accessTokenMaxTTL: 2592000, accessTokenNumUsesLimit: 0 }
    });
    expect(ua.statusCode, ua.payload).toBe(200);
    const secret = await testServer.inject({
      method: "POST",
      url: `/api/v1/auth/universal-auth/identities/${actorIdentityId}/client-secrets`,
      headers: adminHeaders(),
      body: {}
    });
    expect(secret.statusCode, secret.payload).toBe(200);
    const login = await testServer.inject({
      method: "POST",
      url: "/api/v1/auth/universal-auth/login",
      body: { clientId: ua.json().identityUniversalAuth.clientId, clientSecret: secret.json().clientSecret }
    });
    expect(login.statusCode, login.payload).toBe(200);
    actorToken = login.json().accessToken;

    const addActor = await testServer.inject({
      method: "POST",
      url: `/api/v1/projects/${project.id}/memberships/identities/${actorIdentityId}`,
      headers: adminHeaders(),
      body: { roles: [{ role: ProjectMembershipRole.Member }] }
    });
    expect(addActor.statusCode, addActor.payload).toBe(200);

    // Member, plus a custom role that may add identities and grant what it holds.
    const [role] = await testDb(TableName.Role)
      .insert({
        name: "e2e-identity-manager",
        slug: `e2e-identity-manager-${crypto.randomUUID()}`,
        projectId: project.id,
        permissions: JSON.stringify(
          packRules([{ subject: "identity", action: ["read", "create", "edit", "grant-privileges"] }] as never)
        )
      })
      .returning("id");
    const membership = await testDb(TableName.Membership)
      .where({ actorIdentityId, scopeProjectId: project.id, scope: AccessScope.Project })
      .first();
    await testDb(TableName.MembershipRole).insert({
      membershipId: (membership as { id: string }).id,
      role: "custom",
      customRoleId: (role as { id: string }).id
    });

    const env = await testDb(TableName.Environment).where({ projectId: project.id }).orderBy("position").first();
    const folderRes = await testServer.inject({
      method: "POST",
      url: "/api/v2/folders",
      headers: adminHeaders(),
      body: { projectId: project.id, environment: (env as { slug: string }).slug, path: "/", name: "read-only" }
    });
    expect(folderRes.statusCode, folderRes.payload).toBe(200);
    folderId = folderRes.json().folder.id;

    await testDb(TableName.AdditionalPrivilege).insert({
      name: "e2e-folder-grant-bounds",
      actorIdentityId,
      projectId: project.id,
      folderId,
      role: SecretFolderRole.Read,
      permissions: null,
      isTemporary: false
    });
  });

  afterAll(async () => {
    await testDb(TableName.AdditionalPrivilege).where({ actorIdentityId }).delete();
    await testServer.inject({
      method: "DELETE",
      url: `/api/v1/projects/${project.id}`,
      headers: adminHeaders()
    });
  });

  test("should let a Member whose folder grant narrows its secret rights give another identity the Member role", async () => {
    // Action
    const res = await testServer.inject({
      method: "POST",
      url: `/api/v1/projects/${project.id}/memberships/identities/${targetIdentityId}`,
      headers: { authorization: `Bearer ${actorToken}` },
      body: { roles: [{ role: ProjectMembershipRole.Member }] }
    });

    // Assert
    expect(res.statusCode, res.payload).toBe(200);
  });
});
