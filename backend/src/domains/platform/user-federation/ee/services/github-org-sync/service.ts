import { OrganizationActionScope, TGithubOrgSyncConfigs } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { KmsDataKey, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { PlanFeature, TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  OrgPermissionActions,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";

import { GithubOrgSyncConfig } from "../../models/github-org-sync-config";
import { TGithubClient, TGithubOrgSyncConfigStore } from "../dependencies";

export type TGithubOrgSyncConfigInput = {
  githubOrgName: string;
  githubOrgAccessToken?: string;
  isActive: boolean;
};

export type TGithubOrgSyncService = {
  getConfig(actor: TActorContext): Promise<TGithubOrgSyncConfigs>;
  // Checks the token (or, without one, what GitHub shows anyone) can read the organization before saving.
  createConfig(input: { actor: TActorContext } & TGithubOrgSyncConfigInput): Promise<TGithubOrgSyncConfigs>;
  // An empty name or token keeps the stored one. A new name or token is checked against GitHub before saving.
  updateConfig(input: { actor: TActorContext } & Partial<TGithubOrgSyncConfigInput>): Promise<TGithubOrgSyncConfigs>;
  deleteConfig(actor: TActorContext): Promise<TGithubOrgSyncConfigs>;
};

// An update or delete writes from what it read, so it reads the primary, not a replica that may lag the last write.
const PRIMARY = { readFrom: ReadFrom.Primary };

const configMissing = (orgId: string) => `Organization ${orgId} GitHub organization sync config missing.`;

export class GithubOrgSyncService implements TGithubOrgSyncService {
  constructor(
    private readonly githubOrgSyncConfigStore: TGithubOrgSyncConfigStore,
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly licenseService: TLicenseService,
    private readonly kmsDataKeyService: Pick<TKmsDataKeyService, "createCipherPairWithDataKey">,
    private readonly githubClient: Pick<TGithubClient, "assertOrganizationReadable">
  ) {}

  async getConfig(actor: TActorContext): Promise<TGithubOrgSyncConfigs> {
    const orgId = actor.org.id;
    await this.assertAllowed(actor, OrgPermissionActions.Read);

    const config = await this.githubOrgSyncConfigStore.findByOrgId(orgId);
    if (!config) throw new EntityNotFoundError({ message: configMissing(orgId) });
    return config.toJSON();
  }

  async createConfig({
    actor,
    githubOrgName,
    githubOrgAccessToken,
    isActive
  }: { actor: TActorContext } & TGithubOrgSyncConfigInput): Promise<TGithubOrgSyncConfigs> {
    const orgId = actor.org.id;
    await this.assertAllowed(actor, OrgPermissionActions.Create);
    await this.assertInPlan(
      orgId,
      "Failed to create github organization team sync due to plan restriction. Upgrade plan to create github organization sync."
    );

    if (await this.githubOrgSyncConfigStore.findByOrgId(orgId, PRIMARY)) {
      throw new RuleViolationError({ message: `Organization ${orgId} already has GitHub Organization sync config.` });
    }
    await this.githubClient.assertOrganizationReadable({
      accessToken: githubOrgAccessToken,
      organizationName: githubOrgName
    });

    const config = await this.githubOrgSyncConfigStore.insert(
      GithubOrgSyncConfig.create({
        orgId,
        githubOrgName,
        isActive,
        encryptedGithubOrgAccessToken: githubOrgAccessToken ? await this.encrypt(orgId, githubOrgAccessToken) : null
      })
    );
    return config.toJSON();
  }

  async updateConfig({
    actor,
    githubOrgName,
    githubOrgAccessToken,
    isActive
  }: { actor: TActorContext } & Partial<TGithubOrgSyncConfigInput>): Promise<TGithubOrgSyncConfigs> {
    const orgId = actor.org.id;
    await this.assertAllowed(actor, OrgPermissionActions.Edit);
    await this.assertInPlan(
      orgId,
      "Failed to update github organization team sync due to plan restriction. Upgrade plan to update github organization sync."
    );

    const config = await this.githubOrgSyncConfigStore.findByOrgId(orgId, PRIMARY);
    if (!config) throw new RuleViolationError({ message: configMissing(orgId) });

    const { mustVerifyAccess } = config.reconfigure({
      githubOrgName,
      isActive,
      encryptedGithubOrgAccessToken: githubOrgAccessToken ? await this.encrypt(orgId, githubOrgAccessToken) : null
    });
    if (mustVerifyAccess) {
      await this.githubClient.assertOrganizationReadable({
        accessToken: githubOrgAccessToken || (await this.decryptAccessToken(config)),
        organizationName: config.githubOrgName
      });
    }

    const saved = await this.githubOrgSyncConfigStore.saveConfiguration(config);
    if (!saved) throw new RuleViolationError({ message: configMissing(orgId) });
    return saved.toJSON();
  }

  async deleteConfig(actor: TActorContext): Promise<TGithubOrgSyncConfigs> {
    const orgId = actor.org.id;
    await this.assertAllowed(actor, OrgPermissionActions.Delete);
    await this.assertInPlan(
      orgId,
      "Failed to delete github organization team sync due to plan restriction. Upgrade plan to delete github organization sync."
    );

    const config = await this.githubOrgSyncConfigStore.findByOrgId(orgId, PRIMARY);
    if (!config) throw new RuleViolationError({ message: configMissing(orgId) });
    const deleted = await this.githubOrgSyncConfigStore.delete(config.id);
    if (!deleted) throw new RuleViolationError({ message: configMissing(orgId) });
    return deleted.toJSON();
  }

  private async assertAllowed(actor: TActorContext, action: OrgPermissionActions): Promise<void> {
    const permission = await this.orgPermissionService.getOrgPermission({
      actor,
      orgId: actor.org.id,
      scope: OrganizationActionScope.ParentOrganization
    });
    permission.assert({ action, subject: OrgPermissionSubjects.GithubOrgSync });
  }

  private async assertInPlan(orgId: string, message: string): Promise<void> {
    const plan = await this.licenseService.getPlan(orgId);
    if (!plan.has(PlanFeature.GithubOrgSync)) throw new RuleViolationError({ message });
  }

  private async encrypt(orgId: string, value: string): Promise<Buffer> {
    const { encryptor } = await this.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId
    });
    return encryptor({ plainText: Buffer.from(value) }).cipherTextBlob;
  }

  private async decryptAccessToken(config: GithubOrgSyncConfig): Promise<string | null> {
    const cipherTextBlob = config.encryptedAccessToken;
    if (!cipherTextBlob) return null;
    const { decryptor } = await this.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId: config.orgId
    });
    return decryptor({ cipherTextBlob }).toString();
  }
}
