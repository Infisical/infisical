import { randomUUID } from "node:crypto";

import { AccessScope, IdentityAuthMethod, TableName } from "@app/db/schemas";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { randomId } from "@app/domains/lib/testing/integration/run";

import { CredentialAlertStore } from "./credential-alert-store";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const DAY_SECONDS = 24 * 60 * 60;
// Past what interval arithmetic can hold, so an unclamped expiry would abort the whole scan.
const OUT_OF_RANGE_TTL = Number.MAX_SAFE_INTEGER;

describe("CredentialAlertStore", () => {
  const h = setupIntegration();
  const store = () => new CredentialAlertStore(poolStoreConnection(h.db, () => h.db));

  const scan = (orgId: string, overrides: { projectId?: string; identityId?: string } = {}) => ({
    orgId,
    alertBeforeInterval: "30 days",
    leadInterval: "1 day",
    asOf: new Date(),
    ...overrides
  });

  // An identity owned by ownerOrgId (and ownerProjectId), a member of memberOrgId and of memberProjectId.
  const seedIdentity = async ({
    ownerOrgId,
    memberOrgId = ownerOrgId,
    ownerProjectId = null,
    memberProjectId
  }: {
    ownerOrgId: string;
    memberOrgId?: string;
    ownerProjectId?: string | null;
    memberProjectId?: string;
  }) => {
    const [identity] = (await h
      .db(TableName.Identity)
      .insert({ name: `identity-${randomId()}`, orgId: ownerOrgId, projectId: ownerProjectId })
      .returning(["id", "name"])) as { id: string; name: string }[];
    await h.db(TableName.Membership).insert({
      scope: AccessScope.Organization,
      scopeOrgId: memberOrgId,
      actorIdentityId: identity.id,
      isActive: true
    });
    if (memberProjectId) {
      await h.db(TableName.Membership).insert({
        scope: AccessScope.Project,
        scopeOrgId: memberOrgId,
        scopeProjectId: memberProjectId,
        actorIdentityId: identity.id,
        isActive: true
      });
    }
    return identity;
  };

  const seedClientSecret = async (
    identityId: string,
    { ttl = 5 * DAY_SECONDS, revoked = false }: { ttl?: number; revoked?: boolean } = {}
  ) => {
    const [universalAuth] = (await h
      .db(TableName.IdentityUniversalAuth)
      .insert({
        identityId,
        clientId: randomUUID(),
        clientSecretTrustedIps: JSON.stringify([]),
        accessTokenTrustedIps: JSON.stringify([])
      })
      .onConflict("identityId")
      .merge()
      .returning("id")) as { id: string }[];
    const id = randomUUID();
    await h.db(TableName.IdentityUaClientSecret).insert({
      id,
      identityUAId: universalAuth.id,
      description: `secret-${randomId()}`,
      clientSecretPrefix: "abcd",
      clientSecretHash: "hash",
      clientSecretTTL: ttl,
      isClientSecretRevoked: revoked
    } as never);
    return id;
  };

  const seedToken = async (
    identityId: string,
    {
      ttl = 5 * DAY_SECONDS,
      authMethod = IdentityAuthMethod.TOKEN_AUTH,
      revoked = false
    }: { ttl?: number; authMethod?: IdentityAuthMethod; revoked?: boolean } = {}
  ) => {
    const id = randomUUID();
    await h.db(TableName.IdentityAccessToken).insert({
      id,
      identityId,
      authMethod,
      name: `token-${randomId()}`,
      accessTokenTTL: ttl,
      accessTokenMaxTTL: 0,
      isAccessTokenRevoked: revoked
    } as never);
    return id;
  };

  const seedTenant = async () => {
    const root = await h.factories.organization();
    const { project } = await h.factories.project({ orgId: root.id });
    const { project: otherProject } = await h.factories.project({ orgId: root.id });
    const orgOwned = await seedIdentity({ ownerOrgId: root.id, memberProjectId: project.id });
    const projectOwned = await seedIdentity({
      ownerOrgId: root.id,
      ownerProjectId: project.id,
      memberProjectId: project.id
    });
    const sharedFromOtherProject = await seedIdentity({
      ownerOrgId: root.id,
      ownerProjectId: otherProject.id,
      memberProjectId: project.id
    });
    return { root, project, orgOwned, projectOwned, sharedFromOtherProject };
  };

  describe("CredentialAlertStore.findExpiringClientSecrets", () => {
    test("should return an org's own org-level identities' secrets in an org-scoped scan", async () => {
      // Setup
      const { root, orgOwned, projectOwned } = await seedTenant();
      const expected = await seedClientSecret(orgOwned.id);
      await seedClientSecret(projectOwned.id);

      // Action
      const found = await store().findExpiringClientSecrets(scan(root.id));

      // Assert
      expect(found.map((secret) => secret.id)).toEqual([expected]);
      expect(found[0]).toMatchObject({ identityId: orgOwned.id, identityName: orgOwned.name });
    });

    // A root-org identity added to a sub-org is a member there, but the sub-org cannot see its credentials.
    test("should leave out an identity another org owns even when it is a member", async () => {
      // Setup
      const root = await h.factories.organization();
      const subOrg = await h.factories.organization({ rootOrgId: root.id, parentOrgId: root.id } as never);
      const rootIdentity = await seedIdentity({ ownerOrgId: root.id, memberOrgId: subOrg.id });
      await seedClientSecret(rootIdentity.id);

      // Action
      const found = await store().findExpiringClientSecrets(scan(subOrg.id));

      // Assert
      expect(found).toEqual([]);
    });

    test("should keep org-level identities and the project's own in a project-scoped scan", async () => {
      // Setup
      const { root, project, orgOwned, projectOwned, sharedFromOtherProject } = await seedTenant();
      const orgSecret = await seedClientSecret(orgOwned.id);
      const projectSecret = await seedClientSecret(projectOwned.id);
      await seedClientSecret(sharedFromOtherProject.id);

      // Action
      const found = await store().findExpiringClientSecrets(scan(root.id, { projectId: project.id }));

      // Assert
      expect(found.map((secret) => secret.id).sort()).toEqual([orgSecret, projectSecret].sort());
    });

    test("should leave out revoked, never-expiring and out-of-window secrets, and survive an out-of-range TTL", async () => {
      // Setup
      const { root, orgOwned } = await seedTenant();
      const soon = await seedClientSecret(orgOwned.id, { ttl: 2 * DAY_SECONDS });
      await seedClientSecret(orgOwned.id, { revoked: true });
      await seedClientSecret(orgOwned.id, { ttl: 0 });
      await seedClientSecret(orgOwned.id, { ttl: 60 * DAY_SECONDS });
      await seedClientSecret(orgOwned.id, { ttl: OUT_OF_RANGE_TTL });

      // Action
      const found = await store().findExpiringClientSecrets(scan(root.id, { identityId: orgOwned.id }));

      // Assert
      expect(found.map((secret) => secret.id)).toEqual([soon]);
      expect(found[0].expiresAt.getTime()).toBeGreaterThan(Date.now() + DAY_SECONDS * 1000);
    });
  });

  describe("CredentialAlertStore.findExpiringTokenAuthTokens", () => {
    test("should return live Token Auth tokens expiring in the window, soonest first", async () => {
      // Setup
      const { root, orgOwned, projectOwned } = await seedTenant();
      const later = await seedToken(orgOwned.id, { ttl: 10 * DAY_SECONDS });
      const sooner = await seedToken(orgOwned.id, { ttl: 2 * DAY_SECONDS });
      await seedToken(orgOwned.id, { authMethod: IdentityAuthMethod.UNIVERSAL_AUTH });
      await seedToken(orgOwned.id, { revoked: true });
      await seedToken(orgOwned.id, { ttl: 0 });
      await seedToken(orgOwned.id, { ttl: OUT_OF_RANGE_TTL });
      await seedToken(projectOwned.id);

      // Action
      const found = await store().findExpiringTokenAuthTokens(scan(root.id));

      // Assert
      expect(found.map((token) => token.id)).toEqual([sooner, later]);
    });

    // POST /auth/token/revoke writes only the marker and leaves isAccessTokenRevoked false.
    test("should leave out a token revoked through a per-token revocation marker", async () => {
      // Setup
      const { root, orgOwned } = await seedTenant();
      const live = await seedToken(orgOwned.id);
      const revoked = await seedToken(orgOwned.id);
      await h.db(TableName.IdentityAccessTokenRevocation).insert({
        id: revoked,
        identityId: orgOwned.id,
        expiresAt: new Date(Date.now() + 10 * DAY_SECONDS * 1000)
      });

      // Action
      const found = await store().findExpiringTokenAuthTokens(scan(root.id));

      // Assert
      expect(found.map((token) => token.id)).toEqual([live]);
    });
  });

  describe("CredentialAlertStore.listIdentityNames", () => {
    test("should name only identities the org owns", async () => {
      // Setup
      const { root, orgOwned } = await seedTenant();
      const other = await h.factories.organization();
      const foreign = await seedIdentity({ ownerOrgId: other.id });

      // Action
      const names = await store().listIdentityNames({ identityIds: [orgOwned.id, foreign.id], orgId: root.id });

      // Assert
      expect(names).toEqual([{ id: orgOwned.id, name: orgOwned.name }]);
    });
  });
});
