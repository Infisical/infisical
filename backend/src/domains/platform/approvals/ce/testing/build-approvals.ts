import { PermissionDeniedError } from "@app/domains/lib/errors";
import { FakeMailer } from "@app/domains/lib/mail/testing/fake-mailer";
import { FakeEventEmitterService } from "@app/domains/platform/events/ce/testing/fake-event-emitter-service";
import { FakeGatewayConnectionService } from "@app/domains/platform/gateway/ce/testing/fake-gateway-connection-service";
import { FakeGatewayRoutingService } from "@app/domains/platform/gateway/ce/testing/fake-gateway-routing-service";
import { FakeInAppNotificationService } from "@app/domains/platform/in-app-notifications/ce/testing/fake-in-app-notification-service";
import { FakeKmsCore } from "@app/domains/platform/kms-core/ce/testing/fake-kms-core";
import { FakeOrgPermissionService } from "@app/domains/platform/organizations/ce/testing/fake-org-permission-service";
import { FakeOrganizationsService } from "@app/domains/platform/organizations/ce/testing/fake-organizations-service";
import { FakeProjectsService } from "@app/domains/platform/projects/ce/testing/fake-projects-service";
import { FakeChatDeliveryService } from "@app/domains/platform/workflow-integrations/ce/testing/fake-chat-delivery-service";
import { FakeWorkflowIntegrationService } from "@app/domains/platform/workflow-integrations/ce/testing/fake-workflow-integration-service";

import { DelegatedApprovalPolicyType } from "../models/delegated-enums";
import { ApprovalsModule } from "../module";
import { TApprovalsBlocklist, TApprovalType } from "../services/dependencies";
import { ApprovalsSeeder } from "./approvals-fixture";
import { FakeApprovalNotifier } from "./fake-approval-notifier";
import { FakeApprovalSlackDecisionPorts } from "./fake-approval-slack-decision-ports";
import { FakeApprovalType } from "./fake-approval-type";
import { FakeApproverDirectory } from "./fake-approver-directory";
import { FakeAutoApprovalService } from "./fake-auto-approval-service";
import { FakeDelegatedApprovalLegacyPorts } from "./fake-delegated-approval-legacy-ports";
import { FakeDelegatedApprovalProvider } from "./fake-delegated-approval-provider";
import { FakeDelegatedConnections } from "./fake-delegated-connections";
import { InMemoryApprovalsStores } from "./in-memory-approvals-stores";

// The real module over in-memory stores, with fake legacy ports and a fake directory of groups and users. The org
// permission check admits an actor into its own org only. No project permission is wired: FakeApprovalType gates
// everything itself, so a test that reaches the project check fails loudly.
// Delegated approval runs against a fake ServiceNow, fake connections, fake projects and a real data key service over
// in-memory stores.
export const buildApprovals = ({
  now,
  types,
  siteUrl = "https://infisical.example.com"
}: { now?: () => Date; types?: TApprovalType[]; siteUrl?: string } = {}) => {
  const memory = new InMemoryApprovalsStores(now);
  const directory = new FakeApproverDirectory();
  const events = new FakeEventEmitterService();
  const notifier = new FakeApprovalNotifier();
  const engine = new FakeAutoApprovalService();
  const serviceNow = new FakeDelegatedApprovalProvider();
  const connections = new FakeDelegatedConnections();
  const delegatedPorts = new FakeDelegatedApprovalLegacyPorts();
  const projects = new FakeProjectsService();
  const kms = new FakeKmsCore();
  const organizations = new FakeOrganizationsService();
  const workflowIntegrations = new FakeWorkflowIntegrationService();
  const chatDelivery = new FakeChatDeliveryService();
  const slackDecisionPorts = new FakeApprovalSlackDecisionPorts();
  // Alert providers by resource type; the Slack DM close rewrite takes its wording from their messageResolver.
  const alertProviders = new Map<string, { messageResolver?: unknown }>();
  // Event types that close a request's messages.
  const closingEventTypes = new Set<string>();
  // Users and orgs the blocklist refuses.
  const blocked = new Set<string>();
  const blocklist: TApprovalsBlocklist = {
    findBlock: ({ orgIds, userId }) =>
      [...orgIds, userId].some((id) => id !== undefined && blocked.has(id)) ? { message: "Blocked" } : null
  };
  const orgPermissionService = new FakeOrgPermissionService();
  orgPermissionService.getOrgPermission = async ({ actor, orgId }) => {
    if (orgId && orgId !== actor.org.id) {
      throw new PermissionDeniedError({ message: "You are not a member of this organization" });
    }
    return {} as never;
  };

  const module = new ApprovalsModule({
    transactionRunner: memory.transactionRunner,
    stores: memory.stores,
    eventEmitterService: events,
    orgPermissionService,
    projectPermissionService: {
      getProjectPermission: async () => {
        throw new Error("buildApprovals has no project permission service; gate the type instead");
      }
    },
    groupService: directory.groupService,
    groupMemberService: directory.groupMemberService,
    membershipService: directory.membershipService,
    userService: directory.userService,
    projectsService: projects,
    connectionAccessService: connections,
    gatewayConnectionService: new FakeGatewayConnectionService(),
    gatewayRoutingService: new FakeGatewayRoutingService(),
    kmsDataKeyService: kms.kmsDataKeyService,
    organizationsService: organizations,
    workflowIntegrationService: workflowIntegrations,
    chatDeliveryService: chatDelivery,
    inAppNotificationService: new FakeInAppNotificationService(),
    mailer: new FakeMailer(),
    isSmtpConfigured: true,
    notificationService: notifier,
    alertProviderRegistry: {
      get: (resourceType) => alertProviders.get(resourceType) as never,
      messageClosingKeys: () => closingEventTypes
    },
    blocklist,
    siteUrl,
    delegatedApprovalProviders: { [DelegatedApprovalPolicyType.ServiceNow]: serviceNow },
    autoApprovalService: engine,
    now
  });
  module.registerLegacyPorts({
    aiJudge: {
      getOrgAiModel: async () => null,
      runJudge: async () => {
        throw new Error("buildApprovals has no AI judge");
      }
    },
    devicePostureJudge: () => ({ checks: [], error: "buildApprovals has no device posture judge" }),
    delegatedApproval: delegatedPorts,
    slackDecisions: slackDecisionPorts
  });
  const registered = types ?? [new FakeApprovalType()];
  registered.forEach((type) => module.registerType(type));
  module.start();

  return {
    module,
    policies: module.approvalPolicyService,
    requests: module.approvalRequestService,
    decisions: module.approvalDecisionService,
    grants: module.approvalGrantService,
    lifecycle: module.approvalLifecycleService,
    access: module.approvalAccessService,
    revisableReviews: module.approvalRevisableReviewService,
    memory,
    stores: memory.stores,
    seed: new ApprovalsSeeder(memory),
    directory,
    events,
    notifier,
    engine,
    serviceNow,
    connections,
    delegatedPorts,
    projects,
    kms,
    organizations,
    workflowIntegrations,
    chatDelivery,
    slackDecisionPorts,
    alertProviders,
    closingEventTypes,
    blocked
  };
};
