import { randomUUID } from "node:crypto";

import { z } from "zod";

import { FakeMailer } from "@app/domains/lib/mail/testing/fake-mailer";
import { buildAccessControl } from "@app/domains/platform/access-control/ce/testing/build-access-control";
import { FakeOrgPermissionService } from "@app/domains/platform/organizations/ce/testing/fake-org-permission-service";
import { FakeProjectsService } from "@app/domains/platform/projects/ce/testing/fake-projects-service";
import { TUserRecord, User } from "@app/domains/platform/user-accounts/ce/module";
import { buildUserAccounts } from "@app/domains/platform/user-accounts/ce/testing/build-user-accounts";
import { FakeChatDeliveryService } from "@app/domains/platform/workflow-integrations/ce/testing/fake-chat-delivery-service";
import { FakeWorkflowIntegrationService } from "@app/domains/platform/workflow-integrations/ce/testing/fake-workflow-integration-service";

import { AlertTriggerType } from "../models/enums";
import { AlertChannelService } from "../services/alert-channels/service";
import { buildAlertChannelSenders } from "../services/channels/senders";
import { TAlertPayload, TAlertPermissionInput, TResourceAlertProvider } from "../services/dependencies";
import { AlertProviderRegistry } from "../services/provider-registry/registry";
import { FakeAlertChannelCiphers } from "./fake-alert-channel-ciphers";
import { FakeIncidentIoClient } from "./fake-incident-io-client";
import { FakeMicrosoftTeamsWebhookClient } from "./fake-microsoft-teams-webhook-client";
import { FakePagerDutyClient } from "./fake-pagerduty-client";
import { FakeSlackWebhookClient } from "./fake-slack-webhook-client";
import { FakeWebhookClient } from "./fake-webhook-client";
import { InMemoryAlertingStores } from "./in-memory-alerting-stores";

export const SCHEDULED_EVENT = "test.resource.expiration";
export const OPENED_EVENT = "test.resource.opened";

// The one resource type the alert_unique_single_per_event index leaves out.
export const MULTIPLE_ALERTS_RESOURCE_TYPE = "cert-manager.application";

export type TProviderCalls = {
  permissions: TAlertPermissionInput[];
  gatedChannelTypes: string[][];
  conditionScopes: {
    projectId?: string | null;
    resourceId?: string | null;
    condition: unknown;
    previousCondition?: unknown;
  }[];
};

// A provider with a scheduled event that needs a condition and an event-triggered one that takes none. `overrides`
// replaces any member, such as assertPermission to refuse.
export const testAlertProvider = (
  resourceType: string,
  overrides: Partial<TResourceAlertProvider> = {}
): { provider: TResourceAlertProvider; calls: TProviderCalls } => {
  const calls: TProviderCalls = { permissions: [], gatedChannelTypes: [], conditionScopes: [] };
  const provider: TResourceAlertProvider = {
    resourceType,
    events: [
      {
        key: SCHEDULED_EVENT,
        triggerType: AlertTriggerType.Scheduled,
        conditionSchema: z.object({ alertBefore: z.string() })
      },
      { key: OPENED_EVENT, triggerType: AlertTriggerType.Event, conditionSchema: z.object({}).strict().nullish() }
    ],
    findScheduledTargets: async () => [],
    findEventTargets: async () => [],
    buildViewUrl: async () => "https://app.infisical.com/x",
    buildPayload: () => ({}) as TAlertPayload,
    targetId: () => "t",
    assertPermission: async (input) => {
      calls.permissions.push(input);
    },
    assertResourceInScope: async () => {},
    assertChannelTypesAllowed: async ({ channelTypes }) => {
      calls.gatedChannelTypes.push(channelTypes);
    },
    assertConditionInScope: async ({ projectId, resourceId, condition, previousCondition }) => {
      calls.conditionScopes.push({ projectId, resourceId, condition, previousCondition });
    },
    ...overrides
  };
  if (overrides.assertPermission) {
    const refuse = overrides.assertPermission;
    provider.assertPermission = async (input) => {
      calls.permissions.push(input);
      await refuse(input);
    };
  }
  return { provider, calls };
};

const accountRecord = (overrides: Partial<TUserRecord> = {}) => {
  const id = overrides.id ?? randomUUID();
  return {
    id,
    email: `${id}@example.com`,
    username: `${id}@example.com`,
    firstName: null,
    isGhost: false,
    isAccepted: true,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides
  };
};

export const account = (overrides: Partial<TUserRecord> = {}) => User.restore(accountRecord(overrides) as TUserRecord);

// User Accounts over in-memory stores. addAccount seeds a user with account()'s defaults.
export const buildUserDirectory = (access = buildAccessControl()) => {
  const { userService, userStore } = buildUserAccounts({
    membershipService: access.membershipService,
    groupService: access.groupService,
    orgPermissionService: new FakeOrgPermissionService()
  });
  const addAccount = (overrides: Partial<TUserRecord> = {}) => User.restore(userStore.add(accountRecord(overrides)));
  return { userService, addAccount };
};

// Every project is live except the ones in `pendingDeletion`.
export const projectsAwaitingDeletion = (pendingDeletion: Set<string> = new Set()) => {
  const projectsService = new FakeProjectsService();
  projectsService.listLiveProjectIds = async (ids) => new Set(ids.filter((id) => !pendingDeletion.has(id)));
  return projectsService;
};

// The real channel service over fake clients, with a membership lookup where every user and group added with
// addMember is in every scope.
export const buildAlertChannelServiceFixture = () => {
  const stores = new InMemoryAlertingStores();
  const registry = new AlertProviderRegistry();
  const ciphers = new FakeAlertChannelCiphers();
  const members = { userIds: new Set<string>(), groupIds: new Set<string>() };
  const access = buildAccessControl();
  const { userService, addAccount } = buildUserDirectory(access);

  const { membershipService } = access;
  membershipService.findPrincipalsInScopes = async ({ scopes }) =>
    scopes.map((scope) => ({
      orgId: scope.orgId,
      projectId: scope.projectId,
      userIds: new Set(scope.userIds.filter((id) => members.userIds.has(id))),
      groupIds: new Set(scope.groupIds.filter((id) => members.groupIds.has(id)))
    }));
  const emailDomainService = { listVerifiedDomains: async () => ["example.com"] };

  const senders = buildAlertChannelSenders({
    mailer: new FakeMailer(),
    slackWebhookClient: new FakeSlackWebhookClient(),
    microsoftTeamsWebhookClient: new FakeMicrosoftTeamsWebhookClient(),
    webhookClient: new FakeWebhookClient(),
    pagerDutyClient: new FakePagerDutyClient(),
    incidentIoClient: new FakeIncidentIoClient(),
    chatDeliveryService: new FakeChatDeliveryService(),
    workflowIntegrationService: new FakeWorkflowIntegrationService(),
    ciphers,
    alertSlackMessageStore: stores.alertSlackMessageStore,
    allowHttpWebhooks: false,
    isCloud: false
  });
  const alertChannelService = new AlertChannelService(
    senders,
    new FakeOrgPermissionService(),
    membershipService,
    userService,
    emailDomainService,
    projectsAwaitingDeletion()
  );

  const addMember = (id: string = randomUUID()) => {
    addAccount({ id });
    members.userIds.add(id);
    return id;
  };

  return { stores, registry, ciphers, alertChannelService, addMember, members };
};
