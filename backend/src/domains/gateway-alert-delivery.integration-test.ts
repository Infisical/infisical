import { TableName } from "@app/db/schemas";
import { crypto } from "@app/lib/crypto";

import { InMemoryKeyStore } from "./lib/key-store/testing/in-memory-key-store";
import { FakeMailer } from "./lib/mail/testing/fake-mailer";
import { randomId, setupIntegration } from "./lib/testing/integration";
import { accessControlServices } from "./platform/access-control/ce/testing/access-control-services";
import { AlertChannelType, AlertingModule, AlertPrincipalType, AlertTriggerType } from "./platform/alerting/ce/module";
import { EventsModule } from "./platform/events/ce/module";
import { GATEWAY_OFFLINE_EVENT, GATEWAY_RESOURCE_TYPE } from "./platform/gateway/ce/module";
import { GatewayEeModule } from "./platform/gateway/ee/module";
import { FakeInAppNotificationService } from "./platform/in-app-notifications/ce/testing/fake-in-app-notification-service";
import { KmsDataKey } from "./platform/kms-core/ce/module";
import { FakeKmsCore } from "./platform/kms-core/ce/testing/fake-kms-core";
import { FakeLicenseService } from "./platform/license/ce/testing/fake-license-service";
import { FakeOrgPermissionService } from "./platform/organizations/ce/testing/fake-org-permission-service";
import { FakeOrganizationsService } from "./platform/organizations/ce/testing/fake-organizations-service";
import { buildProjectsModule } from "./platform/projects/ce/testing/projects-module";
import { ResourceAuthEeModule } from "./platform/resource-auth/ee/module";
import { buildUserAccountsModule } from "./platform/user-accounts/ce/testing/user-accounts-module";
import { FakeChatDeliveryService } from "./platform/workflow-integrations/ce/testing/fake-chat-delivery-service";
import { FakeSlackIntegrationService } from "./platform/workflow-integrations/ce/testing/fake-slack-integration-service";
import { FakeWorkflowIntegrationService } from "./platform/workflow-integrations/ce/testing/fake-workflow-integration-service";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

const notUsed = async (): Promise<never> => {
  throw new Error("not used by the offline alert path");
};

