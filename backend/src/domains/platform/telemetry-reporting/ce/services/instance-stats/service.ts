import type { TCertManagerInstanceCountService } from "@app/domains/certificates/cert-manager/ce/module";
import type { TCodeSigningInstanceCountService } from "@app/domains/certificates/code-signing/ce/module";
import type { TKmsInstanceCountService } from "@app/domains/kms/kms/ce/module";
import { ReadFrom } from "@app/domains/lib/data-access";
import type { TAccessControlInstanceCountService } from "@app/domains/platform/access-control/ce/module";
import type { TAppConnectionsInstanceCountService } from "@app/domains/platform/app-connections/ce/module";
import type { TApprovalsInstanceCountService } from "@app/domains/platform/approvals/ce/module";
import type { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import type { TMachineIdentitiesInstanceCountService } from "@app/domains/platform/machine-identities/ce/module";
import type { TOrganizationsService } from "@app/domains/platform/organizations/ce/module";
import type { TProjectsInstanceCountService } from "@app/domains/platform/projects/ce/module";
import type { TSecretActivityService, TTelemetryService } from "@app/domains/platform/telemetry-core/ce/module";
import type { TUserAccountsInstanceCountService } from "@app/domains/platform/user-accounts/ce/module";
import type { TSecretsInstanceCountService } from "@app/domains/secrets-manager/secrets/ce/module";

import { InstanceStats } from "../../models/instance-stats";
import type {
  TAgentVaultInstanceCountService,
  TAuditLogStorageInstanceCountService,
  TGatewayInstanceCountService,
  TPamInstanceCountService,
  TUserFederationInstanceCountService
} from "../dependencies";

const PRIMARY = { readFrom: ReadFrom.Primary };

// One per domain: each counts its own rows.
export type TInstanceCountServices = {
  userAccounts: TUserAccountsInstanceCountService;
  machineIdentities: TMachineIdentitiesInstanceCountService;
  accessControl: TAccessControlInstanceCountService;
  projects: TProjectsInstanceCountService;
  userFederation: TUserFederationInstanceCountService;
  auditLogStorage: TAuditLogStorageInstanceCountService;
  appConnections: TAppConnectionsInstanceCountService;
  approvals: TApprovalsInstanceCountService;
  gateway: TGatewayInstanceCountService;
  secrets: TSecretsInstanceCountService;
  certManager: TCertManagerInstanceCountService;
  codeSigning: TCodeSigningInstanceCountService;
  kms: TKmsInstanceCountService;
  pam: TPamInstanceCountService;
  agentVault: TAgentVaultInstanceCountService;
};

export type TInstanceStatsService = {
  // Sends what the instance holds and the secret activity since the last report, then starts counting activity anew.
  report(): Promise<void>;
};

export class InstanceStatsService implements TInstanceStatsService {
  constructor(
    private readonly counts: TInstanceCountServices,
    private readonly organizationsService: TOrganizationsService,
    private readonly instanceConfigService: TInstanceConfigService,
    private readonly secretActivityService: TSecretActivityService,
    private readonly telemetryService: TTelemetryService,
    private readonly infisicalVersion: string | undefined
  ) {}

  async report(): Promise<void> {
    const { instanceId } = await this.instanceConfigService.getSettings();
    const stats = await this.collect();
    this.telemetryService.recordInstanceStats({ instanceId, stats: stats.toEventProperties() });
    await this.secretActivityService.reset();
  }

  private async collect(): Promise<InstanceStats> {
    const [organizations, userAccounts, machineIdentities, accessControl, projects, userFederation] = await Promise.all(
      [
        this.organizationsService.listAllOrgNames(PRIMARY),
        this.counts.userAccounts.getInstanceCounts(PRIMARY),
        this.counts.machineIdentities.getInstanceCounts(PRIMARY),
        this.counts.accessControl.getInstanceCounts(PRIMARY),
        this.counts.projects.getInstanceCounts(PRIMARY),
        this.counts.userFederation.getInstanceCounts(PRIMARY)
      ]
    );
    const [auditLogStorage, appConnections, approvals, gateway, secrets] = await Promise.all([
      this.counts.auditLogStorage.getInstanceCounts(PRIMARY),
      this.counts.appConnections.getInstanceCounts(PRIMARY),
      this.counts.approvals.getInstanceCounts(PRIMARY),
      this.counts.gateway.getInstanceCounts(PRIMARY),
      this.counts.secrets.getInstanceCounts(PRIMARY)
    ]);
    const [certManager, codeSigning, kms, pam, agentVault] = await Promise.all([
      this.counts.certManager.getInstanceCounts(PRIMARY),
      this.counts.codeSigning.getInstanceCounts(PRIMARY),
      this.counts.kms.getInstanceCounts(PRIMARY),
      this.counts.pam.getInstanceCounts(PRIMARY),
      this.counts.agentVault.getInstanceCounts(PRIMARY)
    ]);

    const { authMethods, authMethodBreakdown, identities } = machineIdentities;
    const { acceptedUsersByOrg, ...roleAndGroupCounts } = accessControl;
    const { projectsByOrg, ...projectCounts } = projects;
    return InstanceStats.create({
      counts: {
        ...userAccounts,
        identities,
        identityAuthMethods: authMethods,
        identityAuthMethodBreakdown: authMethodBreakdown,
        ...roleAndGroupCounts,
        ...projectCounts,
        ...userFederation,
        ...auditLogStorage,
        ...appConnections,
        ...approvals,
        ...gateway,
        ...secrets,
        ...certManager,
        ...codeSigning,
        ...kms,
        ...pam,
        ...agentVault,
        ...(await this.secretActivityService.getTotals())
      },
      organizations,
      acceptedUsersByOrg,
      projectsByOrg,
      infisicalVersion: this.infisicalVersion
    });
  }
}
