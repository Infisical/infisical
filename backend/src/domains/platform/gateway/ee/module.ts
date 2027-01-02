import { TDbClient } from "@app/db";
import { poolStoreConnection, singleStoreConnection } from "@app/domains/lib/data-access";
import { TDomainCron } from "@app/domains/lib/jobs";
import type { TDomainKeyStore } from "@app/domains/lib/key-store";
import { TDomainMailer } from "@app/domains/lib/mail";
import { TransactionRunner } from "@app/domains/lib/transactions";
import { TMembershipService } from "@app/domains/platform/access-control/ce/module";
import type { TResourceAlertProvider } from "@app/domains/platform/alerting/ce/module";
import { TEventEmitterService } from "@app/domains/platform/events/ce/module";
import { TInAppNotificationService } from "@app/domains/platform/in-app-notifications/ce/module";
import { TKmsDataKeyService, TKmsRootKeyService } from "@app/domains/platform/kms-core/ce/module";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
import { TOrganizationsService, TOrgPermissionService } from "@app/domains/platform/organizations/ce/module";
import {
  TResourceAuthMethodService,
  TResourceLoginService,
  TResourceTokenService
} from "@app/domains/platform/resource-auth/ce/module";
import { TServerAdminService, TUserService } from "@app/domains/platform/user-accounts/ce/module";

import {
  TGatewayAttachService,
  TGatewayConnectionService,
  TGatewayReadService,
  TGatewayRoutingService,
  TGatewayUsageProvider
} from "../ce/services/dependencies";
import { GatewayAgentClient } from "./clients/gateway-agent/client";
import { GatewayProbeClient } from "./clients/gateway-probe/client";
import { GatewayAttemptContext } from "./clients/gateway-tunnel/attempt-context";
import { GatewayTunnelClient } from "./clients/gateway-tunnel/client";
import { HostValidationClient } from "./clients/host-validation/client";
import { KubernetesTunnelClient } from "./clients/kubernetes-tunnel/client";
import { RelayProbeClient } from "./clients/relay-probe/client";
import { GatewayInstanceCountStore } from "./data-access/gateway-instance-count-store";
import { GatewayLoadCache } from "./data-access/gateway-load-cache";
import { PostgresGatewayLocks } from "./data-access/gateway-locks";
import { GatewayPoolStore } from "./data-access/gateway-pool-store";
import { GatewayStore } from "./data-access/gateway-store";
import { InstanceRelayCaStore } from "./data-access/instance-relay-ca-store";
import { OrgGatewayCaStore } from "./data-access/org-gateway-ca-store";
import { OrgRelayCaStore } from "./data-access/org-relay-ca-store";
import { RelayStore } from "./data-access/relay-store";
import { GatewayAlertProvider } from "./services/alert-provider/provider";
import { TGatewayLoadCache, TGatewayStores } from "./services/dependencies";
import { GatewayAttachService } from "./services/gateway-attach/service";
import { GatewayConnectionService } from "./services/gateway-connection/service";
import { registerHealthAlertCron } from "./services/gateway-health/health-alert-cron";
import { GatewayHealthService, TGatewayHealthService } from "./services/gateway-health/service";
import { GatewayLoginService, TGatewayLoginService } from "./services/gateway-login/service";
import { GatewayPoolService, TGatewayPoolService } from "./services/gateway-pools/service";
import { GatewayReadService } from "./services/gateway-read/service";
import { GatewayRoutingService } from "./services/gateway-routing/service";
import { GatewayService, TGatewayService } from "./services/gateways/service";
import { GatewayUsageRegistry } from "./services/helpers/gateway-usage-registry";
import {
  GatewayInstanceCountService,
  TGatewayInstanceCounts,
  TGatewayInstanceCountService
} from "./services/instance-count/service";
import { KubernetesGatewayReviewService } from "./services/kubernetes-gateway-review/service";
import { OrgGatewayCaService } from "./services/org-gateway-ca/service";
import { RelayCaService } from "./services/relay-ca/service";
import { RelayService, TRelayService } from "./services/relays/service";

