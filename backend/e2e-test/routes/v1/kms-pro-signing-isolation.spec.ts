import { createPublicKey, constants, randomBytes, verify } from "node:crypto";

import { ProjectMembershipRole } from "@app/db/schemas";
import { TDomains } from "@app/domains/domains";
import { Meter } from "@app/domains/platform/license/ce/module";
// The real free tier: the e2e alias only swaps the "./default-features" specifier.
import { getDefaultOnPremFeatures } from "@app/domains/platform/license/ee/services/license-policy/default-features";

import { createIsolatedOrgAndProject } from "../../testUtils/fixtures";
import { createKmsProject } from "../../testUtils/kms";
import { overrideLicenseFeatures } from "../../testUtils/license";

const SIGNING_ALGORITHM = "RSASSA_PKCS1_V1_5_SHA_256";

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

const usageMetering = () =>
  (globalThis as unknown as { testDomains: TDomains }).testDomains.license.usageMeteringService;

const createSigningKey = async (projectId: string, name: string, authToken: string) => {
  const res = await testServer.inject({
    method: "POST",
    url: "/api/v1/kms/keys",
    headers: bearer(authToken),
    body: { projectId, name, keyUsage: "sign-verify", algorithm: "RSA_4096", isExportable: false }
  });
  expect(res.statusCode, res.body).toBe(200);
  return res.json<{ key: { id: string; isExportable: boolean } }>().key;
};

const createProjectIdentity = async (projectId: string, name: string, authToken: string) => {
  const headers = bearer(authToken);

  const createRes = await testServer.inject({
    method: "POST",
    url: `/api/v1/projects/${projectId}/identities`,
    headers,
    body: { name, roles: [{ role: ProjectMembershipRole.KmsCryptographicOperator }] }
  });
  expect(createRes.statusCode, createRes.body).toBe(200);
  const identityId = createRes.json().identity.id as string;

  const attachRes = await testServer.inject({
    method: "POST",
    url: `/api/v1/auth/universal-auth/identities/${identityId}`,
    headers,
    body: {}
  });
  expect(attachRes.statusCode, attachRes.body).toBe(200);

  const secretRes = await testServer.inject({
    method: "POST",
    url: `/api/v1/auth/universal-auth/identities/${identityId}/client-secrets`,
    headers,
    body: {}
  });
  expect(secretRes.statusCode, secretRes.body).toBe(200);

  const loginRes = await testServer.inject({
    method: "POST",
    url: "/api/v1/auth/universal-auth/login",
    body: {
      clientId: attachRes.json().identityUniversalAuth.clientId,
      clientSecret: secretRes.json().clientSecret
    }
  });
  expect(loginRes.statusCode, loginRes.body).toBe(200);

  return { identityId, token: loginRes.json().accessToken as string };
};

const sign = (keyId: string, data: Buffer, token: string) =>
  testServer.inject({
    method: "POST",
    url: `/api/v1/kms/keys/${keyId}/sign`,
    headers: bearer(token),
    body: { data: data.toString("base64"), signingAlgorithm: SIGNING_ALGORITHM }
  });

const getPublicKey = (keyId: string, token: string) =>
  testServer.inject({ method: "GET", url: `/api/v1/kms/keys/${keyId}/public-key`, headers: bearer(token) });

const getPrivateKey = (keyId: string, token: string) =>
  testServer.inject({ method: "GET", url: `/api/v1/kms/keys/${keyId}/private-key`, headers: bearer(token) });

const bulkExport = (keyIds: string[], token: string) =>
  testServer.inject({
    method: "POST",
    url: "/api/v1/kms/keys/bulk-export-private-keys",
    headers: bearer(token),
    body: { keyIds }
  });