// From the gateway health check to the email an org-wide gateway alert sends: the Gateway domain's claim and event,
// the outbox, and the Alerting domain's consumer, dispatch, recipient resolution and email channel. Only mail is captured.
describe("Gateway offline alert delivery on Postgres", () => {
  const h = setupIntegration();

  beforeAll(async () => {
    process.env.FIPS_ENABLED = "false";
    await crypto.initialize(async () => null);
  });

  const build = () => {
    const kms = new FakeKmsCore();
    // The events module is never started, so its queue and cron go unused.
    const events = new EventsModule({
      db: h.db,
      queueService: {} as never,
      cronJob: {} as never,
      isSecondaryInstance: false,
      isGeneralWorkerRunModeEnabled: false,
      isTelemetryEnabled: false
    });
    const resourceAuth = new ResourceAuthEeModule({
      db: h.db,
      kmsDataKeyService: kms.kmsDataKeyService,
      envConfig: { AUTH_SECRET: "something-random" }
    });
    const gateway = new GatewayEeModule({
      db: h.db,
      cronJob: {} as never,
      mailer: new FakeMailer(),
      isCloud: false,
      siteUrl: "https://app.integration.test",
      isSecondaryInstance: false,
      keyStore: new InMemoryKeyStore(),
      kmsDataKeyService: kms.kmsDataKeyService,
      kmsRootKeyService: kms.kmsRootKeyService,
      orgPermissionService: new FakeOrgPermissionService(),
      organizationsService: new FakeOrganizationsService(),
      licenseService: new FakeLicenseService(),
      eventEmitterService: events.eventEmitterService,
      inAppNotificationService: new FakeInAppNotificationService(),
      serverAdminService: {
        listServerAdminEmails: async () => [],
        listUsers: notUsed,
        grantServerAdmin: notUsed,
        revokeServerAdmin: notUsed,
        isAddressTaken: notUsed,
        within: () => {
          throw new Error("not used");
        }
      },
      membershipService: { listUserRoleAssignmentsInOrgs: async () => [] },
      userService: { listUsersByIds: async () => [] },
      resourceAuthMethodService: resourceAuth.resourceAuthMethodService,
      resourceLoginService: resourceAuth.resourceLoginService,
      resourceTokenService: resourceAuth.resourceTokenService
    });

    const { membershipService, groupMemberService } = accessControlServices(h.db, events.eventEmitterService);
    const mailer = new FakeMailer();
    const alerting = new AlertingModule({
      db: h.db,
      keyStore: new InMemoryKeyStore(),
      queue: {} as never,
      cronJob: {} as never,
      mailer,
      config: {
        siteUrl: "https://app.integration.test",
        isCloud: false,
        isDevelopmentMode: false,
        isSecondaryInstance: false,
        allowHttpWebhooks: false,
        allowInternalIpWebhooks: false
      },
      eventEmitterService: events.eventEmitterService,
      kmsDataKeyService: kms.kmsDataKeyService,
      orgPermissionService: new FakeOrgPermissionService(),
      workflowIntegrationService: new FakeWorkflowIntegrationService(),
      slackIntegrationService: new FakeSlackIntegrationService(),
      chatDeliveryService: new FakeChatDeliveryService(),
      userService: buildUserAccountsModule(h.db).userService,
      membershipService,
      groupMemberService,
      projectsService: buildProjectsModule(h.db).projectsService,
      emailDomainService: { listVerifiedDomains: async () => [] },
      licenseService: new FakeLicenseService()
    });
    alerting.registerProvider(gateway.alertProvider);
    events.registerConsumer(alerting.alertEventConsumer);

    // An org-wide gateway offline alert with one email channel addressed to one user.
    const createEmailAlert = async (orgId: string, recipientUserId: string) => {
      const { encryptor } = await kms.kmsDataKeyService.createCipherPairWithDataKey({
        type: KmsDataKey.Organization,
        orgId
      });
      const [alert] = await h
        .db(TableName.Alert)
        .insert({
          name: "gateway offline",
          resourceType: GATEWAY_RESOURCE_TYPE,
          eventType: GATEWAY_OFFLINE_EVENT,
          triggerType: AlertTriggerType.Event,
          orgId,
          createdByActorType: "user"
        })
        .returning("id");
      const [channel] = await h
        .db(TableName.AlertChannel)
        .insert({
          name: "Email",
          channelType: AlertChannelType.Email,
          encryptedConfig: encryptor({ plainText: Buffer.from(JSON.stringify({})) }).cipherTextBlob,
          orgId,
          createdByActorType: "user"
        })
        .returning("id");
      await h.db(TableName.AlertChannelMembership).insert({ alertId: alert.id, channelId: channel.id });
      await h.db(TableName.AlertChannelRecipient).insert({
        channelId: channel.id,
        principalType: AlertPrincipalType.User,
        principalId: recipientUserId
      });
    };

    return { gateway, events, alerting, mailer, createEmailAlert };
  };

  test("should email the recipient of an org-wide gateway alert when a gateway goes offline", async () => {
    // Setup
    const { gateway, events, alerting, mailer, createEmailAlert } = build();
    const org = await h.factories.organization();
    const recipient = await h.factories.user();
    await h.factories.orgMembership({ orgId: org.id, userId: recipient.id });
    await createEmailAlert(org.id, recipient.id);
    const name = `gw-${randomId()}`;
    // Probed directly two hours ago and silent since.
    const [down] = await h
      .db(TableName.GatewayV2)
      .insert({
        orgId: org.id,
        name,
        directAddress: "gw.internal:8443",
        directHeartbeat: new Date(Date.now() - 2 * 60 * 60 * 1000),
        heartbeatTTL: 180
      })
      .returning("id");

    // Action
    await gateway.gatewayHealthService.notifyOfflineGateways();
    await events.eventDeliveryService.drain(alerting.alertEventConsumer.name);

    // Assert
    const emails = mailer.sent.filter((mail) => JSON.stringify(mail.substitutions).includes(down.id as string));
    expect(emails).toHaveLength(1);
    expect(emails[0].recipients).toEqual([recipient.email]);
    expect(JSON.stringify(emails[0].substitutions)).toContain(name);
  });
});
