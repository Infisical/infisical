import { randomUUID } from "node:crypto";

import { describe, expect, test, vi } from "vitest";

import { PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { FakeMailer } from "@app/domains/lib/mail/testing/fake-mailer";
import { ActorPermission, TMembershipService } from "@app/domains/platform/access-control/ce/module";
import { buildAccessControl } from "@app/domains/platform/access-control/ce/testing/build-access-control";
import {
  OrgPermissionActions,
  OrgPermissionGroupActions,
  OrgPermissionMemberActions,
  OrgPermissionSubjects
} from "@app/domains/platform/organizations/ce/module";
import {
  actorContext,
  actorOrg,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { FakeOrgPermissionService } from "@app/domains/platform/organizations/ce/testing/fake-org-permission-service";
import { TUserRecord } from "@app/domains/platform/user-accounts/ce/module";
import { WorkflowIntegration } from "@app/domains/platform/workflow-integrations/ce/module";
import { FakeChatDeliveryService } from "@app/domains/platform/workflow-integrations/ce/testing/fake-chat-delivery-service";
import { FakeWorkflowIntegrationService } from "@app/domains/platform/workflow-integrations/ce/testing/fake-workflow-integration-service";
import { slackIntegration } from "@app/domains/platform/workflow-integrations/ce/testing/workflow-integration-fixture";

import { AlertChannel } from "../../models/alert-channel";
import { ChannelRecipients } from "../../models/channel-recipients";
import { AlertChannelType, AlertPrincipalType, WebhookAuthType } from "../../models/enums";
import { buildUserDirectory, projectsAwaitingDeletion } from "../../testing/alert-services-fixture";
import { FakeAlertChannelCiphers } from "../../testing/fake-alert-channel-ciphers";
import { FakeIncidentIoClient } from "../../testing/fake-incident-io-client";
import { FakeMicrosoftTeamsWebhookClient } from "../../testing/fake-microsoft-teams-webhook-client";
import { FakePagerDutyClient } from "../../testing/fake-pagerduty-client";
import { FakeSlackWebhookClient } from "../../testing/fake-slack-webhook-client";
import { FakeWebhookClient } from "../../testing/fake-webhook-client";
import { InMemoryAlertSlackMessageStore } from "../../testing/in-memory-alert-slack-message-store";
import { buildAlertChannelSenders } from "../channels/senders";
import { TAlertChannelCipher, TAlertRecipientScope } from "../dependencies";
import { applyChannelChange } from "../helpers/alert-writes";
import { AlertChannelService, TChannelWriteScope } from "./service";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const ORG_ID = randomUUID();
const PROJECT_ID = randomUUID();
const INTEGRATION_ID = randomUUID();
const OTHER_INTEGRATION_ID = randomUUID();

const SLACK_WEBHOOK_URL = "https://hooks.slack.com/services/T/B/x";
const WEBHOOK_URL = "https://example.com/hook";

const slackAppConfig = (workflowIntegrationId = INTEGRATION_ID) => ({
  workflowIntegrationId,
  channels: [{ id: "C0123ABCD", name: "team-payments" }]
});

const readSettings = ActorPermission.of({
  rules: [{ action: [OrgPermissionActions.Read], subject: OrgPermissionSubjects.Settings }],
  usesNewPrivilegeSystem: true
}) as never;

const noPermissions = ActorPermission.of({ rules: [], usesNewPrivilegeSystem: true }) as never;

const setup = ({ canReadSettings = true, permission }: { canReadSettings?: boolean; permission?: never } = {}) => {
  const workflowIntegrationService = new FakeWorkflowIntegrationService();
  [INTEGRATION_ID, OTHER_INTEGRATION_ID].forEach((id) =>
    workflowIntegrationService.add(WorkflowIntegration.restore({ ...slackIntegration({ orgId: ORG_ID }).toJSON(), id }))
  );
  const senders = buildAlertChannelSenders({
    mailer: new FakeMailer(),
    slackWebhookClient: new FakeSlackWebhookClient(),
    microsoftTeamsWebhookClient: new FakeMicrosoftTeamsWebhookClient(),
    webhookClient: new FakeWebhookClient(),
    pagerDutyClient: new FakePagerDutyClient(),
    incidentIoClient: new FakeIncidentIoClient(),
    chatDeliveryService: new FakeChatDeliveryService(),
    workflowIntegrationService,
    ciphers: new FakeAlertChannelCiphers(),
    alertSlackMessageStore: new InMemoryAlertSlackMessageStore(() => null),
    allowHttpWebhooks: false,
    isCloud: false
  });

  const orgPermissionService = new FakeOrgPermissionService();
  const permissionLookups: string[] = [];
  orgPermissionService.getOrgPermission = async ({ actor }) => {
    permissionLookups.push(actor.principal.id);
    if (permission) return permission;
    return canReadSettings ? readSettings : noPermissions;
  };

  const members = { userIds: new Set<string>(), groupIds: new Set<string>() };
  const scopeLookups: Parameters<TMembershipService["findPrincipalsInScopes"]>[0]["scopes"] = [];
  const access = buildAccessControl();
  const { membershipService } = access;
  membershipService.findPrincipalsInScopes = async ({ scopes }) =>
    scopes.map((scope) => {
      scopeLookups.push(scope);
      return {
        orgId: scope.orgId,
        projectId: scope.projectId,
        userIds: new Set(scope.userIds.filter((id) => members.userIds.has(id))),
        groupIds: new Set(scope.groupIds.filter((id) => members.groupIds.has(id)))
      };
    });
  const deletingProjectIds = new Set<string>();
  const projectsService = projectsAwaitingDeletion(deletingProjectIds);
  const { userService, addAccount } = buildUserDirectory(access);

  const verifiedDomains: string[] = ["example.com"];
  const emailDomainService = { listVerifiedDomains: async () => verifiedDomains };

  const service = new AlertChannelService(
    senders,
    orgPermissionService,
    membershipService,
    userService,
    emailDomainService,
    projectsService
  );

  const addMember = (overrides: Partial<TUserRecord> = {}) => {
    const user = addAccount(overrides);
    members.userIds.add(user.id);
    return user;
  };

  return {
    service,
    permissionLookups,
    scopeLookups,
    members,
    addAccount,
    addMember,
    verifiedDomains,
    deletingProjectIds
  };
};

const actor = () => actorContext({ principal: userPrincipal(), org: actorOrg({ id: ORG_ID }) });

const ciphers = new FakeAlertChannelCiphers();
const cipher = (): Promise<TAlertChannelCipher> => ciphers.forScope({ orgId: ORG_ID, projectId: PROJECT_ID });

const projectScope: TAlertRecipientScope = { projectId: PROJECT_ID, allowEmailAddresses: true };

const writeScope = async (overrides: Partial<TChannelWriteScope> = {}): Promise<TChannelWriteScope> => ({
  actor: actor(),
  orgId: ORG_ID,
  projectId: PROJECT_ID,
  recipientScope: projectScope,
  cipher: await cipher(),
  ...overrides
});

const savedChannel = (channelType: AlertChannelType, config: Record<string, unknown>, workflowIntegrationId = null) =>
  AlertChannel.restore({
    id: randomUUID(),
    orgId: ORG_ID,
    projectId: PROJECT_ID,
    name: "saved",
    channelType,
    encryptedConfig: FakeAlertChannelCiphers.encode(config),
    workflowIntegrationId,
    enabled: true,
    createdByActorId: randomUUID(),
    createdByActorType: "user",
    recipients:
      channelType === AlertChannelType.Email
        ? [{ principalType: AlertPrincipalType.Email, principalId: "ops@example.com" }]
        : [],
    createdAt: new Date(),
    updatedAt: new Date()
  });

const decrypt = (encryptedConfig: Buffer) => JSON.parse(encryptedConfig.toString()) as Record<string, unknown>;

describe("AlertChannelService.prepareCreate", () => {
  test("should encrypt the parsed config and record the actor as creator", async () => {
    // Setup
    const { service } = setup();
    const scope = await writeScope();

    // Action
    const channel = await service.prepareCreate(
      { name: "hook", channelType: AlertChannelType.Webhook, config: { url: WEBHOOK_URL, unknown: "dropped" } },
      scope
    );

    // Assert
    expect(decrypt(channel.encryptedConfig)).toEqual({ url: WEBHOOK_URL });
    expect(channel).toMatchObject({
      orgId: ORG_ID,
      projectId: PROJECT_ID,
      name: "hook",
      enabled: true,
      workflowIntegrationId: null,
      createdByActorId: scope.actor.principal.id,
      createdByActorType: scope.actor.principal.type
    });
  });

  test("should record the given creator for a channel added to a saved alert", async () => {
    // Setup
    const { service } = setup();
    const creatorId = randomUUID();

    // Action
    const channel = await service.prepareCreate(
      { name: "slack", channelType: AlertChannelType.Slack, config: { webhookUrl: SLACK_WEBHOOK_URL } },
      await writeScope({ createdBy: { actorId: creatorId, actorType: "identity" } })
    );

    // Assert
    expect(channel).toMatchObject({ createdByActorId: creatorId, createdByActorType: "identity" });
  });

  test("should refuse an unknown channel type", async () => {
    // Setup
    const { service } = setup();

    // Action
    const result = service.prepareCreate(
      { name: "x", channelType: "carrier-pigeon" as AlertChannelType },
      await writeScope()
    );

    // Assert
    await expect(result).rejects.toThrow(new RuleViolationError({ message: "Unknown channel type 'carrier-pigeon'" }));
  });

  test("should refuse recipients on a channel that takes none before parsing its config", async () => {
    // Setup
    const { service } = setup();

    // Action
    const result = service.prepareCreate(
      {
        name: "hook",
        channelType: AlertChannelType.Webhook,
        config: {},
        recipients: [{ principalType: AlertPrincipalType.Email, principalId: "ops@example.com" }]
      },
      await writeScope()
    );

    // Assert
    await expect(result).rejects.toThrow("webhook channels do not take recipients");
  });

  test("should require a recipient on an email channel", async () => {
    // Setup
    const { service } = setup();

    // Action
    const result = service.prepareCreate({ name: "mail", channelType: AlertChannelType.Email }, await writeScope());

    // Assert
    await expect(result).rejects.toThrow("email channels require at least one recipient");
  });

  test("should name the config's problems", async () => {
    // Setup
    const { service } = setup();

    // Action
    const result = service.prepareCreate(
      { name: "slack", channelType: AlertChannelType.Slack, config: { webhookUrl: "https://evil.com/x" } },
      await writeScope()
    );

    // Assert
    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    await expect(result).rejects.toThrow(/^Invalid slack channel config: /);
  });

  test("should store a Slack app channel's integration", async () => {
    // Setup
    const { service } = setup();

    // Action
    const channel = await service.prepareCreate(
      { name: "app", channelType: AlertChannelType.SlackApp, config: slackAppConfig() },
      await writeScope()
    );

    // Assert
    expect(channel.workflowIntegrationId).toBe(INTEGRATION_ID);
  });

  test("should refuse a Slack app channel to an actor who can't read org settings", async () => {
    // Setup
    const { service } = setup({ canReadSettings: false });

    // Action
    const result = service.prepareCreate(
      { name: "app", channelType: AlertChannelType.SlackApp, config: slackAppConfig() },
      await writeScope()
    );

    // Assert
    await expect(result).rejects.toThrow(
      new PermissionDeniedError({
        message:
          "Posting through a Slack integration needs permission to read organization settings. Ask an organization admin, or use a Slack webhook URL instead."
      })
    );
  });

  test("should refuse a Slack integration outside the org", async () => {
    // Setup
    const { service } = setup();
    const missing = randomUUID();

    // Action
    const result = service.prepareCreate(
      { name: "app", channelType: AlertChannelType.SlackApp, config: slackAppConfig(missing) },
      await writeScope()
    );

    // Assert
    await expect(result).rejects.toThrow(`Slack integration with ID '${missing}' was not found in this organization`);
  });

  test("should validate the recipients last", async () => {
    // Setup
    const { service } = setup();

    // Action
    const result = service.prepareCreate(
      {
        name: "mail",
        channelType: AlertChannelType.Email,
        recipients: [{ principalType: AlertPrincipalType.Email, principalId: "ops@elsewhere.com" }]
      },
      await writeScope()
    );

    // Assert
    await expect(result).rejects.toThrow(/Not on a verified domain: ops@elsewhere.com$/);
  });
});

describe("AlertChannelService.prepareChange", () => {
  test("should refuse changing a channel's type", async () => {
    // Setup
    const { service } = setup();
    const channel = savedChannel(AlertChannelType.Webhook, { url: WEBHOOK_URL });

    // Action
    const result = service.prepareChange(
      { name: "hook", channelType: AlertChannelType.Slack },
      channel,
      await writeScope()
    );

    // Assert
    await expect(result).rejects.toThrow(
      `Channel '${channel.id}' is a webhook channel and its type cannot be changed to slack`
    );
  });

  test("should change only what was given", async () => {
    // Setup
    const { service } = setup();
    const channel = savedChannel(AlertChannelType.Webhook, { url: WEBHOOK_URL });

    // Action
    const change = await service.prepareChange(
      { name: "renamed", channelType: AlertChannelType.Webhook, enabled: false },
      channel,
      await writeScope()
    );

    // Assert
    expect(change).toEqual({ channelId: channel.id, name: "renamed", enabled: false });
  });

  test("should keep a stored secret the update leaves out", async () => {
    // Setup
    const { service } = setup();
    const channel = savedChannel(AlertChannelType.Webhook, { url: WEBHOOK_URL, signingSecret: "s3cr3t" });

    // Action
    const change = await service.prepareChange(
      { name: "hook", channelType: AlertChannelType.Webhook, config: { url: WEBHOOK_URL } },
      channel,
      await writeScope()
    );

    // Assert
    expect(decrypt(change.config?.encryptedConfig as Buffer)).toEqual({ url: WEBHOOK_URL, signingSecret: "s3cr3t" });
    expect(change.config).not.toHaveProperty("workflowIntegrationId");
  });

  test("should refuse reusing saved credentials for a new URL", async () => {
    // Setup
    const { service } = setup();
    const channel = savedChannel(AlertChannelType.Webhook, {
      url: WEBHOOK_URL,
      authType: WebhookAuthType.Bearer,
      authCredentials: "abc"
    });

    // Action
    const result = service.prepareChange(
      {
        name: "hook",
        channelType: AlertChannelType.Webhook,
        config: { url: "https://other.example.com/hook", authType: WebhookAuthType.Bearer }
      },
      channel,
      await writeScope()
    );

    // Assert
    await expect(result).rejects.toThrow(/^Enter the authentication credentials again because the webhook URL changed/);
  });

  test("should not check the actor's permission for an unchanged Slack app config", async () => {
    // Setup
    const { service, permissionLookups } = setup({ canReadSettings: false });
    const channel = savedChannel(AlertChannelType.SlackApp, slackAppConfig(), INTEGRATION_ID as never);

    // Action
    const change = await service.prepareChange(
      { name: "app", channelType: AlertChannelType.SlackApp, config: slackAppConfig() },
      channel,
      await writeScope()
    );

    // Assert
    expect(permissionLookups).toEqual([]);
    expect(change.config).toBeDefined();
    expect(change.config).not.toHaveProperty("workflowIntegrationId");
  });

  test("should refuse a changed Slack app config to an actor who can't read org settings", async () => {
    // Setup
    const { service } = setup({ canReadSettings: false });
    const channel = savedChannel(AlertChannelType.SlackApp, slackAppConfig(), INTEGRATION_ID as never);

    // Action
    const result = service.prepareChange(
      { name: "app", channelType: AlertChannelType.SlackApp, config: slackAppConfig(OTHER_INTEGRATION_ID) },
      channel,
      await writeScope()
    );

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
  });

  test("should check and store a changed Slack integration", async () => {
    // Setup
    const { service } = setup();
    const channel = savedChannel(AlertChannelType.SlackApp, slackAppConfig(), INTEGRATION_ID as never);

    // Action
    const change = await service.prepareChange(
      { name: "app", channelType: AlertChannelType.SlackApp, config: slackAppConfig(OTHER_INTEGRATION_ID) },
      channel,
      await writeScope()
    );

    // Assert
    expect(change.config?.workflowIntegrationId).toBe(OTHER_INTEGRATION_ID);
  });

  test("should not let a deleted stored integration block an edit that keeps it", async () => {
    // Setup
    const { service } = setup();
    const deleted = randomUUID();
    const channel = savedChannel(AlertChannelType.SlackApp, slackAppConfig(deleted));
    const config = { ...slackAppConfig(deleted), channels: [{ id: "C0456EFGH", name: "security" }] };

    // Action
    const change = await service.prepareChange(
      { name: "app", channelType: AlertChannelType.SlackApp, config },
      channel,
      await writeScope()
    );

    // Assert
    expect(decrypt(change.config?.encryptedConfig as Buffer)).toEqual(config);
    expect(change.config).not.toHaveProperty("workflowIntegrationId");
  });

  test("should validate replaced recipients", async () => {
    // Setup
    const { service } = setup();
    const channel = savedChannel(AlertChannelType.Email, {});

    // Action
    const change = await service.prepareChange(
      {
        name: "mail",
        channelType: AlertChannelType.Email,
        recipients: [{ principalType: AlertPrincipalType.Email, principalId: "oncall@example.com" }]
      },
      channel,
      await writeScope()
    );
    const emptied = service.prepareChange(
      { name: "mail", channelType: AlertChannelType.Email, recipients: [] },
      channel,
      await writeScope()
    );

    // Assert
    expect(change.recipients?.toJSON()).toEqual([
      { principalType: AlertPrincipalType.Email, principalId: "oncall@example.com" }
    ]);
    await expect(emptied).rejects.toThrow("email channels require at least one recipient");
  });

  describe("webhook secrets", () => {
    const update = async (stored: Record<string, unknown>, config: Record<string, unknown>) => {
      const { service } = setup();
      const change = await service.prepareChange(
        { name: "hook", channelType: AlertChannelType.Webhook, config },
        savedChannel(AlertChannelType.Webhook, stored),
        await writeScope()
      );
      return decrypt(change.config?.encryptedConfig as Buffer);
    };
    const bearer = { url: WEBHOOK_URL, authType: WebhookAuthType.Bearer, authCredentials: "abc" };

    test("should keep the saved credentials when the update leaves them out", async () => {
      // Action
      const stored = await update(bearer, { url: WEBHOOK_URL, authType: WebhookAuthType.Bearer });

      // Assert
      expect(stored).toEqual(bearer);
    });

    test("should drop the old type's secret when the authentication type changes", async () => {
      // Action
      const stored = await update(bearer, {
        url: WEBHOOK_URL,
        authType: WebhookAuthType.Basic,
        basicUsername: "ops",
        basicPassword: "pw"
      });

      // Assert
      expect(stored).toEqual({
        url: WEBHOOK_URL,
        authType: WebhookAuthType.Basic,
        basicUsername: "ops",
        basicPassword: "pw"
      });
    });

    test("should remove authentication when the update has no type", async () => {
      // Action
      const stored = await update(bearer, { url: WEBHOOK_URL });

      // Assert
      expect(stored).toEqual({ url: WEBHOOK_URL });
    });

    test("should clear an optional secret sent empty", async () => {
      // Action
      const stored = await update(
        { url: WEBHOOK_URL, signingSecret: "s3cr3t" },
        { url: WEBHOOK_URL, signingSecret: "" }
      );

      // Assert
      expect(stored).toEqual({ url: WEBHOOK_URL });
    });

    test("should set a new secret sent with a value", async () => {
      // Action
      const stored = await update(
        { url: WEBHOOK_URL, signingSecret: "old" },
        { url: WEBHOOK_URL, signingSecret: "new" }
      );

      // Assert
      expect(stored.signingSecret).toBe("new");
    });
  });

  test("should refuse clearing a required secret", async () => {
    // Setup
    const { service } = setup();
    const channel = savedChannel(AlertChannelType.Slack, { webhookUrl: SLACK_WEBHOOK_URL });

    // Action
    const result = service.prepareChange(
      { name: "slack", channelType: AlertChannelType.Slack, config: { webhookUrl: "" } },
      channel,
      await writeScope()
    );

    // Assert
    await expect(result).rejects.toThrow(/^Invalid slack channel config/);
  });

  test("should let an actor without org settings access change a Slack webhook channel", async () => {
    // Setup
    const { service, permissionLookups } = setup({ canReadSettings: false });
    const channel = savedChannel(AlertChannelType.Slack, { webhookUrl: SLACK_WEBHOOK_URL });

    // Action
    const change = await service.prepareChange(
      {
        name: "slack",
        channelType: AlertChannelType.Slack,
        config: { webhookUrl: "https://hooks.slack.com/services/T/B/y" }
      },
      channel,
      await writeScope()
    );

    // Assert
    expect(decrypt(change.config?.encryptedConfig as Buffer)).toEqual({
      webhookUrl: "https://hooks.slack.com/services/T/B/y"
    });
    expect(permissionLookups).toEqual([]);
  });
});

describe("AlertChannelService.prepareCreate webhook config", () => {
  test("should store webhook header names trimmed", async () => {
    // Setup
    const { service } = setup();

    // Action
    const channel = await service.prepareCreate(
      {
        name: "hook",
        channelType: AlertChannelType.Webhook,
        config: { url: WEBHOOK_URL, headers: [{ key: " X-Env ", value: "prod" }] }
      },
      await writeScope()
    );

    // Assert
    expect(decrypt(channel.encryptedConfig).headers).toEqual([{ key: "X-Env", value: "prod" }]);
  });

  test("should record a platform creator with no actor id", async () => {
    // Setup
    const { service } = setup();

    // Action
    const channel = await service.prepareCreate(
      { name: "hook", channelType: AlertChannelType.Webhook, config: { url: WEBHOOK_URL } },
      await writeScope({ createdBy: { actorId: null, actorType: "platform" } })
    );

    // Assert
    expect(channel).toMatchObject({ createdByActorId: null, createdByActorType: "platform" });
  });
});

describe("applyChannelChange", () => {
  test("should apply every prepared field to the channel", () => {
    // Setup
    const channel = savedChannel(AlertChannelType.SlackApp, slackAppConfig(), INTEGRATION_ID as never);
    const encryptedConfig = FakeAlertChannelCiphers.encode(slackAppConfig(OTHER_INTEGRATION_ID));

    // Action
    applyChannelChange(channel, {
      channelId: channel.id,
      name: "renamed",
      enabled: false,
      config: { encryptedConfig, workflowIntegrationId: OTHER_INTEGRATION_ID }
    });

    // Assert
    expect(channel).toMatchObject({ name: "renamed", enabled: false, workflowIntegrationId: OTHER_INTEGRATION_ID });
    expect(channel.encryptedConfig).toEqual(encryptedConfig);
  });

  test("should keep the locked row's integration when the change leaves it out", () => {
    // Setup
    const channel = savedChannel(AlertChannelType.SlackApp, slackAppConfig());
    const encryptedConfig = FakeAlertChannelCiphers.encode(slackAppConfig());

    // Action
    applyChannelChange(channel, { channelId: channel.id, config: { encryptedConfig } });

    // Assert
    expect(channel.workflowIntegrationId).toBeNull();
  });

  test("should replace the recipients", () => {
    // Setup
    const channel = savedChannel(AlertChannelType.Email, {});
    const recipients = ChannelRecipients.restore([
      { principalType: AlertPrincipalType.Email, principalId: "new@example.com" }
    ]);

    // Action
    applyChannelChange(channel, { channelId: channel.id, recipients });

    // Assert
    expect(channel.recipients.toJSON()).toEqual(recipients.toJSON());
  });
});

describe("AlertChannelService.validateRecipients", () => {
  test("should refuse users of a project awaiting deletion without reading memberships", async () => {
    // Setup
    const { service, addMember, scopeLookups, deletingProjectIds } = setup();
    const user = addMember();
    deletingProjectIds.add(PROJECT_ID);

    // Action
    const validating = service.validateRecipients(ORG_ID, projectScope, [
      { principalType: AlertPrincipalType.User, principalId: user.id }
    ]);

    // Assert
    await expect(validating).rejects.toThrow(`Some users are not members of the project: ${user.id}`);
    expect(scopeLookups).toEqual([]);
  });

  test("should accept members of the project", async () => {
    // Setup
    const { service, addMember, members, scopeLookups } = setup();
    const user = addMember();
    const groupId = randomUUID();
    members.groupIds.add(groupId);
    const recipients = [
      { principalType: AlertPrincipalType.User, principalId: user.id },
      { principalType: AlertPrincipalType.Group, principalId: groupId }
    ];

    // Action
    const validated = await service.validateRecipients(ORG_ID, projectScope, recipients);

    // Assert
    expect(validated.toJSON()).toEqual(recipients);
    expect(scopeLookups).toEqual([{ orgId: ORG_ID, projectId: PROJECT_ID, userIds: [user.id], groupIds: [groupId] }]);
  });

  test("should look nothing up for email recipients alone", async () => {
    // Setup
    const { service, scopeLookups } = setup();

    // Action
    await service.validateRecipients(ORG_ID, projectScope, [
      { principalType: AlertPrincipalType.Email, principalId: "Ops@Example.COM" }
    ]);

    // Assert
    expect(scopeLookups).toEqual([]);
  });

  test("should name users outside the project", async () => {
    // Setup
    const { service, addAccount } = setup();
    const outsider = addAccount();

    // Action
    const result = service.validateRecipients(ORG_ID, projectScope, [
      { principalType: AlertPrincipalType.User, principalId: outsider.id }
    ]);

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({ message: `Some users are not members of the project: ${outsider.id}` })
    );
  });

  test("should treat a ghost user or an id with no account as outside the organization", async () => {
    // Setup
    const { service, addMember } = setup();
    const ghost = addMember({ isGhost: true });
    const unknown = randomUUID();

    // Action
    const result = service.validateRecipients(ORG_ID, { projectId: null, allowEmailAddresses: false }, [
      { principalType: AlertPrincipalType.User, principalId: ghost.id },
      { principalType: AlertPrincipalType.User, principalId: unknown }
    ]);

    // Assert
    await expect(result).rejects.toThrow(`Some users are not members of the organization: ${ghost.id}, ${unknown}`);
  });

  test("should name groups outside the project once the users pass", async () => {
    // Setup
    const { service, addMember } = setup();
    const user = addMember();
    const groupId = randomUUID();

    // Action
    const result = service.validateRecipients(ORG_ID, projectScope, [
      { principalType: AlertPrincipalType.User, principalId: user.id },
      { principalType: AlertPrincipalType.Group, principalId: groupId }
    ]);

    // Assert
    await expect(result).rejects.toThrow(`Some groups are not members of the project: ${groupId}`);
  });

  test("should refuse duplicates", async () => {
    // Setup
    const { service } = setup();

    // Action
    const result = service.validateRecipients(ORG_ID, projectScope, [
      { principalType: AlertPrincipalType.Email, principalId: "ops@example.com" },
      { principalType: AlertPrincipalType.Email, principalId: "OPS@example.com" }
    ]);

    // Assert
    await expect(result).rejects.toThrow("Duplicate recipients: OPS@example.com");
  });

  test("should refuse email addresses where the alert type takes none", async () => {
    // Setup
    const { service } = setup();

    // Action
    const result = service.validateRecipients(ORG_ID, { projectId: PROJECT_ID, allowEmailAddresses: false }, [
      { principalType: AlertPrincipalType.Email, principalId: "ops@example.com" }
    ]);

    // Assert
    await expect(result).rejects.toThrow("This alert type doesn't accept email address recipients");
  });

  test("should name malformed email addresses before checking domains", async () => {
    // Setup
    const { service } = setup();

    // Action
    const result = service.validateRecipients(ORG_ID, projectScope, [
      { principalType: AlertPrincipalType.Email, principalId: "not-an-email" },
      { principalType: AlertPrincipalType.Email, principalId: "ops@elsewhere.com" }
    ]);

    // Assert
    await expect(result).rejects.toThrow("Invalid email recipients: not-an-email");
  });

  test("should accept a verified domain regardless of case, and name the addresses off it", async () => {
    // Setup
    const { service, verifiedDomains } = setup();
    verifiedDomains.push("Corp.Example.org");

    // Action
    const accepted = await service.validateRecipients(ORG_ID, projectScope, [
      { principalType: AlertPrincipalType.Email, principalId: "ops@CORP.example.org" }
    ]);
    const refused = service.validateRecipients(ORG_ID, projectScope, [
      { principalType: AlertPrincipalType.Email, principalId: "a@elsewhere.com" },
      { principalType: AlertPrincipalType.Email, principalId: "b@example.com" }
    ]);

    // Assert
    expect(accepted.size).toBe(1);
    await expect(refused).rejects.toThrow(
      "Email recipients must use one of your organization's verified domains (Organization Settings > SSO > Email Domains). Not on a verified domain: a@elsewhere.com"
    );
  });

  test("should refuse project members recipients on an org alert", async () => {
    // Setup
    const { service } = setup();

    // Action
    const result = service.validateRecipients(ORG_ID, { projectId: null, allowEmailAddresses: true }, [
      { principalType: AlertPrincipalType.ProjectMembers, principalId: PROJECT_ID }
    ]);

    // Assert
    await expect(result).rejects.toThrow("All project members can only be notified by a project alert");
  });

  test("should accept the alert's own project members and refuse another project's", async () => {
    // Setup
    const { service, scopeLookups } = setup();

    // Action
    const own = await service.validateRecipients(ORG_ID, projectScope, [
      { principalType: AlertPrincipalType.ProjectMembers, principalId: PROJECT_ID }
    ]);
    const other = service.validateRecipients(ORG_ID, projectScope, [
      { principalType: AlertPrincipalType.ProjectMembers, principalId: randomUUID() }
    ]);

    // Assert
    expect(own.size).toBe(1);
    expect(scopeLookups).toEqual([]);
    await expect(other).rejects.toThrow("All project members must refer to the alert's own project");
  });

  test("should refuse project admins where the alert type takes none", async () => {
    // Setup
    const { service } = setup();

    // Action
    const result = service.validateRecipients(ORG_ID, projectScope, [
      { principalType: AlertPrincipalType.ProjectAdmins, principalId: PROJECT_ID }
    ]);

    // Assert
    await expect(result).rejects.toThrow("This alert type doesn't accept project admins as recipients");
  });
});

describe("AlertChannelService one email to all recipients", () => {
  const readMembers = ActorPermission.of({
    rules: [{ action: [OrgPermissionMemberActions.Read], subject: OrgPermissionSubjects.Member }],
    usesNewPrivilegeSystem: true
  }) as never;
  const readMembersAndGroups = ActorPermission.of({
    rules: [
      { action: [OrgPermissionMemberActions.Read], subject: OrgPermissionSubjects.Member },
      { action: [OrgPermissionGroupActions.Read], subject: OrgPermissionSubjects.Groups }
    ],
    usesNewPrivilegeSystem: true
  }) as never;
  const grouped = { sendOneEmailToAllRecipients: true };

  const emailChannel = (config: Record<string, unknown>, userId: string) =>
    AlertChannel.restore({
      id: randomUUID(),
      orgId: ORG_ID,
      projectId: PROJECT_ID,
      name: "mail",
      channelType: AlertChannelType.Email,
      encryptedConfig: FakeAlertChannelCiphers.encode(config),
      workflowIntegrationId: null,
      enabled: true,
      createdByActorId: randomUUID(),
      createdByActorType: "user",
      recipients: [{ principalType: AlertPrincipalType.User, principalId: userId }],
      createdAt: new Date(),
      updatedAt: new Date()
    });

  test("should refuse a grouped channel listing a member when the actor cannot read members", async () => {
    // Setup
    const { service, addMember } = setup({ permission: noPermissions });
    const user = addMember();

    // Action
    const result = service.prepareCreate(
      {
        name: "mail",
        channelType: AlertChannelType.Email,
        config: grouped,
        recipients: [{ principalType: AlertPrincipalType.User, principalId: user.id }]
      },
      await writeScope()
    );

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
  });

  test("should refuse a grouped channel listing a group when the actor can read members but not groups", async () => {
    // Setup
    const { service, members } = setup({ permission: readMembers });
    const groupId = randomUUID();
    members.groupIds.add(groupId);

    // Action
    const result = service.prepareCreate(
      {
        name: "mail",
        channelType: AlertChannelType.Email,
        config: grouped,
        recipients: [{ principalType: AlertPrincipalType.Group, principalId: groupId }]
      },
      await writeScope()
    );

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
  });

  test("should save a grouped channel listing a member and a group when the actor can read both", async () => {
    // Setup
    const { service, addMember, members } = setup({ permission: readMembersAndGroups });
    const user = addMember();
    const groupId = randomUUID();
    members.groupIds.add(groupId);

    // Action
    const channel = await service.prepareCreate(
      {
        name: "mail",
        channelType: AlertChannelType.Email,
        config: grouped,
        recipients: [
          { principalType: AlertPrincipalType.User, principalId: user.id },
          { principalType: AlertPrincipalType.Group, principalId: groupId }
        ]
      },
      await writeScope()
    );

    // Assert
    expect(decrypt(channel.encryptedConfig)).toEqual(grouped);
  });

  test("should not check permissions for a grouped channel of email addresses only", async () => {
    // Setup
    const { service, permissionLookups } = setup({ permission: noPermissions });

    // Action
    await service.prepareCreate(
      {
        name: "mail",
        channelType: AlertChannelType.Email,
        config: grouped,
        recipients: [{ principalType: AlertPrincipalType.Email, principalId: "ops@example.com" }]
      },
      await writeScope()
    );

    // Assert
    expect(permissionLookups).toEqual([]);
  });

  test("should refuse turning grouping on for stored members when the actor cannot read members", async () => {
    // Setup
    const { service, addMember } = setup({ permission: noPermissions });
    const channel = emailChannel({}, addMember().id);

    // Action
    const result = service.prepareChange(
      { name: "mail", channelType: AlertChannelType.Email, config: grouped },
      channel,
      await writeScope()
    );

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
  });

  test("should let any editor save a grouped channel whose recipients did not change", async () => {
    // Setup
    const { service, addMember, permissionLookups } = setup({ permission: noPermissions });
    const channel = emailChannel(grouped, addMember().id);

    // Action
    const change = await service.prepareChange(
      { name: "renamed", channelType: AlertChannelType.Email },
      channel,
      await writeScope()
    );

    // Assert
    expect(change).toMatchObject({ name: "renamed" });
    expect(permissionLookups).toEqual([]);
  });

  test("should refuse adding a member to a grouped channel when the actor cannot read members", async () => {
    // Setup
    const { service, addMember } = setup({ permission: noPermissions });
    const stored = addMember();
    const added = addMember();
    const channel = emailChannel(grouped, stored.id);

    // Action
    const result = service.prepareChange(
      {
        name: "mail",
        channelType: AlertChannelType.Email,
        recipients: [
          { principalType: AlertPrincipalType.User, principalId: stored.id },
          { principalType: AlertPrincipalType.User, principalId: added.id }
        ]
      },
      channel,
      await writeScope()
    );

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
  });
});

describe("AlertChannelService.toViews", () => {
  test("should replace each secret with a has<Field> flag", async () => {
    // Setup
    const { service } = setup();
    const channel = savedChannel(AlertChannelType.Webhook, {
      url: WEBHOOK_URL,
      signingSecret: "s3cr3t",
      authType: WebhookAuthType.Bearer,
      authCredentials: "abc"
    });

    // Action
    const [view] = service.toViews([channel], await cipher());

    // Assert
    expect(view).toMatchObject({ id: channel.id, name: "saved", channelType: AlertChannelType.Webhook, enabled: true });
    expect(view.config).toEqual({
      url: WEBHOOK_URL,
      authType: WebhookAuthType.Bearer,
      hasSigningSecret: true,
      hasAuthCredentials: true,
      hasBasicPassword: false,
      hasAuthHeaderValue: false
    });
  });

  test("should list a directed channel's recipients", async () => {
    // Setup
    const { service } = setup();
    const channel = savedChannel(AlertChannelType.Email, {});

    // Action
    const [view] = service.toViews([channel], await cipher());

    // Assert
    expect(view.recipients).toEqual([{ principalType: AlertPrincipalType.Email, principalId: "ops@example.com" }]);
  });
});
