import { FakeQueue } from "@app/domains/lib/jobs/testing/fake-queue";
import { FakeMailer } from "@app/domains/lib/mail/testing/fake-mailer";
import { buildAccessControl } from "@app/domains/platform/access-control/ce/testing/build-access-control";
import { FakeEventEmitterService } from "@app/domains/platform/events/ce/testing/fake-event-emitter-service";
import { FakeKmsCore } from "@app/domains/platform/kms-core/ce/testing/fake-kms-core";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { FakeOrgPermissionService } from "@app/domains/platform/organizations/ce/testing/fake-org-permission-service";
import { FakeChatDeliveryService } from "@app/domains/platform/workflow-integrations/ce/testing/fake-chat-delivery-service";
import { FakeSlackIntegrationService } from "@app/domains/platform/workflow-integrations/ce/testing/fake-slack-integration-service";
import { FakeWorkflowIntegrationService } from "@app/domains/platform/workflow-integrations/ce/testing/fake-workflow-integration-service";

import { AlertingModule, TAlertingConfig } from "../module";
import { buildUserDirectory, projectsAwaitingDeletion } from "./alert-services-fixture";
import { FakeIncidentIoClient } from "./fake-incident-io-client";
import { FakeMicrosoftTeamsWebhookClient } from "./fake-microsoft-teams-webhook-client";
import { FakePagerDutyClient } from "./fake-pagerduty-client";
import { FakeSlackWebhookClient } from "./fake-slack-webhook-client";
import { FakeWebhookClient } from "./fake-webhook-client";
import { InMemoryAlertingStores } from "./in-memory-alerting-stores";

type TRegisteredCron = { name: string; pattern: string; enabled: boolean; handler: () => Promise<unknown> };

// The real module over in-memory stores and Access Control, with fake clients, KMS, mailer, queue and cron.
// `pendingDeletionProjectIds` holds the projects the projects lookup treats as pending deletion.
export const buildAlerting = ({ config = {}, now }: { config?: Partial<TAlertingConfig>; now?: () => Date } = {}) => {
  const memory = new InMemoryAlertingStores(now);
  const access = buildAccessControl();
  const kmsCore = new FakeKmsCore();
  const queue = new FakeQueue();
  const crons: TRegisteredCron[] = [];
  const { userService, addAccount } = buildUserDirectory(access);
  const pendingDeletionProjectIds = new Set<string>();
  const slackIntegrationService = new FakeSlackIntegrationService();
  const eventEmitterService = new FakeEventEmitterService();
  const mailer = new FakeMailer();
  const webhookClient = new FakeWebhookClient();
  const slackWebhookClient = new FakeSlackWebhookClient();
  const microsoftTeamsWebhookClient = new FakeMicrosoftTeamsWebhookClient();
  const pagerDutyClient = new FakePagerDutyClient();
  const incidentIoClient = new FakeIncidentIoClient();
  const chatDeliveryService = new FakeChatDeliveryService();

  const module = new AlertingModule({
    transactionRunner: memory.transactionRunner,
    alertStore: memory.alertStore,
    alertChannelStore: memory.alertChannelStore,
    alertHistoryStore: memory.alertHistoryStore,
    alertSlackMessageStore: memory.alertSlackMessageStore,
    alertChannelTestCooldownCache: memory.alertChannelTestCooldownCache,
    alertRecipientSweepCursorCache: memory.alertRecipientSweepCursorCache,
    queue: queue as never,
    cronJob: { register: (job: TRegisteredCron) => crons.push(job) } as never,
    mailer,
    config: {
      siteUrl: "https://app.infisical.test",
      isCloud: false,
      isDevelopmentMode: false,
      isSecondaryInstance: false,
      allowHttpWebhooks: false,
      allowInternalIpWebhooks: false,
      ...config
    },
    eventEmitterService,
    kmsDataKeyService: kmsCore.kmsDataKeyService,
    orgPermissionService: new FakeOrgPermissionService(),
    workflowIntegrationService: new FakeWorkflowIntegrationService(),
    slackIntegrationService,
    chatDeliveryService,
    userService,
    membershipService: access.membershipService,
    groupMemberService: access.groupMemberService,
    projectsService: projectsAwaitingDeletion(pendingDeletionProjectIds),
    emailDomainService: { listVerifiedDomains: async () => [] },
    licenseService: new FakeLicenseService(),
    webhookClient,
    slackWebhookClient,
    microsoftTeamsWebhookClient,
    pagerDutyClient,
    incidentIoClient,
    now
  });

  return {
    module,
    memory,
    access,
    queue,
    crons,
    addAccount,
    slackIntegrationService,
    pendingDeletionProjectIds,
    eventEmitterService,
    mailer,
    webhookClient,
    slackWebhookClient,
    microsoftTeamsWebhookClient,
    pagerDutyClient,
    incidentIoClient,
    chatDeliveryService
  };
};
