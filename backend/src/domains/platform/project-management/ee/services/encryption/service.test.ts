import { randomUUID } from "node:crypto";

import { describe, expect, test } from "vitest";

import { AccessScope, ProjectMembershipRole } from "@app/db/schemas";
import { PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { KmsType, TKmsDataKeyService, TKmsKeyService } from "@app/domains/platform/kms-core/ce/module";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import {
  actorContext,
  actorOrg,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { buildProjects } from "@app/domains/platform/projects/ce/testing/build-projects";

import { ProjectEncryptionService } from "./service";

const INTERNAL_KEY = { id: "kms-internal", name: "internal", isExternal: false, orgId: "org" };
const EXTERNAL_KEY = { id: "kms-external", name: "aws", isExternal: true, orgId: "org" };

// Records what reached KMS Core, so a refused call can be shown to have changed nothing.
class RecordingKms {
  currentKeyId = INTERNAL_KEY.id;

  calls: string[] = [];

  dataKey = {
    getProjectSecretManagerKmsKeyId: async () => this.currentKeyId,
    updateProjectSecretManagerKmsKey: async ({ kms }: { kms: { type: KmsType } }) => {
      this.calls.push(`update:${kms.type}`);
      this.currentKeyId = kms.type === KmsType.External ? EXTERNAL_KEY.id : INTERNAL_KEY.id;
      return kms.type === KmsType.External ? EXTERNAL_KEY : INTERNAL_KEY;
    },
    getProjectKeyBackup: async () => {
      this.calls.push("backup:get");
      return { secretManager: "backup-blob" };
    },
    loadProjectKeyBackup: async () => {
      this.calls.push("backup:load");
      return { secretManagerKmsKey: INTERNAL_KEY };
    }
  } as unknown as TKmsDataKeyService;

  key = {
    getKmsById: async (id: string) => (id === EXTERNAL_KEY.id ? EXTERNAL_KEY : INTERNAL_KEY)
  } as unknown as TKmsKeyService;
}

const arrange = async ({ role = ProjectMembershipRole.Admin, externalKms = true } = {}) => {
  const projects = buildProjects();
  const org = actorOrg();
  const project = projects.projectStore.add({ orgId: org.id });
  const userId = randomUUID();
  await projects.seed.membership({
    scope: AccessScope.Project,
    orgId: org.id,
    projectId: project.id,
    actor: { userId },
    roles: [{ role }]
  });
  const licenseService = new FakeLicenseService().setPlan(org.id, { externalKms });
  const kms = new RecordingKms();
  const service = new ProjectEncryptionService(projects.projectPermissionService, licenseService, kms.dataKey, kms.key);
  const actor = actorContext({ principal: userPrincipal({ id: userId }), org });
  const stranger = actorContext({ principal: userPrincipal({ id: randomUUID() }), org });
  return { service, kms, actor, stranger, projectId: project.id };
};

describe("ProjectEncryptionService", () => {
  test("should show any project member the key that encrypts the project's secrets", async () => {
    // Setup
    const { service, actor, projectId } = await arrange({ role: ProjectMembershipRole.Viewer });

    // Action
    const result = await service.getKmsKey({ actor, projectId });

    // Assert
    expect(result).toEqual({ secretManagerKmsKey: { id: "kms-internal", name: "internal", isExternal: false } });
  });

  test("should refuse someone outside the project the key", async () => {
    // Setup
    const { service, stranger, projectId } = await arrange();

    // Action
    const result = service.getKmsKey({ actor: stranger, projectId });

    // Assert
    await expect(result).rejects.toThrow(PermissionDeniedError);
  });

  test("should switch the project to an external key for an admin", async () => {
    // Setup
    const { service, actor, projectId, kms } = await arrange();

    // Action
    const result = await service.updateKmsKey({
      actor,
      projectId,
      kms: { type: KmsType.External, kmsId: EXTERNAL_KEY.id }
    });

    // Assert
    expect(result.secretManagerKmsKey.isExternal).toBe(true);
    expect((await service.getKmsKey({ actor, projectId })).secretManagerKmsKey.id).toBe(EXTERNAL_KEY.id);
    expect(kms.calls).toEqual(["update:external"]);
  });

  test("should keep the project on Infisical's own key when an admin switches it to the internal KMS", async () => {
    // Setup
    const { service, actor, projectId, kms } = await arrange();

    // Action
    const result = await service.updateKmsKey({ actor, projectId, kms: { type: KmsType.Internal } });

    // Assert
    expect(result.secretManagerKmsKey.isExternal).toBe(false);
    expect((await service.getKmsKey({ actor, projectId })).secretManagerKmsKey.id).toBe(INTERNAL_KEY.id);
    expect(kms.calls).toEqual(["update:internal"]);
  });

  test("should refuse a member without KMS edit rights a key change, and leave the key as it was", async () => {
    // Setup
    const { service, actor, projectId, kms } = await arrange({ role: ProjectMembershipRole.Viewer });

    // Action
    const result = service.updateKmsKey({ actor, projectId, kms: { type: KmsType.External, kmsId: EXTERNAL_KEY.id } });

    // Assert
    await expect(result).rejects.toThrow(PermissionDeniedError);
    expect(kms.calls).toEqual([]);
  });

  test("should hand an admin the key backup when the plan has External KMS", async () => {
    // Setup
    const { service, actor, projectId } = await arrange();

    // Action
    const result = await service.getKmsBackup({ actor, projectId });

    // Assert
    expect(result).toEqual({ secretManager: "backup-blob" });
  });

  test("should refuse the backup without External KMS on the plan, with the plan message", async () => {
    // Setup
    const { service, actor, projectId, kms } = await arrange({ externalKms: false });

    // Action
    const getting = service.getKmsBackup({ actor, projectId });
    const loading = service.loadKmsBackup({ actor, projectId, backup: "backup-blob" });

    // Assert
    await expect(getting).rejects.toThrow(
      new RuleViolationError({
        message: "Failed to get KMS backup due to plan restriction. Upgrade to the enterprise plan."
      })
    );
    await expect(loading).rejects.toThrow(
      new RuleViolationError({
        message: "Failed to load KMS backup due to plan restriction. Upgrade to the enterprise plan."
      })
    );
    expect(kms.calls).toEqual([]);
  });

  test("should check the member's rights before the plan, so a viewer on a free plan sees the permission refusal", async () => {
    // Setup
    const { service, actor, projectId } = await arrange({ role: ProjectMembershipRole.Viewer, externalKms: false });

    // Action
    const result = service.loadKmsBackup({ actor, projectId, backup: "backup-blob" });

    // Assert
    await expect(result).rejects.toThrow(PermissionDeniedError);
  });

  test("should load a backup for an admin on a plan with External KMS", async () => {
    // Setup
    const { service, actor, projectId, kms } = await arrange();

    // Action
    const result = await service.loadKmsBackup({ actor, projectId, backup: "backup-blob" });

    // Assert
    expect(result.secretManagerKmsKey.id).toBe(INTERNAL_KEY.id);
    expect(kms.calls).toEqual(["backup:load"]);
  });
});