export type { TGatewayInstanceCounts, TGatewayInstanceCountService };

export type TGatewayEeDeps = {
  db: TDbClient;
  cronJob: TDomainCron;
  mailer: TDomainMailer;
  isCloud: boolean;
  isSecondaryInstance: boolean;
  siteUrl: string | undefined;
  keyStore: TDomainKeyStore;
  kmsDataKeyService: TKmsDataKeyService;
  kmsRootKeyService: TKmsRootKeyService;
  orgPermissionService: TOrgPermissionService;
  organizationsService: TOrganizationsService;
  licenseService: TLicenseService;
  eventEmitterService: TEventEmitterService;
  inAppNotificationService: TInAppNotificationService;
  serverAdminService: TServerAdminService;
  membershipService: Pick<TMembershipService, "listUserRoleAssignmentsInOrgs">;
  userService: Pick<TUserService, "listUsersByIds">;
  resourceAuthMethodService: TResourceAuthMethodService;
  resourceLoginService: TResourceLoginService;
  resourceTokenService: TResourceTokenService;
};

export class GatewayEeModule {
  readonly gatewayInstanceCountService: TGatewayInstanceCountService;

  readonly gatewayService: TGatewayService;

  readonly gatewayPoolService: TGatewayPoolService;

  readonly relayService: TRelayService;

  readonly gatewayLoginService: TGatewayLoginService;

  readonly gatewayConnectionService: TGatewayConnectionService;

  readonly gatewayRoutingService: TGatewayRoutingService;

  readonly gatewayAttachService: TGatewayAttachService;

  readonly gatewayReadService: TGatewayReadService;

  readonly gatewayHealthService: TGatewayHealthService;

  // Registered on Alerting by domains.ts, for the `networking.gateway.offline` event gatewayHealthService emits.
  readonly alertProvider: TResourceAlertProvider;

  private readonly usageRegistry = new GatewayUsageRegistry();

  private readonly loadCache: TGatewayLoadCache;

  private started = false;