describe("KMS signing with non-exportable keys on a plan with no paid features", () => {
  let org: Awaited<ReturnType<typeof createIsolatedOrgAndProject>>;
  let restoreLicense: () => void;
  let tenants: { projectId: string; keyId: string; identityId: string; token: string }[];
  let usageBefore: { identities: number | null; secretIdentities: number | null };
  let usageAfter: typeof usageBefore;

  const readUsage = async () => ({
    identities: await usageMetering().countUsage(org.orgId, Meter.Identities),
    secretIdentities: await usageMetering().countUsage(org.orgId, Meter.SecretIdentities)
  });

  beforeAll(async () => {
    // Not a statement of what Pro includes: every paid flag is off, so passing needs none of them.
    restoreLicense = overrideLicenseFeatures({
      ...getDefaultOnPremFeatures(),
      slug: "pro"
    } as unknown as Parameters<typeof overrideLicenseFeatures>[0]);

    org = await createIsolatedOrgAndProject("kms-pro-signing");
    usageBefore = await readUsage();

    tenants = [];
    for (const name of ["tenant-a", "tenant-b"]) {
      /* eslint-disable no-await-in-loop */
      const projectId = await createKmsProject({ name, authToken: org.authToken });
      const key = await createSigningKey(projectId, `${name}-key`, org.authToken);
      expect(key.isExportable).toBe(false);
      const identity = await createProjectIdentity(projectId, `${name}-signer`, org.authToken);
      tenants.push({ projectId, keyId: key.id, ...identity });
      /* eslint-enable no-await-in-loop */
    }

    usageAfter = await readUsage();
  });

  afterAll(async () => {
    await org.cleanup();
    restoreLicense();
  });

  test("the mocked plan really has custom roles off", async () => {
    const res = await testServer.inject({
      method: "POST",
      url: `/api/v1/projects/${tenants[0].projectId}/roles`,
      headers: bearer(org.authToken),
      body: { name: "sign-only", slug: "sign-only", permissions: [{ subject: "cmek", action: ["sign"] }] }
    });
    expect(res.statusCode, res.body).toBe(400);
    expect(res.json().message).toContain("RBAC");
  });

  test("a new project refuses an additional privilege as a substitute for a custom role", async () => {
    const res = await testServer.inject({
      method: "POST",
      url: "/api/v2/identity-project-additional-privilege",
      headers: bearer(org.authToken),
      body: {
        identityId: tenants[0].identityId,
        projectId: tenants[0].projectId,
        permissions: [{ subject: "cmek", action: ["sign"] }],
        type: { isTemporary: false }
      }
    });
    expect(res.statusCode, res.body).toBe(400);
    expect(res.json().message).toContain("Additional privileges are not available");
  });

  test.each([0, 1])("identity %i signs with its own key and the signature verifies", async (index) => {
    const { keyId, token } = tenants[index];
    const data = randomBytes(64);

    const signRes = await sign(keyId, data, token);
    expect(signRes.statusCode, signRes.body).toBe(200);
    const publicKeyRes = await getPublicKey(keyId, token);
    expect(publicKeyRes.statusCode, publicKeyRes.body).toBe(200);

    const publicKey = createPublicKey({
      key: Buffer.from(publicKeyRes.json().publicKey as string, "base64"),
      format: "der",
      type: "spki"
    });
    expect(publicKey.asymmetricKeyDetails?.modulusLength).toBe(4096);

    const signature = Buffer.from(signRes.json().signature as string, "base64");
    const options = { key: publicKey, padding: constants.RSA_PKCS1_PADDING };
    expect(verify("sha256", data, options, signature)).toBe(true);
    expect(verify("sha256", randomBytes(64), options, signature)).toBe(false);
  });

  test.each([
    [0, 1],
    [1, 0]
  ])("identity %i can't sign with, read or export the other project's key %i", async (from, to) => {
    const { token } = tenants[from];
    const { keyId } = tenants[to];

    for (const res of [
      await sign(keyId, randomBytes(32), token),
      await getPublicKey(keyId, token),
      await getPrivateKey(keyId, token),
      await bulkExport([keyId], token)
    ]) {
      expect(res.statusCode, res.body).toBe(403);
    }
  });

  test("an identity can't export its own private key, or look up the key record", async () => {
    const { keyId, projectId, token } = tenants[0];

    for (const res of [
      await getPrivateKey(keyId, token),
      await bulkExport([keyId], token),
      await testServer.inject({ method: "GET", url: `/api/v1/kms/keys/${keyId}`, headers: bearer(token) }),
      await testServer.inject({ method: "GET", url: `/api/v1/kms/keys?projectId=${projectId}`, headers: bearer(token) })
    ]) {
      expect(res.statusCode, res.body).toBe(403);
    }
  });

  test("an org admin can't export a non-exportable key or turn export back on", async () => {
    const { keyId } = tenants[0];

    const expectExportRefused = async () => {
      for (const res of [await getPrivateKey(keyId, org.authToken), await bulkExport([keyId], org.authToken)]) {
        expect(res.statusCode, res.body).toBe(400);
        expect(res.json().message).toContain("not allowed to export");
      }
    };

    await expectExportRefused();

    const patchRes = await testServer.inject({
      method: "PATCH",
      url: `/api/v1/kms/keys/${keyId}`,
      headers: bearer(org.authToken),
      body: { description: "try to re-enable export", isExportable: true }
    });
    expect(patchRes.statusCode, patchRes.body).toBe(200);
    expect(patchRes.json().key.isExportable).toBe(false);

    await expectExportRefused();
  });

  test("project-scoped KMS identities count as identities but not as secrets identities", () => {
    expect(usageAfter.identities).toBe((usageBefore.identities as number) + 2);
    expect(usageAfter.secretIdentities).toBe(usageBefore.secretIdentities);
  });
});
