import type { TActorContext } from "@app/domains/lib/actor-context";
import type { TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  ProjectPermissionSecretScanningConfigActions,
  ProjectPermissionSub
} from "@app/domains/platform/projects/ce/module";

import { ScanConfig, type TScanConfigRecord, type TScanConfigView } from "../../models/scan-config";
import type { TScanConfigStore, TScannerClient, TSecretScanningPermissionService } from "../dependencies";
import { assertSecretScanningOnPlan } from "../helpers/assert-secret-scanning-on-plan";

export type TScanConfigService = {
  getConfig(input: { actor: TActorContext; projectId: string }): Promise<TScanConfigView>;
  // Refuses content the scanner can't parse.
  saveConfig(input: { actor: TActorContext; projectId: string; content: string | null }): Promise<TScanConfigRecord>;
};

export class ScanConfigService implements TScanConfigService {
  constructor(
    private readonly scanConfigStore: TScanConfigStore,
    private readonly scannerClient: Pick<TScannerClient, "isConfigValid">,
    private readonly permissionService: TSecretScanningPermissionService,
    private readonly licenseService: Pick<TLicenseService, "getPlan">
  ) {}

  async getConfig({ actor, projectId }: { actor: TActorContext; projectId: string }): Promise<TScanConfigView> {
    await this.authorize(actor, projectId, ProjectPermissionSecretScanningConfigActions.Read);

    const config = await this.scanConfigStore.findByProjectId(projectId);
    return config?.toJSON() ?? ScanConfig.defaultFor(projectId);
  }

  async saveConfig({
    actor,
    projectId,
    content
  }: {
    actor: TActorContext;
    projectId: string;
    content: string | null;
  }): Promise<TScanConfigRecord> {
    await this.authorize(actor, projectId, ProjectPermissionSecretScanningConfigActions.Update);

    const config = ScanConfig.create({ projectId, content });
    if (config.customContent && !(await this.scannerClient.isConfigValid(config.customContent))) {
      throw ScanConfig.unparsable();
    }

    return (await this.scanConfigStore.save(config)).toJSON();
  }

  private async authorize(
    actor: TActorContext,
    projectId: string,
    action: ProjectPermissionSecretScanningConfigActions
  ): Promise<void> {
    await assertSecretScanningOnPlan(this.licenseService, {
      orgId: actor.org.id,
      attempt: "access Secret Scanning Configuration"
    });

    const permission = await this.permissionService.getSecretScanningPermission({ actor, projectId });
    permission.assert({ action, subject: ProjectPermissionSub.SecretScanningConfigs });
  }
}
