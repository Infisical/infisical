import { TableName } from "@app/db/schemas";
import { emailDomainDALFactory } from "@app/ee/services/email-domain/email-domain-dal";
import { userGroupMembershipDALFactory } from "@app/ee/services/group/user-group-membership-dal";
import { crypto } from "@app/lib/crypto";
import { encryptChannelConfig, getAlertChannelCipher } from "@app/services/alert/alert-channel-crypto-fns";
import { alertChannelDALFactory } from "@app/services/alert/alert-channel-dal";
import { alertChannelRecipientDALFactory } from "@app/services/alert/alert-channel-recipient-dal";
import { AlertChannelType } from "@app/services/alert/alert-channel-types";
import { alertDALFactory } from "@app/services/alert/alert-dal";
import { alertEngineFactory } from "@app/services/alert/alert-engine";
import { ALERT_EVENT_CONSUMER, alertEventConsumerFactory } from "@app/services/alert/alert-event-consumer";
import { alertHistoryDALFactory } from "@app/services/alert/alert-history-dal";
import { alertProviderRegistryFactory } from "@app/services/alert/alert-provider-registry";
import { alertRecipientResolverFactory } from "@app/services/alert/alert-recipient-resolver";
import { alertSlackMessageDALFactory } from "@app/services/alert/alert-slack-message-dal";
import { AlertPrincipalType, AlertTriggerType } from "@app/services/alert/alert-types";
import { gatewayAlertProviderFactory } from "@app/services/alert/providers/gateway-alert-provider";
import { groupProjectDALFactory } from "@app/services/group-project/group-project-dal";
import { orgDALFactory } from "@app/services/org/org-dal";
import { projectMembershipDALFactory } from "@app/services/project-membership/project-membership-dal";
import { projectDALFactory } from "@app/services/project/project-dal";
import { userDALFactory } from "@app/services/user/user-dal";

import { InMemoryKeyStore } from "./lib/key-store/testing/in-memory-key-store";
import { FakeMailer } from "./lib/mail/testing/fake-mailer";
import { randomId, setupIntegration } from "./lib/testing/integration";
import { EventsModule } from "./platform/events/ce/module";
import { GATEWAY_OFFLINE_EVENT, GATEWAY_RESOURCE_TYPE } from "./platform/gateway/ce/module";
import { GatewayEeModule } from "./platform/gateway/ee/module";
import { FakeInAppNotificationService } from "./platform/in-app-notifications/ce/testing/fake-in-app-notification-service";
import { FakeKmsCore } from "./platform/kms-core/ce/testing/fake-kms-core";
import { FakeLicenseService } from "./platform/license/ce/testing/fake-license-service";
import { FakeOrgPermissionService } from "./platform/organizations/ce/testing/fake-org-permission-service";
import { FakeOrganizationsService } from "./platform/organizations/ce/testing/fake-organizations-service";
import { ResourceAuthEeModule } from "./platform/resource-auth/ee/module";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

// The gateway alert provider builds its view link from SITE_URL.
vi.mock("@app/lib/config/env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/config/env")>()),
  getConfig: () => ({ SITE_URL: "https://app.integration.test" })
}));

const notUsed = async (): Promise<never> => {
  throw new Error("not used by the offline alert path");
};

type TSentMail = { recipients: string[]; substitutions: unknown };

// From the gateway health check to the email an org-wide gateway alert sends: the Gateway domain's claim and event,
// the outbox, and the real alert consumer, engine, recipient resolution and email channel. Only mail is captured.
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
        revokeServerAdmin: notUsed
      },
      membershipService: { listUserRoleAssignmentsInOrgs: async () => [] },
      userService: { listUsersByIds: async () => [] },
      resourceAuthMethodService: resourceAuth.resourceAuthMethodService,
      resourceLoginService: resourceAuth.resourceLoginService,
      resourceTokenService: resourceAuth.resourceTokenService
    });

    const alertProviderRegistry = alertProviderRegistryFactory();
    alertProviderRegistry.register(
      gatewayAlertProviderFactory({
        gatewayReadService: gateway.gatewayReadService,
        orgPermissionService: new FakeOrgPermissionService()
      })
    );
    const sent: TSentMail[] = [];
    const alertEngine = alertEngineFactory({
      alertChannelDAL: alertChannelDALFactory(h.db),
      alertChannelRecipientDAL: alertChannelRecipientDALFactory(h.db),
      alertHistoryDAL: alertHistoryDALFactory(h.db),
      alertProviderRegistry,
      alertRecipientResolver: alertRecipientResolverFactory({
        userDAL: userDALFactory(h.db),
        userGroupMembershipDAL: userGroupMembershipDALFactory(h.db),
        orgDAL: orgDALFactory(h.db),
        projectDAL: projectDALFactory(h.db),
        projectMembershipDAL: projectMembershipDALFactory(h.db),
        groupProjectDAL: groupProjectDALFactory(h.db),
        emailDomainDAL: emailDomainDALFactory(h.db)
      }),
      kmsDataKeyService: kms.kmsDataKeyService,
      smtpService: {
        sendMail: async (mail: TSentMail) => {
          sent.push(mail);
          return { rejected: [] };
        }
      } as never,
      slackIntegrationDAL: {} as never,
      alertSlackMessageDAL: alertSlackMessageDALFactory(h.db),
      alertMessageResolution: { resolveMessages: notUsed },
      eventEmitter: events.eventEmitterService,
      auditLogService: { createAuditLog: notUsed }
    });
    events.registerConsumer(
      alertEventConsumerFactory({ alertDAL: alertDALFactory(h.db), alertEngine, alertProviderRegistry })
    );

    // An org-wide gateway offline alert with one email channel addressed to one user.
    const createEmailAlert = async (orgId: string, recipientUserId: string) => {
      const { encryptor } = await getAlertChannelCipher(kms.kmsDataKeyService, { orgId, projectId: null });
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
          channelType: AlertChannelType.EMAIL,
          encryptedConfig: encryptChannelConfig({}, encryptor),
          orgId,
          createdByActorType: "user"
        })
        .returning("id");
      await h.db(TableName.AlertChannelMembership).insert({ alertId: alert.id, channelId: channel.id });
      await h.db(TableName.AlertChannelRecipient).insert({
        channelId: channel.id,
        principalType: AlertPrincipalType.USER,
        principalId: recipientUserId
      });
    };

    return { gateway, events, sent, createEmailAlert };
  };

  test("should email the recipient of an org-wide gateway alert when a gateway goes offline", async () => {
    // Setup
    const { gateway, events, sent, createEmailAlert } = build();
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
    await events.eventDeliveryService.drain(ALERT_EVENT_CONSUMER);

    // Assert
    const emails = sent.filter((mail) => JSON.stringify(mail.substitutions).includes(down.id as string));
    expect(emails).toHaveLength(1);
    expect(emails[0].recipients).toEqual([recipient.email]);
    expect(JSON.stringify(emails[0].substitutions)).toContain(name);
  });
});
