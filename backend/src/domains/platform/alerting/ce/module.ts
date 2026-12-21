import { TDbClient } from "@app/db";
import { poolStoreConnection, singleStoreConnection } from "@app/domains/lib/data-access";
import { TDomainCron, TDomainQueue } from "@app/domains/lib/jobs";
import type { TDomainKeyStore } from "@app/domains/lib/key-store";
import type { TDomainMailer } from "@app/domains/lib/mail";
import { TransactionRunner, TTransactionRunner } from "@app/domains/lib/transactions";
import type { TGroupMemberService, TMembershipService } from "@app/domains/platform/access-control/ce/module";
import { TEventConsumer, TEventEmitterService } from "@app/domains/platform/events/ce/module";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import type { TLicenseService } from "@app/domains/platform/license/ce/module";
import { TOrgPermissionService } from "@app/domains/platform/organizations/ce/module";
import type { TProjectsService } from "@app/domains/platform/projects/ce/module";
import type { TUserService } from "@app/domains/platform/user-accounts/ce/module";
import type {
  TChatDeliveryService,
  TSlackIntegrationService,
  TWorkflowIntegrationService
} from "@app/domains/platform/workflow-integrations/ce/module";

import { IncidentIoClient } from "./clients/incident-io/client";
import { MicrosoftTeamsWebhookClient } from "./clients/microsoft-teams-webhook/client";
import { OtelMetricsClient } from "./clients/otel-metrics/client";
import { PagerDutyClient } from "./clients/pagerduty/client";
import { SlackWebhookClient } from "./clients/slack-webhook/client";
import { WebhookClient } from "./clients/webhook/client";
import { AlertChannelStore } from "./data-access/alert-channel-store";
import { AlertChannelTestCooldownCache } from "./data-access/alert-channel-test-cooldown-cache";
import { AlertHistoryStore } from "./data-access/alert-history-store";
import { AlertRecipientSweepCursorCache } from "./data-access/alert-recipient-sweep-cursor-cache";
import { AlertSlackMessageStore } from "./data-access/alert-slack-message-store";
import { AlertStore } from "./data-access/alert-store";
import { PostgresAlertingLocks } from "./data-access/alerting-locks";
import { AlertChannelTestService, TAlertChannelTestService } from "./services/alert-channel-test/service";
import { AlertChannelService } from "./services/alert-channels/service";
import { AlertDispatchService, TAlertDispatchService } from "./services/alert-dispatch/service";
import { AlertLifecycleService, TAlertLifecycleService } from "./services/alert-lifecycle/service";
import { AlertMessageResolutionService } from "./services/alert-message-resolution/service";
import { AlertRecipientService, TAlertRecipientService } from "./services/alert-recipients/service";
import { AlertService, TAlertService } from "./services/alerts/service";
import { buildAlertChannelSenders } from "./services/channels/senders";
import { AlertEventConsumer } from "./services/consumers/alert-event-consumer";
import { TAlertEventPayload } from "./services/consumers/alert-event-payload";
import { AlertMessageResolutionConsumer } from "./services/consumers/alert-message-resolution-consumer";
import {
  TAlertChannelStore,
  TAlertChannelTestCooldownCache,
  TAlertRecipientSweepCursorCache,
  TAlertEmailDomainLookup,
  TAlertHistoryStore,
  TAlertingStores,
  TAlertSlackMessageStore,
  TAlertStore,
  TIncidentIoClient,
  TPagerDutyClient,
  TResourceAlertProvider,
  TMicrosoftTeamsWebhookClient,
  TSlackWebhookClient,
  TWebhookClient
} from "./services/dependencies";
import { AlertChannelCiphers } from "./services/helpers/channel-ciphers";
import { AlertingQueues, DispatchQueue } from "./services/helpers/dispatch-queue";
import { AlertProviderRegistry, TAlertProviderRegistry } from "./services/provider-registry/registry";

