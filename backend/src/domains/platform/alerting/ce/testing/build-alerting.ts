import { FakeQueue } from "@app/domains/lib/jobs/testing/fake-queue";
import { FakeMailer } from "@app/domains/lib/mail/testing/fake-mailer";
import { buildAccessControl } from "@app/domains/platform/access-control/ce/testing/build-access-control";
import { FakeEventEmitterService } from "@app/domains/platform/events/ce/testing/fake-event-emitter-service";
import { FakeKmsCore } from "@app/domains/platform/kms-core/ce/testing/fake-kms-core";
import { FakeOrgPermissionService } from "@app/domains/platform/organizations/ce/testing/fake-org-permission-service";
import { User } from "@app/domains/platform/user-accounts/ce/module";
import { FakeChatDeliveryService } from "@app/domains/platform/workflow-integrations/ce/testing/fake-chat-delivery-service";
import { FakeWorkflowIntegrationService } from "@app/domains/platform/workflow-integrations/ce/testing/fake-workflow-integration-service";

import { AlertingModule, TAlertingConfig } from "../module";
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
  const accounts = new Map<string, User>();
  const pendingDeletionProjectIds = new Set<string>();
  const eventEmitterService = new FakeEventEmitterService();
  const mailer = new FakeMailer();
  const webhookClient = new FakeWebhookClient();
  const slackWebhookClient = new FakeSlackWebhookClient();
  const pagerDutyClient = new FakePagerDutyClient();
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
    slackIntegrationService: {
      assertCanRead: async () => {
        throw new Error("buildAlerting: slackIntegrationService.assertCanRead was called but the test did not set it");
      }
    },
    chatDeliveryService,
    userService: {
      listUsersByIds: async (ids: string[]) =>
        ids.map((id) => accounts.get(id)).filter((found): found is User => Boolean(found))
    },
    membershipService: access.membershipService,
    groupMemberService: access.groupMemberService,
    projectsService: {
      listLiveProjectIds: async (projectIds: string[]) =>
        new Set(projectIds.filter((id) => !pendingDeletionProjectIds.has(id)))
    },
    emailDomainService: { listVerifiedDomains: async () => [] },
    webhookClient,
    slackWebhookClient,
    pagerDutyClient,
    now
  });

  return {
    module,
    memory,
    access,
    queue,
    crons,
    accounts,
    pendingDeletionProjectIds,
    eventEmitterService,
    mailer,
    webhookClient,
    slackWebhookClient,
    pagerDutyClient,
    chatDeliveryService
  };
};
