import { TDbClient } from "@app/db";
import { poolStoreConnection, singleStoreConnection } from "@app/domains/lib/data-access";
import { TDomainCron } from "@app/domains/lib/jobs";
import { TDomainMailer } from "@app/domains/lib/mail";
import { TransactionRunner } from "@app/domains/lib/transactions";
import { TMembershipService } from "@app/domains/platform/access-control/ce/module";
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
import { GatewayProbeClient } from "./clients/gateway-probe/client";
import { HostValidationClient } from "./clients/host-validation/client";
import { KubernetesTunnelClient } from "./clients/kubernetes-tunnel/client";
import { RelayProbeClient } from "./clients/relay-probe/client";
import { PostgresGatewayLocks } from "./data-access/gateway-locks";
import { GatewayPoolStore } from "./data-access/gateway-pool-store";
import { GatewayStore } from "./data-access/gateway-store";
import { InstanceRelayCaStore } from "./data-access/instance-relay-ca-store";
import { OrgGatewayCaStore } from "./data-access/org-gateway-ca-store";
import { OrgRelayCaStore } from "./data-access/org-relay-ca-store";
import { RelayStore } from "./data-access/relay-store";
import { TGatewayStores, TGetLoadTracker } from "./services/dependencies";
import { GatewayAttachService } from "./services/gateway-attach/service";
import { GatewayConnectionService } from "./services/gateway-connection/service";
import { registerHealthAlertCron } from "./services/gateway-health/health-alert-cron";
import { GatewayHealthService, TGatewayHealthService } from "./services/gateway-health/service";
import { GatewayLoginService, TGatewayLoginService } from "./services/gateway-login/service";
import { GatewayPoolService, TGatewayPoolService } from "./services/gateway-pools/service";
import { GatewayReadService } from "./services/gateway-read/service";
import { GatewayRoutingService } from "./services/gateway-routing/service";
import { GatewayTokenCheckService, TGatewayTokenCheckService } from "./services/gateway-token-check/service";
import { GatewayService, TGatewayService } from "./services/gateways/service";
import { KubernetesGatewayReviewService } from "./services/kubernetes-gateway-review/service";
import { OrgGatewayCaService } from "./services/org-gateway-ca/service";
import { RelayCaService } from "./services/relay-ca/service";
import { RelayService, TRelayService } from "./services/relays/service";
import { GatewayUsageRegistry } from "./services/usage-registry/registry";

export type TGatewayEeDeps = {
  db: TDbClient;
  cronJob: TDomainCron;
  mailer: TDomainMailer;
  isCloud: boolean;
  isSecondaryInstance: boolean;
  // The per-pod tracker lives in lib/gateway-v2 because the tunnel code reports to it without DI.
  getLoadTracker: TGetLoadTracker;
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
  readonly gatewayService: TGatewayService;

  readonly gatewayPoolService: TGatewayPoolService;

  readonly relayService: TRelayService;

  readonly gatewayLoginService: TGatewayLoginService;

  readonly gatewayConnectionService: TGatewayConnectionService;

  readonly gatewayRoutingService: TGatewayRoutingService;

  readonly gatewayAttachService: TGatewayAttachService;

  readonly gatewayReadService: TGatewayReadService;

  readonly gatewayTokenCheckService: TGatewayTokenCheckService;

  readonly gatewayHealthService: TGatewayHealthService;

  private readonly usageRegistry = new GatewayUsageRegistry();

  private started = false;

  constructor(private readonly deps: TGatewayEeDeps) {
    const connection = poolStoreConnection(deps.db);
    const gatewayStore = new GatewayStore(connection);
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
    this.gatewayConnectionService = new GatewayConnectionService(gatewayStore, orgGatewayCaService, relayCaService);
    this.gatewayRoutingService = new GatewayRoutingService(
      gatewayPoolStore,
      this.gatewayConnectionService,
      deps.getLoadTracker
    );
    const kubernetesGatewayReview = new KubernetesGatewayReviewService(
      gatewayStore,
      gatewayPoolStore,
      deps.resourceAuthMethodService,
      this.gatewayConnectionService,
      this.gatewayRoutingService,
      new KubernetesTunnelClient()
    );
    this.gatewayAttachService = new GatewayAttachService(
      gatewayStore,
      gatewayPoolStore,
      deps.orgPermissionService,
      deps.licenseService,
      deps.organizationsService,
      kubernetesGatewayReview
    );
    this.gatewayReadService = new GatewayReadService(gatewayStore, gatewayPoolStore);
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
      deps.getLoadTracker,
      new GatewayProbeClient(),
      hostValidationClient,
      deps.isCloud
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
      hostValidationClient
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
    this.gatewayTokenCheckService = new GatewayTokenCheckService(gatewayStore, relayStore);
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
}

export { registerGatewayPoolRouter } from "./router/gateway-pool-router";
export { registerGatewayV2Router } from "./router/gateway-v2-router";
export { registerGatewayV3Router } from "./router/gateway-v3-router";
export { registerRelayV1Router } from "./router/relay-v1-router";
export { registerRelayV2Router } from "./router/relay-v2-router";
export type {
  TGatewayPoolRouterDeps,
  TGatewayRouterAuditDeps,
  TGatewayV2RouterDeps,
  TGatewayV3RouterDeps,
  TRelayV1RouterDeps,
  TRelayV2RouterDeps,
  TResourceLoginTelemetry
} from "./router/types";