export * from "./models/enums";
export { Alert } from "./models/alert";
export type {
  TAlertApprovers,
  TAlertContext,
  TAlertDeliveryFailure,
  TAlertItem,
  TAlertPayload,
  TAlertSeverity,
  TAlertEventDefinition,
  TAlertEventRef,
  TAlertFilters,
  TAlertFilterValue,
  TAlertMessageResolution,
  TAlertMessageResolver,
  TAlertPermissionInput,
  TAlertRecipientPolicy,
  TAlertTelemetryEvent,
  TAlertTelemetryInput,
  TAlreadyAlertedFilter,
  TDeliveredTarget,
  TEventAlertProvider,
  TFindEventTargetsInput,
  TFindScheduledTargetsInput,
  TResourceAlertProvider,
  TScheduledAlertProvider
} from "./services/dependencies";
export type { TAlertProviderRegistry } from "./services/provider-registry/registry";
export type { TAlertService } from "./services/alerts/service";
export type { TAlertChannelInput, TChannelRecipientInput } from "./services/alert-channels/service";
export type { TAlertLifecycleService } from "./services/alert-lifecycle/service";
export type {
  TAlertLifecycleTransaction,
  TPreparedAlert
} from "./services/alert-lifecycle/alert-lifecycle-transaction";
export type { TAlertRecipientService } from "./services/alert-recipients/service";
export type { TAlertRecipientTransaction } from "./services/alert-recipients/alert-recipient-transaction";
export type { TAlertDispatchService } from "./services/alert-dispatch/service";
export type { TAlertChannelTestService } from "./services/alert-channel-test/service";

export { registerAlertingRouter, registerAlertSlackIntegrationRouter } from "./router/alerting-router";
export type { TAlertingRouterDeps } from "./router/types";
export { CreateChannelInputSchema, UpdateChannelInputSchema } from "./router/channel-schemas";
export { AlertEventPayloadSchema } from "./services/consumers/alert-event-payload";
export type { TAlertEventPayload } from "./services/consumers/alert-event-payload";
export { buildResolvedSlackPayload } from "./services/channels/slack/slack-payload";
export { SlackMessageUpdateResult, updateSlackAppMessage } from "./services/channels/slack-app/slack-app-messages";
export { PAGERDUTY_MAX_INCIDENTS_PER_RUN } from "./services/channels/pagerduty/sender";
export { parseAlertEventPayload } from "./services/helpers/alert-payload";
export { recordDeliveryFailureAuditLog } from "./services/helpers/delivery-failure-audit";
export {
  daysUntil,
  durationToDays,
  expirySeverity,
  formatUtcDate,
  humanizeDays
} from "./services/helpers/alert-format";

export type TAlertingConfig = {
  siteUrl: string | undefined;
  isCloud: boolean;
  isDevelopmentMode: boolean;
  isSecondaryInstance: boolean;
  // ALERT_WEBHOOK_ALLOW_HTTP: lets webhook channels use http:// URLs.
  allowHttpWebhooks: boolean;
  // ALERT_WEBHOOK_ALLOW_INTERNAL_IP: lets webhook channels reach private addresses.
  allowInternalIpWebhooks: boolean;
};

type TAlertingStoreAccess = {
  transactionRunner: TTransactionRunner<TAlertingStores>;
  // Outside a transaction: the replica on the server.
  alertStore: TAlertStore;
  alertChannelStore: TAlertChannelStore;
  alertHistoryStore: TAlertHistoryStore;
  alertSlackMessageStore: TAlertSlackMessageStore;
  alertChannelTestCooldownCache: TAlertChannelTestCooldownCache;
  alertRecipientSweepCursorCache: TAlertRecipientSweepCursorCache;
};

