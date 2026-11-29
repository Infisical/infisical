import { TActorContext } from "@app/domains/lib/actor-context";
import { RuleViolationError } from "@app/domains/lib/errors";
import { KmsType, TKmsDataKeyService, TKmsKeyService } from "@app/domains/platform/kms-core/ce/module";
import { PlanFeature, TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  ProjectPermissionActions,
  ProjectPermissionSub,
  TProjectPermissionService
} from "@app/domains/platform/projects/ce/module";

export type TProjectKmsKeyView = { id: string; name: string; isExternal: boolean };

export type TProjectKmsChoice = { type: KmsType.Internal } | { type: KmsType.External; kmsId: string };

type TProjectInput = { actor: TActorContext; projectId: string };

export type TProjectEncryptionService = {
  getKmsKey(input: TProjectInput): Promise<{ secretManagerKmsKey: TProjectKmsKeyView }>;
  updateKmsKey(input: TProjectInput & { kms: TProjectKmsChoice }): Promise<{ secretManagerKmsKey: TProjectKmsKeyView }>;
  getKmsBackup(input: TProjectInput): Promise<{ secretManager: string }>;
  loadKmsBackup(input: TProjectInput & { backup: string }): Promise<{ secretManagerKmsKey: TProjectKmsKeyView }>;
};

// The key that encrypts a project's secrets, and its backup. Backups need External KMS on the plan, because a backup
// only matters once the key can live outside Infisical.
export class ProjectEncryptionService implements TProjectEncryptionService {
  constructor(
    private readonly projectPermissionService: TProjectPermissionService,
    private readonly licenseService: TLicenseService,
    private readonly kmsDataKeyService: TKmsDataKeyService,
    private readonly kmsKeyService: TKmsKeyService
  ) {}

  async getKmsKey({ actor, projectId }: TProjectInput): Promise<{ secretManagerKmsKey: TProjectKmsKeyView }> {
    await this.projectPermissionService.getProjectPermission({ actor, projectId });
    const kmsKeyId = await this.kmsDataKeyService.getProjectSecretManagerKmsKeyId(projectId);
    const { id, name, isExternal } = await this.kmsKeyService.getKmsById(kmsKeyId);
    return { secretManagerKmsKey: { id, name, isExternal } };
  }

  async updateKmsKey({
    actor,
    projectId,
    kms
  }: TProjectInput & { kms: TProjectKmsChoice }): Promise<{ secretManagerKmsKey: TProjectKmsKeyView }> {
    await this.assertCanEditKms(actor, projectId);
    const secretManagerKmsKey = await this.kmsDataKeyService.updateProjectSecretManagerKmsKey({ projectId, kms });
    return { secretManagerKmsKey };
  }

  async getKmsBackup({ actor, projectId }: TProjectInput): Promise<{ secretManager: string }> {
    await this.assertCanEditKms(actor, projectId);
    await this.assertPlanHasExternalKms(
      actor,
      "Failed to get KMS backup due to plan restriction. Upgrade to the enterprise plan."
    );
    return this.kmsDataKeyService.getProjectKeyBackup(projectId);
  }

  async loadKmsBackup({
    actor,
    projectId,
    backup
  }: TProjectInput & { backup: string }): Promise<{ secretManagerKmsKey: TProjectKmsKeyView }> {
    await this.assertCanEditKms(actor, projectId);
    await this.assertPlanHasExternalKms(
      actor,
      "Failed to load KMS backup due to plan restriction. Upgrade to the enterprise plan."
    );
    return this.kmsDataKeyService.loadProjectKeyBackup(projectId, backup);
  }

  private async assertCanEditKms(actor: TActorContext, projectId: string): Promise<void> {
    const permission = await this.projectPermissionService.getProjectPermission({ actor, projectId });
    permission.assert({ action: ProjectPermissionActions.Edit, subject: ProjectPermissionSub.Kms });
  }

  private async assertPlanHasExternalKms(actor: TActorContext, message: string): Promise<void> {
    const plan = await this.licenseService.getPlan(actor.org.id);
    if (!plan.has(PlanFeature.ExternalKms)) throw new RuleViolationError({ message });
  }
}
