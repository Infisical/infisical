import { FakeCertManagerInstanceCountService } from "@app/domains/certificates/cert-manager/ce/testing/fake-cert-manager-instance-count-service";
import { FakeCodeSigningInstanceCountService } from "@app/domains/certificates/code-signing/ce/testing/fake-code-signing-instance-count-service";
import { FakeKmsInstanceCountService } from "@app/domains/kms/kms/ce/testing/fake-kms-instance-count-service";
import type { TReadOptions } from "@app/domains/lib/data-access";
import type { TDomainCron } from "@app/domains/lib/jobs";
import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { FakeAccessControlInstanceCountService } from "@app/domains/platform/access-control/ce/testing/fake-access-control-instance-count-service";
import { FakeAppConnectionsInstanceCountService } from "@app/domains/platform/app-connections/ce/testing/fake-app-connections-instance-count-service";
import { FakeApprovalsInstanceCountService } from "@app/domains/platform/approvals/ce/testing/fake-approvals-instance-count-service";
import { FakeInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/testing/fake-instance-config-service";
import { FakeMachineIdentitiesInstanceCountService } from "@app/domains/platform/machine-identities/ce/testing/fake-machine-identities-instance-count-service";
import { FakeOrganizationsService } from "@app/domains/platform/organizations/ce/testing/fake-organizations-service";
import { FakeProjectsInstanceCountService } from "@app/domains/platform/projects/ce/testing/fake-projects-instance-count-service";
import { buildTelemetryCore } from "@app/domains/platform/telemetry-core/ce/testing/build-telemetry-core";
import { FakeProductAnalyticsClientFactory } from "@app/domains/platform/telemetry-core/ce/testing/fake-product-analytics-client-factory";
import { FakeUserAccountsInstanceCountService } from "@app/domains/platform/user-accounts/ce/testing/fake-user-accounts-instance-count-service";
import { FakeSecretsInstanceCountService } from "@app/domains/secrets-manager/secrets/ce/testing/fake-secrets-instance-count-service";

import { TelemetryReportingModule, type TTelemetryReportingDeps } from "../module";

class StubCountService<TCounts> {
  lastOptions: TReadOptions | undefined;

  constructor(readonly counts: TCounts) {}

  async getInstanceCounts(options?: TReadOptions): Promise<TCounts> {
    this.lastOptions = options;
    return this.counts;
  }
}

const buildInstanceCounts = () => ({
  userAccounts: new FakeUserAccountsInstanceCountService(),
  machineIdentities: new FakeMachineIdentitiesInstanceCountService(),
  accessControl: new FakeAccessControlInstanceCountService(),
  projects: new FakeProjectsInstanceCountService(),
  userFederation: new StubCountService({ samlConfigs: 0, oidcConfigs: 0, ldapConfigs: 0, scimTokens: 0 }),
  auditLogStorage: new StubCountService({ auditLogStreams: 0 }),
  appConnections: new FakeAppConnectionsInstanceCountService(),
  approvals: new FakeApprovalsInstanceCountService(),
  gateway: new StubCountService({ activeGateways: 0 }),
  secrets: new FakeSecretsInstanceCountService(),
  certManager: new FakeCertManagerInstanceCountService(),
  codeSigning: new FakeCodeSigningInstanceCountService(),
  kms: new FakeKmsInstanceCountService(),
  pam: new StubCountService({ pamResources: 0, pamAccounts: 0, pamAccountTypeBreakdown: {} }),
  agentVault: new StubCountService({
    agentVaultProxies: 0,
    activeAgentVaultProxies: 0,
    agentVaultMcpGateways: 0,
    activeAgentVaultMcpGateways: 0,
    enabledManagedAgentVaultMcpGateways: 0,
    agentVaultAccessBundles: 0,
    agentVaultServices: 0
  })
});

type TOverrides = Partial<
  Pick<TTelemetryReportingDeps, "certManagerService" | "pamOrgUsageService" | "gatewayReadService">
> & { config?: Partial<TTelemetryReportingDeps["config"]> };

// Reporting over the real Telemetry Core, with PostHog replaced.
export const buildTelemetryReporting = ({ config, ...deps }: TOverrides = {}) => {
  const keyStore = new InMemoryKeyStore();
  const clients = new FakeProductAnalyticsClientFactory();
  const core = buildTelemetryCore({ keyStore, clientFactory: clients, config: { isInfisicalCloud: false } }).module;
  const organizationsService = new FakeOrganizationsService();
  const instanceCounts = buildInstanceCounts();
  const crons: Parameters<TDomainCron["register"]>[0][] = [];
  const module = new TelemetryReportingModule({
    keyStore,
    cronJob: { register: (job) => crons.push(job) } as TDomainCron,
    telemetryService: core.telemetryService,
    groupPropertiesService: core.groupPropertiesService,
    secretActivityService: core.secretActivityService,
    instanceConfigService: new FakeInstanceConfigService(),
    organizationsService,
    instanceCounts,
    certManagerService: { getPkiUsageByRootOrg: async () => [] } as never,
    pamOrgUsageService: { getUsageByRootOrg: async () => [], getEmptyUsage: () => ({}) as never },
    gatewayReadService: { getUsageByRootOrg: async () => [] },
    config: { isTelemetryEnabled: true, isProductionMode: true, isInfisicalCloud: true, ...config },
    ...deps
  });
  return { module, core, clients, keyStore, organizationsService, instanceCounts, crons };
};
