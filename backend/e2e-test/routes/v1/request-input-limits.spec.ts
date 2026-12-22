import { OrgMembershipRole, TableName } from "@app/db/schemas";
import { seedData1 } from "@app/db/seed-data";

// The bounds live in route schemas, which service tests never hit. Every 422 has an at-limit twin that passes,
// so the 422 can't be coming from some other bad field.

const ORG_ID = seedData1.organization.id;
const PROJECT_SLUG = seedData1.projectV3.slug;
const adminHeaders = () => ({ authorization: `Bearer ${jwtAuthToken}` });

const metadataEntries = (count: number) =>
  Array.from({ length: count }, (_, i) => ({ key: `key-${i}`, value: `value-${i}` }));

const createIdentity = (name: string, metadata?: { key: string; value: string }[]) =>
  testServer.inject({
    method: "POST",
    url: "/api/v1/identities",
    headers: adminHeaders(),
    body: { name, role: OrgMembershipRole.NoAccess, organizationId: ORG_ID, metadata }
  });

const deleteIdentity = (identityId: string) =>
  testServer.inject({ method: "DELETE", url: `/api/v1/identities/${identityId}`, headers: adminHeaders() });

describe("Request input limits", () => {
  const created: string[] = [];

  const newIdentity = async (name: string, metadata?: { key: string; value: string }[]) => {
    const res = await createIdentity(name, metadata);
    expect(res.statusCode).toBe(200);
    const id = res.json().identity.id as string;
    created.push(id);
    return id;
  };

  afterAll(async () => {
    await Promise.all(created.map((id) => deleteIdentity(id)));
  });

  test("should accept 50 metadata entries on an identity and refuse 51", async () => {
    // Setup
    const accepted = await newIdentity("limits-metadata-50", metadataEntries(50));

    // Action
    const refused = await createIdentity("limits-metadata-51", metadataEntries(51));

    // Assert
    expect(refused.statusCode).toBe(422);
    expect(await testDb(TableName.IdentityMetadata).where({ identityId: accepted }).count("id").first()).toEqual({
      count: "50"
    });
  });

  test("should still read and update an identity stored with more metadata than the limit", async () => {
    // Setup
    const identityId = await newIdentity("limits-metadata-legacy");
    await testDb(TableName.IdentityMetadata).insert(
      metadataEntries(60).map((entry) => ({ ...entry, identityId, orgId: ORG_ID }))
    );

    // Action
    const read = await testServer.inject({
      method: "GET",
      url: `/api/v1/identities/${identityId}`,
      headers: adminHeaders()
    });
    const renamed = await testServer.inject({
      method: "PATCH",
      url: `/api/v1/identities/${identityId}`,
      headers: adminHeaders(),
      body: { name: "limits-metadata-legacy-renamed" }
    });

    // Assert
    expect(read.statusCode).toBe(200);
    expect(read.json().identity.metadata).toHaveLength(60);
    expect(renamed.statusCode).toBe(200);
    expect(await testDb(TableName.IdentityMetadata).where({ identityId }).count("id").first()).toEqual({
      count: "60"
    });
  });

  test("should accept 1000 client secret trusted IPs on Universal Auth and refuse 1001", async () => {
    // Setup
    const refusedIdentity = await newIdentity("limits-ua-1001");
    const acceptedIdentity = await newIdentity("limits-ua-1000");
    const trustedIps = (count: number) =>
      Array.from({ length: count }, (_, i) => ({ ipAddress: `10.0.${Math.floor(i / 250)}.${(i % 250) + 1}` }));
    const attach = (identityId: string, count: number) =>
      testServer.inject({
        method: "POST",
        url: `/api/v1/auth/universal-auth/identities/${identityId}`,
        headers: adminHeaders(),
        body: { clientSecretTrustedIps: trustedIps(count) }
      });

    // Action
    const refused = await attach(refusedIdentity, 1001);
    const accepted = await attach(acceptedIdentity, 1000);

    // Assert
    expect(refused.statusCode).toBe(422);
    expect(accepted.statusCode).toBe(200);
  });

  test("should refuse more than 50 JWT bound claims", async () => {
    // Setup
    const identityId = await newIdentity("limits-jwt-claims");
    const claims = (count: number) =>
      Object.fromEntries(Array.from({ length: count }, (_, i) => [`claim-${i}`, `value-${i}`]));
    const attach = (count: number) =>
      testServer.inject({
        method: "POST",
        url: `/api/v1/auth/jwt-auth/identities/${identityId}`,
        headers: adminHeaders(),
        body: { configurationType: "static", publicKeys: ["not-a-key"], boundClaims: claims(count) }
      });

    // Action
    const refused = await attach(51);
    const atLimit = await attach(50);

    // Assert
    expect(refused.statusCode).toBe(422);
    expect(atLimit.statusCode).not.toBe(422);
  });

  test("should accept a bound claim listing many repos and refuse one past 8192 characters", async () => {
    // Setup
    const identityId = await newIdentity("limits-jwt-claim-value");
    const repos = Array.from({ length: 150 }, (_, i) => `repo:acme-corp/service-${i}:ref:refs/heads/main`).join(",");
    const attach = (sub: string) =>
      testServer.inject({
        method: "POST",
        url: `/api/v1/auth/jwt-auth/identities/${identityId}`,
        headers: adminHeaders(),
        body: { configurationType: "static", publicKeys: ["not-a-key"], boundClaims: { sub } }
      });

    // Action
    const refused = await attach("x".repeat(8193));
    const manyRepos = await attach(repos);

    // Assert
    expect(refused.statusCode).toBe(422);
    expect(manyRepos.statusCode).not.toBe(422);
  });

  test("should refuse more than 500 permission rules on an additional privilege, in either input form", async () => {
    // Setup
    const identityId = await newIdentity("limits-privilege");
    const rule = { action: "read", subject: "secrets", conditions: { environment: "dev" } };
    const create = (body: Record<string, unknown>) =>
      testServer.inject({
        method: "POST",
        url: "/api/v1/additional-privilege/identity/permanent",
        headers: adminHeaders(),
        body: { identityId, projectSlug: PROJECT_SLUG, ...body }
      });
    const privilegePermission = (count: number) => ({
      actions: Array.from({ length: count }, () => "read"),
      subject: "secrets",
      conditions: { environment: "dev" }
    });

    // Action
    const refusedRules = await create({ permissions: Array.from({ length: 501 }, () => rule) });
    const rulesAtLimit = await create({ permissions: Array.from({ length: 500 }, () => rule) });
    const refusedActions = await create({ privilegePermission: privilegePermission(501) });
    const actionsAtLimit = await create({ privilegePermission: privilegePermission(500) });

    // Assert
    expect(refusedRules.statusCode).toBe(422);
    expect(rulesAtLimit.statusCode).not.toBe(422);
    expect(refusedActions.statusCode).toBe(422);
    expect(actionsAtLimit.statusCode).not.toBe(422);
  });
});
