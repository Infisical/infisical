import { OrgMembershipRole, ProjectMembershipRole } from "@app/db/schemas";
import { seedData1 } from "@app/db/seed-data";

import { addIdentityToProject, createIdentityActor } from "../../testUtils/identities";
import { overrideLicenseFeatures } from "../../testUtils/license";
import { createSecretV2, getSecretByNameV2 } from "../../testUtils/secrets";

const headers = () => ({ authorization: `Bearer ${jwtAuthToken}` });

const createProject = async (projectName: string): Promise<string> => {
  const res = await testServer.inject({
    method: "POST",
    url: "/api/v1/projects",
    headers: headers(),
    body: { projectName }
  });
  expect(res.statusCode, res.body).toBe(200);
  return res.json().project.id as string;
};

const getKmsKey = (projectId: string, authToken = jwtAuthToken) =>
  testServer.inject({
    method: "GET",
    url: `/api/v1/projects/${projectId}/kms`,
    headers: { authorization: `Bearer ${authToken}` }
  });

const getBackup = (projectId: string, authToken = jwtAuthToken) =>
  testServer.inject({
    method: "GET",
    url: `/api/v1/projects/${projectId}/kms/backup`,
    headers: { authorization: `Bearer ${authToken}` }
  });

const loadBackup = (projectId: string, backup: string) =>
  testServer.inject({
    method: "POST",
    url: `/api/v1/projects/${projectId}/kms/backup`,
    headers: headers(),
    body: { backup }
  });

describe("Project KMS key and backup", async () => {
  test("should report a new project's secret manager key as Infisical's own", async () => {
    // Setup
    const projectId = await createProject("e2e-kms-read");

    // Action
    const res = await getKmsKey(projectId);

    // Assert
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().secretManagerKmsKey).toEqual(
      expect.objectContaining({ id: expect.any(String), name: expect.any(String), isExternal: false })
    );
  });

  test("should keep the project on Infisical's key when it is switched to the internal KMS", async () => {
    // Setup
    const projectId = await createProject("e2e-kms-internal");
    const before = (await getKmsKey(projectId)).json().secretManagerKmsKey;

    // Action
    const res = await testServer.inject({
      method: "PATCH",
      url: `/api/v1/projects/${projectId}/kms`,
      headers: headers(),
      body: { kms: { type: "internal" } }
    });

    // Assert
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().secretManagerKmsKey.isExternal).toBe(false);
    expect((await getKmsKey(projectId)).json().secretManagerKmsKey.isExternal).toBe(before.isExternal);
  });

  test("should refuse the backup on a plan without external KMS", async () => {
    // Setup
    const projectId = await createProject("e2e-kms-backup-plan");
    const restoreLicense = overrideLicenseFeatures({ externalKms: false });

    try {
      // Action
      const getRes = await getBackup(projectId);
      const loadRes = await loadBackup(projectId, "anything");

      // Assert
      expect(getRes.statusCode).toBe(400);
      expect(getRes.json().message).toBe(
        "Failed to get KMS backup due to plan restriction. Upgrade to the enterprise plan."
      );
      expect(loadRes.statusCode).toBe(400);
      expect(loadRes.json().message).toBe(
        "Failed to load KMS backup due to plan restriction. Upgrade to the enterprise plan."
      );
    } finally {
      restoreLicense();
    }
  });

  test("should load a project's own backup onto a new key that still decrypts the project's secrets", async () => {
    // Setup
    const projectId = await createProject("e2e-kms-backup-roundtrip");
    const restoreLicense = overrideLicenseFeatures({ externalKms: true });

    try {
      await createSecretV2({
        workspaceId: projectId,
        environmentSlug: "dev",
        secretPath: "/",
        key: "E2E_KMS_BACKUP_PROBE",
        value: "kept",
        authToken: jwtAuthToken
      });
      const before = (await getKmsKey(projectId)).json().secretManagerKmsKey;
      const backupRes = await getBackup(projectId);
      expect(backupRes.statusCode, backupRes.body).toBe(200);
      const { secretManager } = backupRes.json();

      // Action
      const loadRes = await loadBackup(projectId, secretManager);

      // Assert
      expect(loadRes.statusCode, loadRes.body).toBe(200);
      const loaded = loadRes.json().secretManagerKmsKey;
      expect(loaded).toEqual(expect.objectContaining({ isExternal: false }));
      expect(loaded.id).not.toBe(before.id);
      expect((await getKmsKey(projectId)).json().secretManagerKmsKey.id).toBe(loaded.id);
      const secret = await getSecretByNameV2({
        workspaceId: projectId,
        environmentSlug: "dev",
        secretPath: "/",
        key: "E2E_KMS_BACKUP_PROBE",
        authToken: jwtAuthToken
      });
      expect(secret.secretValue).toBe("kept");
    } finally {
      restoreLicense();
    }
  });

  test("should refuse a backup that is not one", async () => {
    // Setup
    const projectId = await createProject("e2e-kms-backup-garbage");
    const restoreLicense = overrideLicenseFeatures({ externalKms: true });

    try {
      // Action
      const res = await loadBackup(projectId, "not-a-backup");

      // Assert
      expect(res.statusCode).toBeGreaterThanOrEqual(400);
      expect(res.statusCode).toBeLessThan(500);
    } finally {
      restoreLicense();
    }
  });

  test("should refuse a machine identity both the key and the backup, which take a user session", async () => {
    // Setup
    const projectId = await createProject("e2e-kms-identity");
    const identity = await createIdentityActor({
      orgId: seedData1.organization.id,
      authToken: jwtAuthToken,
      role: OrgMembershipRole.Member
    });
    await addIdentityToProject({
      projectId,
      identityId: identity.identityId,
      role: ProjectMembershipRole.Admin,
      authToken: jwtAuthToken
    });

    // Action
    const keyRes = await getKmsKey(projectId, identity.authToken);
    const backupRes = await getBackup(projectId, identity.authToken);

    // Assert
    expect(keyRes.statusCode).toBe(403);
    expect(backupRes.statusCode).toBe(403);
  });
});