export type TAlertingDeps = (
  | { db: TDbClient; keyStore: TDomainKeyStore }
  // Tests pass in-memory stores instead.
  | TAlertingStoreAccess
) & {
  queue: TDomainQueue;
  cronJob: TDomainCron;
  mailer: Pick<TDomainMailer, "sendMail">;
  config: TAlertingConfig;
  eventEmitterService: TEventEmitterService;
  kmsDataKeyService: TKmsDataKeyService;
  // The slack-app channel needs the org's Settings Read; every other permission is the provider's.
  orgPermissionService: TOrgPermissionService;
  workflowIntegrationService: TWorkflowIntegrationService;
  slackIntegrationService: TSlackIntegrationService;
  chatDeliveryService: TChatDeliveryService;
  userService: TUserService;
  // Validation, send and the prune all judge named users and groups with findPrincipalsInScopes; the prune reads it in
  // the caller's transaction, so it sees a removal not yet committed. Validation and send leave out ghost users first and
  // treat a project awaiting deletion as empty; the prune does neither, so a restore finds its recipients intact.
  // Project-wide recipients use findUsersWithAcceptedOrgAccess, which also lets a sub-org's members in through a linked
  // group.
  membershipService: TMembershipService;
  // listUserIdsByGroupIds includes pending members.
  groupMemberService: TGroupMemberService;
  projectsService: TProjectsService;
  emailDomainService: TAlertEmailDomainLookup;
  licenseService: Pick<TLicenseService, "getResourceLimits">;
  // Tests pass fakes; the server uses the real clients.
  webhookClient?: TWebhookClient;
  slackWebhookClient?: TSlackWebhookClient;
  microsoftTeamsWebhookClient?: TMicrosoftTeamsWebhookClient;
  pagerDutyClient?: TPagerDutyClient;
  incidentIoClient?: TIncidentIoClient;
  now?: () => Date;
};

const ALERT_DISPATCH_CONCURRENCY = 5;

const DAILY_PROCESSING_RUN_HASH_TTL_S = 60 * 60 * 24;

const buildStoreAccess = (db: TDbClient, keyStore: TDomainKeyStore): TAlertingStoreAccess => ({
  transactionRunner: new TransactionRunner<TAlertingStores>(db, (trx, locks) => {
    const connection = singleStoreConnection(trx);
    return {
      alertStore: new AlertStore(connection),
      alertChannelStore: new AlertChannelStore(connection),
      alertHistoryStore: new AlertHistoryStore(connection),
      alertSlackMessageStore: new AlertSlackMessageStore(connection),
      alertingLocks: new PostgresAlertingLocks(trx),
      locks
    };
  }),
  alertStore: new AlertStore(poolStoreConnection(db)),
  alertChannelStore: new AlertChannelStore(poolStoreConnection(db)),
  alertHistoryStore: new AlertHistoryStore(poolStoreConnection(db)),
  alertSlackMessageStore: new AlertSlackMessageStore(poolStoreConnection(db)),
  alertChannelTestCooldownCache: new AlertChannelTestCooldownCache(keyStore),
  alertRecipientSweepCursorCache: new AlertRecipientSweepCursorCache(keyStore)
});

// Alerts on resources other products own: their CRUD, channels and recipients, scheduled and event-triggered
// dispatch, and alert history. Products describe their resources through a TResourceAlertProvider registered here.
// Depends on Workflow Integrations (Slack app channels), KMS Core (channel config encryption), Events (the outbox),
// Access Control and User Accounts (recipients) and Projects (projects pending deletion).
export class AlertingModule {
  readonly alertService: TAlertService;

  readonly alertLifecycleService: TAlertLifecycleService;

  readonly alertRecipientService: TAlertRecipientService;

  readonly alertDispatchService: TAlertDispatchService;

  readonly alertChannelTestService: TAlertChannelTestService;

  readonly alertProviderRegistry: Pick<TAlertProviderRegistry, "get" | "messageClosingKeys">;

  // Registered on the events module by the server: no domain registers its own outbox consumers.
  readonly alertEventConsumer: TEventConsumer<TAlertEventPayload>;

  readonly alertMessageResolutionConsumer: TEventConsumer<TAlertEventPayload>;

  private readonly registry: AlertProviderRegistry;

  private started = false;

