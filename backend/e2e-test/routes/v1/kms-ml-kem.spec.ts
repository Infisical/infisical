import { ProjectMembershipRole } from "@app/db/schemas";
import { EventType } from "@app/domains/platform/audit-log-core/ce/module";
import { KmsKeyUsage } from "@app/domains/platform/kms-core/ce/module";
import { KemAlgorithm } from "@app/lib/crypto/kem";
import { opensslEncapsulate } from "@app/lib/crypto/pqc/pqc-openssl";

import { spyOnAuditLogs } from "../../testUtils/audit-logs";

import { createIsolatedOrgAndProject } from "../../testUtils/fixtures";
import { addIdentityToProject, createIdentityActor } from "../../testUtils/identities";
import { createKmsKey, createKmsProject, deleteKmsKey, updateKmsKey } from "../../testUtils/kms";
import { overrideLicenseFeatures } from "../../testUtils/license";

describe("KMS ML-KEM routes", () => {
  let org: Awaited<ReturnType<typeof createIsolatedOrgAndProject>>;
  let projectId: string;

  beforeEach(async () => {
    org = await createIsolatedOrgAndProject("kms-ml-kem");
    projectId = await createKmsProject({ name: "kms-ml-kem", authToken: org.authToken });
  });

  afterEach(async () => {
    await org.cleanup();
  });

  const authHeaders = (token: string) => ({ authorization: `Bearer ${token}` });

  test("rejects creating or bulk-importing ML-KEM keys without kmsPqc entitlement", async () => {
    const createRes = await testServer.inject({
      method: "POST",
      url: "/api/v1/kms/keys",
      headers: authHeaders(org.authToken),
      payload: {
        projectId,
        name: "blocked-kem",
        keyUsage: KmsKeyUsage.ENCAPSULATE_DECAPSULATE,
        algorithm: KemAlgorithm.ML_KEM_768
      }
    });
    expect(createRes.statusCode).toBe(400);
    expect(createRes.json<{ message: string }>().message).toContain("Enterprise plan");

    const restore = overrideLicenseFeatures({ kmsPqc: true });
    let privateKeyBase64 = "";
    try {
      const key = await createKmsKey({
        projectId,
        name: "seed-kem",
        keyUsage: KmsKeyUsage.ENCAPSULATE_DECAPSULATE,
        algorithm: KemAlgorithm.ML_KEM_768,
        authToken: org.authToken
      });
      const exportRes = await testServer.inject({
        method: "GET",
        url: `/api/v1/kms/keys/${key.id}/private-key`,
        headers: authHeaders(org.authToken)
      });
      expect(exportRes.statusCode).toBe(200);
      privateKeyBase64 = exportRes.json<{ privateKey: string }>().privateKey;
    } finally {
      restore();
    }

    const importRes = await testServer.inject({
      method: "POST",
      url: "/api/v1/kms/keys/bulk-import",
      headers: authHeaders(org.authToken),
      payload: {
        projectId,
        keys: [
          {
            name: "blocked-import",
            keyUsage: KmsKeyUsage.ENCAPSULATE_DECAPSULATE,
            algorithm: KemAlgorithm.ML_KEM_768,
            keyMaterial: privateKeyBase64
          }
        ]
      }
    });
    expect(importRes.statusCode).toBe(200);
    const body = importRes.json<{ keys: unknown[]; errors: { name: string; message: string }[] }>();
    expect(body.keys).toHaveLength(0);
    expect(body.errors[0]?.message).toContain("Enterprise plan");
  });

  test.each([
    [KemAlgorithm.ML_KEM_512, 768],
    [KemAlgorithm.ML_KEM_768, 1088],
    [KemAlgorithm.ML_KEM_1024, 1568]
  ])(
    "supports create, encapsulate, decapsulate, offline OpenSSL interop, and wrap/unwrap for %s",
    async (algorithm, ctBytes) => {
      const restore = overrideLicenseFeatures({ kmsPqc: true });
      const auditSpy = spyOnAuditLogs();
      try {
        const key = await createKmsKey({
          projectId,
          name: `kem-${algorithm.toLowerCase().replaceAll("_", "-")}`,
          keyUsage: KmsKeyUsage.ENCAPSULATE_DECAPSULATE,
          algorithm,
          authToken: org.authToken
        });
        expect(key.kid).toBeNull();
        expect(key.jwksUrl).toBeNull();

        const encapRes = await testServer.inject({
          method: "POST",
          url: `/api/v1/kms/keys/${key.id}/encapsulate`,
          headers: authHeaders(org.authToken)
        });
        expect(encapRes.statusCode, encapRes.body).toBe(200);
        const encap = encapRes.json<{
          ciphertext: string;
          sharedSecret: string;
          keyId: string;
          kemAlgorithm: string;
        }>();
        expect(encap.keyId).toBe(key.id);
        expect(encap.kemAlgorithm).toBe(algorithm);
        expect(Buffer.from(encap.ciphertext, "base64")).toHaveLength(ctBytes);
        expect(Buffer.from(encap.sharedSecret, "base64")).toHaveLength(32);

        const decapRes = await testServer.inject({
          method: "POST",
          url: `/api/v1/kms/keys/${key.id}/decapsulate`,
          headers: authHeaders(org.authToken),
          payload: { ciphertext: encap.ciphertext }
        });
        expect(decapRes.statusCode, decapRes.body).toBe(200);
        expect(decapRes.json<{ sharedSecret: string }>().sharedSecret).toBe(encap.sharedSecret);

        const wrongLenRes = await testServer.inject({
          method: "POST",
          url: `/api/v1/kms/keys/${key.id}/decapsulate`,
          headers: authHeaders(org.authToken),
          payload: { ciphertext: Buffer.alloc(16, 1).toString("base64") }
        });
        expect(wrongLenRes.statusCode).toBe(400);

        const tamperedCt = Buffer.from(encap.ciphertext, "base64");
        tamperedCt[0] = (tamperedCt[0] + 1) % 256;
        const implicitRejectRes = await testServer.inject({
          method: "POST",
          url: `/api/v1/kms/keys/${key.id}/decapsulate`,
          headers: authHeaders(org.authToken),
          payload: { ciphertext: tamperedCt.toString("base64") }
        });
        expect(implicitRejectRes.statusCode).toBe(200);
        const rejectedSecret = implicitRejectRes.json<{ sharedSecret: string }>().sharedSecret;
        expect(Buffer.from(rejectedSecret, "base64")).toHaveLength(32);
        expect(rejectedSecret).not.toBe(encap.sharedSecret);

        const pubRes = await testServer.inject({
          method: "GET",
          url: `/api/v1/kms/keys/${key.id}/public-key`,
          headers: authHeaders(org.authToken)
        });
        expect(pubRes.statusCode).toBe(200);
        const publicDer = Buffer.from(pubRes.json<{ publicKey: string }>().publicKey, "base64");
        const offline = await opensslEncapsulate(publicDer);
        const decapOfflineRes = await testServer.inject({
          method: "POST",
          url: `/api/v1/kms/keys/${key.id}/decapsulate`,
          headers: authHeaders(org.authToken),
          payload: { ciphertext: offline.ciphertext.toString("base64") }
        });
        expect(decapOfflineRes.statusCode).toBe(200);
        expect(decapOfflineRes.json<{ sharedSecret: string }>().sharedSecret).toBe(
          offline.sharedSecret.toString("base64")
        );

        const plaintext = Buffer.alloc(32, 0x5a).toString("base64");
        const wrapRes = await testServer.inject({
          method: "POST",
          url: `/api/v1/kms/keys/${key.id}/wrap-key`,
          headers: authHeaders(org.authToken),
          payload: { plaintext }
        });
        expect(wrapRes.statusCode, wrapRes.body).toBe(200);
        const { wrappedKey } = wrapRes.json<{ wrappedKey: string }>();

        const unwrapRes = await testServer.inject({
          method: "POST",
          url: `/api/v1/kms/keys/${key.id}/unwrap-key`,
          headers: authHeaders(org.authToken),
          payload: { wrappedKey }
        });
        expect(unwrapRes.statusCode, unwrapRes.body).toBe(200);
        expect(unwrapRes.json<{ plaintext: string }>().plaintext).toBe(plaintext);

        const tamperedWrap = Buffer.from(wrappedKey, "base64");
        tamperedWrap[tamperedWrap.length - 1] = (tamperedWrap[tamperedWrap.length - 1] + 1) % 256;
        const badUnwrapRes = await testServer.inject({
          method: "POST",
          url: `/api/v1/kms/keys/${key.id}/unwrap-key`,
          headers: authHeaders(org.authToken),
          payload: { wrappedKey: tamperedWrap.toString("base64") }
        });
        expect(badUnwrapRes.statusCode).toBe(400);

        const expectedMeta = { keyId: key.id, keyName: key.name, kemAlgorithm: algorithm };
        for (const eventType of [
          EventType.CMEK_ENCAPSULATE,
          EventType.CMEK_DECAPSULATE,
          EventType.CMEK_WRAP_KEY,
          EventType.CMEK_UNWRAP_KEY
        ]) {
          const matched = auditSpy.events(eventType);
          expect(matched.length).toBeGreaterThanOrEqual(1);
          expect(matched[0].event.metadata).toEqual(expectedMeta);
        }
      } finally {
        auditSpy.restore();
        restore();
      }
    }
  );

  test("keeps existing ML-KEM keys working after plan downgrade and enforces export/import/rotate/jwks/RBAC", async () => {
    const restore = overrideLicenseFeatures({ kmsPqc: true });
    let keyId = "";
    let exportedPrivateKey = "";
    try {
      const key = await createKmsKey({
        projectId,
        name: "downgrade-kem",
        keyUsage: KmsKeyUsage.ENCAPSULATE_DECAPSULATE,
        algorithm: KemAlgorithm.ML_KEM_768,
        authToken: org.authToken
      });
      keyId = key.id;

      const bulkExportRes = await testServer.inject({
        method: "POST",
        url: "/api/v1/kms/keys/bulk-export-private-keys",
        headers: authHeaders(org.authToken),
        payload: { keyIds: [keyId] }
      });
      expect(bulkExportRes.statusCode).toBe(200);
      const exported = bulkExportRes.json<{ keys: { privateKey: string; publicKey?: string }[] }>().keys[0];
      expect(exported.privateKey).toBeTruthy();
      expect(exported.publicKey).toBeTruthy();
      exportedPrivateKey = exported.privateKey;

      const bulkImportRes = await testServer.inject({
        method: "POST",
        url: "/api/v1/kms/keys/bulk-import",
        headers: authHeaders(org.authToken),
        payload: {
          projectId,
          keys: [
            {
              name: "reimported-kem",
              keyUsage: KmsKeyUsage.ENCAPSULATE_DECAPSULATE,
              algorithm: KemAlgorithm.ML_KEM_768,
              keyMaterial: exportedPrivateKey
            },
            {
              name: "mismatch-kem",
              keyUsage: KmsKeyUsage.ENCAPSULATE_DECAPSULATE,
              algorithm: KemAlgorithm.ML_KEM_512,
              keyMaterial: exportedPrivateKey
            },
            {
              name: "trailing-bytes-kem",
              keyUsage: KmsKeyUsage.ENCAPSULATE_DECAPSULATE,
              algorithm: KemAlgorithm.ML_KEM_768,
              keyMaterial: Buffer.concat([Buffer.from(exportedPrivateKey, "base64"), Buffer.from([0x00])]).toString(
                "base64"
              )
            }
          ]
        }
      });
      expect(bulkImportRes.statusCode).toBe(200);
      const importBody = bulkImportRes.json<{
        keys: { id: string; name: string }[];
        errors: { name: string; message: string }[];
      }>();
      expect(importBody.keys).toHaveLength(1);
      expect(importBody.errors).toHaveLength(2);
      expect(importBody.errors[0].message).toContain("does not match the declared algorithm");
      expect(importBody.errors[1].message).toContain("RFC 9935 PKCS#8 DER format");
    } finally {
      restore();
    }

    const encapAfterDowngrade = await testServer.inject({
      method: "POST",
      url: `/api/v1/kms/keys/${keyId}/encapsulate`,
      headers: authHeaders(org.authToken)
    });
    expect(encapAfterDowngrade.statusCode).toBe(200);
    const { ciphertext, sharedSecret } = encapAfterDowngrade.json<{ ciphertext: string; sharedSecret: string }>();

    const decapAfterDowngrade = await testServer.inject({
      method: "POST",
      url: `/api/v1/kms/keys/${keyId}/decapsulate`,
      headers: authHeaders(org.authToken),
      payload: { ciphertext }
    });
    expect(decapAfterDowngrade.statusCode).toBe(200);
    expect(decapAfterDowngrade.json<{ sharedSecret: string }>().sharedSecret).toBe(sharedSecret);

    const rotateRes = await testServer.inject({
      method: "POST",
      url: `/api/v1/kms/keys/${keyId}/rotate`,
      headers: authHeaders(org.authToken)
    });
    expect(rotateRes.statusCode).toBe(400);

    const jwksRes = await testServer.inject({
      method: "PATCH",
      url: `/api/v1/kms/keys/${keyId}`,
      headers: authHeaders(org.authToken),
      payload: { isPublicKeyPublished: true }
    });
    expect(jwksRes.statusCode).toBe(400);

    const operator = await createIdentityActor({ orgId: org.orgId, authToken: org.authToken });
    await addIdentityToProject({
      projectId,
      identityId: operator.identityId,
      role: ProjectMembershipRole.KmsCryptographicOperator,
      authToken: org.authToken
    });
    const opEncap = await testServer.inject({
      method: "POST",
      url: `/api/v1/kms/keys/${keyId}/encapsulate`,
      headers: authHeaders(operator.authToken)
    });
    expect(opEncap.statusCode).toBe(200);
    const opPub = await testServer.inject({
      method: "GET",
      url: `/api/v1/kms/keys/${keyId}/public-key`,
      headers: authHeaders(operator.authToken)
    });
    expect(opPub.statusCode).toBe(200);

    const viewer = await createIdentityActor({ orgId: org.orgId, authToken: org.authToken });
    await addIdentityToProject({
      projectId,
      identityId: viewer.identityId,
      role: ProjectMembershipRole.Viewer,
      authToken: org.authToken
    });
    const viewerEncap = await testServer.inject({
      method: "POST",
      url: `/api/v1/kms/keys/${keyId}/encapsulate`,
      headers: authHeaders(viewer.authToken)
    });
    expect(viewerEncap.statusCode).toBe(403);
    const viewerDecap = await testServer.inject({
      method: "POST",
      url: `/api/v1/kms/keys/${keyId}/decapsulate`,
      headers: authHeaders(viewer.authToken),
      payload: { ciphertext }
    });
    expect(viewerDecap.statusCode).toBe(403);
    const viewerWrap = await testServer.inject({
      method: "POST",
      url: `/api/v1/kms/keys/${keyId}/wrap-key`,
      headers: authHeaders(viewer.authToken),
      payload: { plaintext: Buffer.alloc(32, 1).toString("base64") }
    });
    expect(viewerWrap.statusCode).toBe(403);
    const viewerUnwrap = await testServer.inject({
      method: "POST",
      url: `/api/v1/kms/keys/${keyId}/unwrap-key`,
      headers: authHeaders(viewer.authToken),
      payload: { wrappedKey: Buffer.alloc(64, 1).toString("base64") }
    });
    expect(viewerUnwrap.statusCode).toBe(403);

    const restoreCustomRoles = overrideLicenseFeatures({ rbac: true });
    try {
      const createCustomRole = async (slug: string, action: "encapsulate" | "decapsulate") => {
        const res = await testServer.inject({
          method: "POST",
          url: `/api/v1/projects/${projectId}/roles`,
          headers: authHeaders(org.authToken),
          payload: {
            slug,
            name: slug,
            permissions: [{ action: [action], subject: "cmek" }]
          }
        });
        expect(res.statusCode, res.body).toBe(200);
        const actor = await createIdentityActor({ orgId: org.orgId, authToken: org.authToken });
        const attachRes = await testServer.inject({
          method: "POST",
          url: `/api/v1/projects/${projectId}/memberships/identities/${actor.identityId}`,
          headers: authHeaders(org.authToken),
          payload: { roles: [{ role: slug }] }
        });
        expect(attachRes.statusCode, attachRes.body).toBe(200);
        return actor;
      };

      const encapOnly = await createCustomRole("kem-encap-only", "encapsulate");
      const decapOnly = await createCustomRole("kem-decap-only", "decapsulate");

      const encapOnlyEncap = await testServer.inject({
        method: "POST",
        url: `/api/v1/kms/keys/${keyId}/encapsulate`,
        headers: authHeaders(encapOnly.authToken)
      });
      expect(encapOnlyEncap.statusCode).toBe(200);
      const encapOnlyWrap = await testServer.inject({
        method: "POST",
        url: `/api/v1/kms/keys/${keyId}/wrap-key`,
        headers: authHeaders(encapOnly.authToken),
        payload: { plaintext: Buffer.alloc(32, 0x33).toString("base64") }
      });
      expect(encapOnlyWrap.statusCode).toBe(200);
      const { wrappedKey: encapOnlyWrapped } = encapOnlyWrap.json<{ wrappedKey: string }>();
      const encapOnlyPub = await testServer.inject({
        method: "GET",
        url: `/api/v1/kms/keys/${keyId}/public-key`,
        headers: authHeaders(encapOnly.authToken)
      });
      expect(encapOnlyPub.statusCode).toBe(200);
      const encapOnlyDecap = await testServer.inject({
        method: "POST",
        url: `/api/v1/kms/keys/${keyId}/decapsulate`,
        headers: authHeaders(encapOnly.authToken),
        payload: { ciphertext }
      });
      expect(encapOnlyDecap.statusCode).toBe(403);
      const encapOnlyUnwrap = await testServer.inject({
        method: "POST",
        url: `/api/v1/kms/keys/${keyId}/unwrap-key`,
        headers: authHeaders(encapOnly.authToken),
        payload: { wrappedKey: encapOnlyWrapped }
      });
      expect(encapOnlyUnwrap.statusCode).toBe(403);

      const decapOnlyDecap = await testServer.inject({
        method: "POST",
        url: `/api/v1/kms/keys/${keyId}/decapsulate`,
        headers: authHeaders(decapOnly.authToken),
        payload: { ciphertext }
      });
      expect(decapOnlyDecap.statusCode).toBe(200);
      const decapOnlyUnwrap = await testServer.inject({
        method: "POST",
        url: `/api/v1/kms/keys/${keyId}/unwrap-key`,
        headers: authHeaders(decapOnly.authToken),
        payload: { wrappedKey: encapOnlyWrapped }
      });
      expect(decapOnlyUnwrap.statusCode).toBe(200);
      const decapOnlyPub = await testServer.inject({
        method: "GET",
        url: `/api/v1/kms/keys/${keyId}/public-key`,
        headers: authHeaders(decapOnly.authToken)
      });
      expect(decapOnlyPub.statusCode).toBe(200);
      const decapOnlyEncap = await testServer.inject({
        method: "POST",
        url: `/api/v1/kms/keys/${keyId}/encapsulate`,
        headers: authHeaders(decapOnly.authToken)
      });
      expect(decapOnlyEncap.statusCode).toBe(403);
      const decapOnlyWrap = await testServer.inject({
        method: "POST",
        url: `/api/v1/kms/keys/${keyId}/wrap-key`,
        headers: authHeaders(decapOnly.authToken),
        payload: { plaintext: Buffer.alloc(32, 0x33).toString("base64") }
      });
      expect(decapOnlyWrap.statusCode).toBe(403);
    } finally {
      restoreCustomRoles();
    }

    await updateKmsKey({ keyId, body: { isDisabled: true }, authToken: org.authToken });
    const outsider = await createIdentityActor({ orgId: org.orgId, authToken: org.authToken });
    const outsiderDisabled = await testServer.inject({
      method: "POST",
      url: `/api/v1/kms/keys/${keyId}/encapsulate`,
      headers: authHeaders(outsider.authToken)
    });
    expect(outsiderDisabled.statusCode).toBe(403);
    const outsiderDisabledPub = await testServer.inject({
      method: "GET",
      url: `/api/v1/kms/keys/${keyId}/public-key`,
      headers: authHeaders(outsider.authToken)
    });
    expect(outsiderDisabledPub.statusCode).toBe(403);

    const disabledEncap = await testServer.inject({
      method: "POST",
      url: `/api/v1/kms/keys/${keyId}/encapsulate`,
      headers: authHeaders(org.authToken)
    });
    expect(disabledEncap.statusCode).toBe(400);

    await deleteKmsKey({ keyId, authToken: org.authToken });
  });
});