  constructor(private readonly deps: TGatewayEeDeps) {
    const connection = poolStoreConnection(deps.db);
    const gatewayStore = new GatewayStore(connection);
    this.gatewayInstanceCountService = new GatewayInstanceCountService(new GatewayInstanceCountStore(connection));
    const gatewayPoolStore = new GatewayPoolStore(connection);
    const orgGatewayCaStore = new OrgGatewayCaStore(connection);
    const relayStore = new RelayStore(connection);
    const instanceRelayCaStore = new InstanceRelayCaStore(connection);
    const orgRelayCaStore = new OrgRelayCaStore(connection);
    const transactionRunner = new TransactionRunner<TGatewayStores>(deps.db, (trx) => {
      const trxConnection = singleStoreConnection(trx);
      return {
        gatewayStore: new GatewayStore(trxConnection),
        gatewayPoolStore: new GatewayPoolStore(trxConnection),
        orgGatewayCaStore: new OrgGatewayCaStore(trxConnection),
        relayStore: new RelayStore(trxConnection),
        instanceRelayCaStore: new InstanceRelayCaStore(trxConnection),
        orgRelayCaStore: new OrgRelayCaStore(trxConnection),
        gatewayLocks: new PostgresGatewayLocks(trx)
      };
    });

    this.loadCache = new GatewayLoadCache(deps.keyStore);
    const attemptContext = new GatewayAttemptContext();
    const tunnelClient = new GatewayTunnelClient(this.loadCache, attemptContext);

    const hostValidationClient = new HostValidationClient();
    const relayCaService = new RelayCaService(
      transactionRunner,
      relayStore,
      instanceRelayCaStore,
      orgRelayCaStore,
      deps.kmsRootKeyService,
      deps.kmsDataKeyService,
      hostValidationClient
    );
    const orgGatewayCaService = new OrgGatewayCaService(transactionRunner, orgGatewayCaStore, deps.kmsDataKeyService);
    this.gatewayConnectionService = new GatewayConnectionService(
      gatewayStore,
      orgGatewayCaService,
      relayCaService,
      tunnelClient,
      new GatewayAgentClient()
    );
    this.gatewayRoutingService = new GatewayRoutingService(gatewayPoolStore, this.loadCache, attemptContext);
    const kubernetesGatewayReview = new KubernetesGatewayReviewService(
      gatewayStore,
      gatewayPoolStore,
      deps.resourceAuthMethodService,
      this.gatewayConnectionService,
      this.gatewayRoutingService,
      new KubernetesTunnelClient(tunnelClient)
    );
    this.gatewayAttachService = new GatewayAttachService(
      gatewayStore,
      gatewayPoolStore,
      deps.orgPermissionService,
      deps.licenseService,
      deps.organizationsService,
      kubernetesGatewayReview
    );
    this.gatewayReadService = new GatewayReadService(gatewayStore, gatewayPoolStore, relayStore);
    this.gatewayService = new GatewayService(
      transactionRunner,
      gatewayStore,
      relayStore,
      deps.orgPermissionService,
      deps.resourceAuthMethodService,
      orgGatewayCaService,
      this.gatewayConnectionService,
      relayCaService,
      this.usageRegistry,
      this.gatewayAttachService,
      kubernetesGatewayReview,
      deps.kmsDataKeyService,
      this.loadCache,
      new GatewayProbeClient(tunnelClient),
      hostValidationClient,
      deps.isCloud,
      deps.licenseService
    );
    this.gatewayPoolService = new GatewayPoolService(
      gatewayPoolStore,
      gatewayStore,
      this.usageRegistry,
      deps.orgPermissionService,
      deps.licenseService,
      deps.resourceAuthMethodService
    );
    this.relayService = new RelayService(
      transactionRunner,
      relayStore,
      gatewayStore,
      relayCaService,
      deps.orgPermissionService,
      deps.resourceAuthMethodService,
      new RelayProbeClient(),
      hostValidationClient,
      deps.licenseService
    );
    this.gatewayLoginService = new GatewayLoginService(
      transactionRunner,
      gatewayStore,
      relayStore,
      deps.orgPermissionService,
      deps.resourceAuthMethodService,
      deps.resourceLoginService,
      deps.resourceTokenService,
      this.gatewayAttachService,
      kubernetesGatewayReview
    );
    this.gatewayHealthService = new GatewayHealthService(
      gatewayStore,
      relayStore,
      transactionRunner,
      deps.eventEmitterService,
      deps.membershipService,
      deps.userService,
      deps.inAppNotificationService,
      deps.serverAdminService,
      deps.mailer
    );
    this.alertProvider = new GatewayAlertProvider(this.gatewayReadService, deps.orgPermissionService, deps.siteUrl);
  }

  // Consumers that store gatewayId / gatewayPoolId register before start(), which seals the registry.
  registerUsageProvider(provider: TGatewayUsageProvider): void {
    this.usageRegistry.registerUsageProvider(provider);
  }

  // Call once at boot, after every usage provider is registered. Refuses a missing provider kind.
  start(): void {
    if (this.started) throw new Error("Gateway was already started");
    this.usageRegistry.seal();
    registerHealthAlertCron(this.deps.cronJob, this.deps.isSecondaryInstance, this.gatewayHealthService);
    this.started = true;
  }
  // Call once at shutdown. Clears the load cache's reservation timers.
  stop(): void {
    this.loadCache.stop();
  }
}

export { registerGatewayPoolRouter } from "./router/gateway-pool-router";
export { registerGatewayV2Router } from "./router/gateway-v2-router";
export { registerGatewayV3Router } from "./router/gateway-v3-router";
export { registerRelayV1Router } from "./router/relay-v1-router";
export { registerRelayV2Router } from "./router/relay-v2-router";
export type {
  TCliReleaseReader,
  TGatewayPoolRouterDeps,
  TGatewayRouterAuditDeps,
  TGatewayV2RouterDeps,
  TGatewayV3RouterDeps,
  TRelayV1RouterDeps,
  TRelayV2RouterDeps,
  TResourceLoginTelemetry
} from "./router/types";