  constructor(private readonly deps: TAlertingDeps) {
    const {
      transactionRunner,
      alertStore,
      alertChannelStore,
      alertHistoryStore,
      alertSlackMessageStore,
      alertChannelTestCooldownCache,
      alertRecipientSweepCursorCache
    } = "db" in deps ? buildStoreAccess(deps.db, deps.keyStore) : deps;
    const { config, userService, membershipService, groupMemberService, projectsService, emailDomainService } = deps;
    const now = deps.now ?? (() => new Date());

    this.registry = new AlertProviderRegistry();
    this.alertProviderRegistry = this.registry;
    const ciphers = new AlertChannelCiphers(deps.kmsDataKeyService);
    const metrics = new OtelMetricsClient();
    const senders = buildAlertChannelSenders({
      mailer: deps.mailer,
      slackWebhookClient: deps.slackWebhookClient ?? new SlackWebhookClient(),
      microsoftTeamsWebhookClient: deps.microsoftTeamsWebhookClient ?? new MicrosoftTeamsWebhookClient(),
      webhookClient:
        deps.webhookClient ??
        new WebhookClient(config.allowHttpWebhooks, config.allowInternalIpWebhooks, config.isCloud),
      pagerDutyClient: deps.pagerDutyClient ?? new PagerDutyClient(),
      incidentIoClient: deps.incidentIoClient ?? new IncidentIoClient(),
      chatDeliveryService: deps.chatDeliveryService,
      workflowIntegrationService: deps.workflowIntegrationService,
      ciphers,
      alertSlackMessageStore,
      allowHttpWebhooks: config.allowHttpWebhooks,
      isCloud: config.isCloud
    });

    const alertChannelService = new AlertChannelService(
      senders,
      deps.orgPermissionService,
      membershipService,
      userService,
      emailDomainService,
      projectsService
    );
    this.alertRecipientService = new AlertRecipientService(
      transactionRunner,
      alertChannelStore,
      userService,
      membershipService,
      groupMemberService,
      emailDomainService,
      projectsService,
      alertRecipientSweepCursorCache,
      now
    );
    this.alertService = new AlertService(
      transactionRunner,
      alertStore,
      alertChannelStore,
      alertHistoryStore,
      this.registry,
      ciphers,
      alertChannelService,
      projectsService,
      deps.slackIntegrationService,
      deps.licenseService
    );
    this.alertLifecycleService = new AlertLifecycleService(
      transactionRunner,
      alertStore,
      alertChannelStore,
      this.registry,
      ciphers,
      alertChannelService,
      this.alertRecipientService,
      deps.licenseService
    );
    this.alertChannelTestService = new AlertChannelTestService(
      this.registry,
      alertStore,
      alertChannelStore,
      projectsService,
      senders,
      ciphers,
      alertChannelService,
      this.alertRecipientService,
      alertChannelTestCooldownCache,
      config.siteUrl
    );
    const alertMessageResolutionService = new AlertMessageResolutionService(
      this.registry,
      alertSlackMessageStore,
      ciphers,
      deps.chatDeliveryService
    );
    this.alertDispatchService = new AlertDispatchService(
      transactionRunner,
      alertStore,
      alertChannelStore,
      alertHistoryStore,
      alertSlackMessageStore,
      this.registry,
      senders,
      ciphers,
      this.alertRecipientService,
      alertMessageResolutionService,
      projectsService,
      deps.eventEmitterService,
      new DispatchQueue(deps.queue),
      metrics,
      now
    );
    this.alertEventConsumer = new AlertEventConsumer(this.registry, this.alertDispatchService, metrics);
    this.alertMessageResolutionConsumer = new AlertMessageResolutionConsumer(
      this.registry,
      alertMessageResolutionService
    );
  }

  // Products register before start(), which seals the registry.
  registerProvider(provider: TResourceAlertProvider): void {
    this.registry.register(provider);
  }

  // Call once at boot, after every provider is registered and before the events module starts: the consumers'
  // subscriptions read the sealed registry.
  start(): void {
    if (this.started) throw new Error("Alerting was already started");
    this.registry.seal();

    this.deps.queue.start(
      AlertingQueues.dispatch,
      async (job) => {
        await this.alertDispatchService.runDispatchJob(job.data);
      },
      { concurrency: ALERT_DISPATCH_CONCURRENCY }
    );

    this.deps.cronJob.register({
      name: "daily-alert-processing",
      pattern: this.deps.config.isDevelopmentMode ? "*/5 * * * *" : "0 0 * * *",
      runHashTtlS: DAILY_PROCESSING_RUN_HASH_TTL_S,
      enabled: !this.deps.config.isSecondaryInstance,
      handler: () => this.alertDispatchService.runDailyProcessing()
    });
    this.started = true;
  }
}
