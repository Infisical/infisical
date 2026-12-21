import { TDbClient } from "@app/db";
import { poolStoreConnection, singleStoreConnection } from "@app/domains/lib/data-access";
import type { TDomainMailer } from "@app/domains/lib/mail";
import { TransactionRunner, TTransactionRunner } from "@app/domains/lib/transactions";
import type {
  TGroupMemberService,
  TGroupService,
  TMembershipService
} from "@app/domains/platform/access-control/ce/module";
import type { TAiService } from "@app/domains/platform/ai/ce/module";
import type { TAlertProviderRegistry } from "@app/domains/platform/alerting/ce/module";
import type { TConnectionAccessService } from "@app/domains/platform/app-connections/ce/module";
import type { TEventConsumer, TEventEmitterService } from "@app/domains/platform/events/ce/module";
import type { TGatewayConnectionService, TGatewayRoutingService } from "@app/domains/platform/gateway/ce/module";
import type { TInAppNotificationService } from "@app/domains/platform/in-app-notifications/ce/module";
import type { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import type { TOrganizationsService, TOrgPermissionService } from "@app/domains/platform/organizations/ce/module";
import type { TProjectPermissionService, TProjectsService } from "@app/domains/platform/projects/ce/module";
import type { TUserService } from "@app/domains/platform/user-accounts/ce/module";
import type {
  TChatDeliveryService,
  TWorkflowIntegrationService
} from "@app/domains/platform/workflow-integrations/ce/module";

import { AUTO_APPROVAL_AI_TOOL_CATALOG } from "./clients/auto-approval-ai-tools";
import { AUTO_APPROVAL_PROVIDER_REGISTRY } from "./clients/auto-approval-providers";
import { ServiceNowApprovalClient } from "./clients/servicenow/client";
import { ApprovalGrantStore } from "./data-access/approval-grant-store";
import { ApprovalPolicyStore } from "./data-access/approval-policy-store";
import { ApprovalRequestStore } from "./data-access/approval-request-store";
import { ApprovalSlackMessageStore } from "./data-access/approval-slack-message-store";
import { PostgresApprovalsLocks } from "./data-access/approvals-locks";
import { AutoApprovalConfigStore } from "./data-access/auto-approval-config-store";
import { DelegatedApprovalPolicyStore } from "./data-access/delegated-approval-policy-store";
import { DelegatedApprovalRequestStore } from "./data-access/delegated-approval-request-store";
import { PolicySecretEnvironmentStore } from "./data-access/policy-secret-environment-store";
import { TAutoApprovalProviderRegistry } from "./models/auto-approval-types";
import { DelegatedApprovalPolicyType } from "./models/delegated-enums";
import { ApprovalAccessService, TApprovalAccessService } from "./services/access/service";
import { AutoApprovalService, TAutoApprovalService } from "./services/auto-approval/service";
import { ApprovalSlackDmResolutionConsumer } from "./services/consumers/approval-slack-dm-resolution-consumer";
import { DelegatedApprovalDecisionConsumer } from "./services/consumers/delegated-approval-decision-consumer";
import { DelegatedApprovalDispatchConsumer } from "./services/consumers/delegated-approval-dispatch-consumer";
import { PrivilegeGrantsDeletedConsumer } from "./services/consumers/privilege-grants-deleted-consumer";
import { ApprovalDecisionService, TApprovalDecisionService } from "./services/decisions/service";
import { DelegatedApprovalService, TDelegatedApprovalService } from "./services/delegated-approvals/service";
import {
  DelegatedApprovalCallbackService,
  TDelegatedApprovalCallbackService
} from "./services/delegated-callback/service";
import { DelegatedApprovalDecisionService } from "./services/delegated-decision/service";
import { DelegatedApprovalDispatchService } from "./services/delegated-dispatch/service";
import {
  TApprovalReads,
  TApprovalsBlocklist,
  TApprovalsLegacyPorts,
  TApprovalsStores,
  TApprovalScope,
  TApprovalType,
  TDelegatedApprovalProviders
} from "./services/dependencies";
import { ApprovalGrantService, TApprovalGrantService } from "./services/grants/service";
import { ApprovalContext, TApprovalsPoolStores } from "./services/helpers/approval-context";
import { LegacyPorts } from "./services/helpers/legacy-ports";
import { RequestDecorator } from "./services/helpers/request-decorator";
import { ApprovalLifecycleService, TApprovalLifecycleService } from "./services/lifecycle/service";
import { ApprovalNotificationService, TApprovalNotificationService } from "./services/notifications/service";
import { ApprovalPolicyService, TApprovalPolicyService } from "./services/policies/service";
import { ApprovalRequestService, TApprovalRequestService } from "./services/requests/service";
import { ApprovalRevisableReviewService, TApprovalRevisableReviewService } from "./services/revisable-reviews/service";
import { ApprovalSlackDecisionService, TApprovalSlackDecisionService } from "./services/slack-decisions/service";
import {
  ApprovalSlackDirectMessageService,
  TApprovalSlackDirectMessageService
} from "./services/slack-direct-messages/service";
import { ApprovalTypeRegistry } from "./services/type-registry/registry";

export {
  ApprovalAccessStatus,
  ApprovalAuditAction,
  ApprovalNotificationEvent,
  ApprovalPolicyScope,
  ApprovalPolicyType,
  ApprovalRequestApprovalDecision,
  ApprovalRequestClosure,
  isApprovalDecisionEvent,
  ApprovalRequestGrantStatus,
  ApprovalRequestStatus,
  ApprovalRequestStepStatus,
  ApproverType,
  CertRequestPolicyOperation,
  EnforcementLevel,
  PKI_APPROVAL_POLICY_TYPES,
  PolicyManagementAction,
  StepShortfallKind
} from "./models/enums";
export type {
  TApprovalActor,
  TApprovalApprover,
  TApprovalGrantLock,
  TApprovalGrantSpec,
  TApprovalGrantView,
  TApprovalNotification,
  TApprovalPolicyView,
  TApprovalReads,
  TApprovalRequestView,
  TApprovalScope,
  TApprovalSlackDirectMessage,
  TApprovalsBlocklist,
  TApprovalType,
  TAutoApprovalDevice,
  TReportApprovedActionFailure
} from "./services/dependencies";

export type {
  TApprovalPolicyService,
  TApprovalPolicyTransaction,
  TPolicyChangesInput
} from "./services/policies/service";
export type { TApprovalRequestService, TPreApproveInput } from "./services/requests/service";
export type { TApprovalAccessService, TApproverRoster, TAccessStatusResult } from "./services/access/service";
export type { TApprovalDecisionService } from "./services/decisions/service";
export type { TApprovalSlackDecisionService } from "./services/slack-decisions/service";
export type {
  TApprovalSlackDirectMessageService,
  TSendApprovalSlackDirectMessagesInput
} from "./services/slack-direct-messages/service";
export { APPROVAL_SLACK_DM_RESOLUTION_CONSUMER } from "./services/consumers/approval-slack-dm-resolution-consumer";
export type { TApprovalGrantService, TApprovalGrantTransaction } from "./services/grants/service";
export type { TApprovalLifecycleService, TApprovalLifecycleTransaction } from "./services/lifecycle/service";
export type {
  TApprovalRevisableReviewService,
  TRevisableReviewTransaction
} from "./services/revisable-reviews/service";
export type { TLiveApprovers, TReviewShortfall } from "./models/approval-request";
export type { TStepDecisionRecord } from "./models/request-step";
export { PolicyStep } from "./models/policy-step";
export type {
  TApprovalSlackDecisionLegacyPorts,
  TApprovalsLegacyPorts,
  TDelegatedApprovalDecisionNotifier,
  TDelegatedApprovalDispatchDetails,
  TDelegatedApprovalDispatchDetailsBuilder,
  TDelegatedApprovalLegacyPorts
} from "./services/dependencies";

export {
  DelegatedApprovalCallbackEvent,
  DelegatedApprovalDecision,
  DelegatedApprovalPolicyType,
  DelegatedApprovalRequestStatus
} from "./models/delegated-enums";
export { DelegatedApprovalRequestSchema, DelegatedApprovalSchema } from "./models/delegated-approval-details";
export type {
  TDelegatedApprovalProviderDetails,
  TDelegatedApprovalRequestDetails
} from "./models/delegated-approval-details";
export type { TDelegatedApprovalPolicyRecord } from "./models/delegated-approval-policy";
export type { TDelegatedApprovalRequestRecord } from "./models/delegated-approval-request";
export type {
  TDelegatedApprovalPolicyInput,
  TDelegatedApprovalService,
  TDelegatedApprovalTransaction
} from "./services/delegated-approvals/service";
export type { TDelegatedApprovalCallbackService } from "./services/delegated-callback/service";
export {
  assertDelegatedApprovalPolicyConstraints,
  assertPolicyTypeSupportsDelegatedApproval,
  type TDelegatedApprovalSupportedPolicyType
} from "./models/delegated-approval-policy";
export { DELEGATED_APPROVAL_CONNECTION_MAP } from "./services/helpers/delegated-approval";
export {
  DELEGATED_APPROVAL_CALLBACK_TOKEN_HEADER,
  DELEGATED_APPROVAL_CALLBACK_TOKEN_MAX_LENGTH
} from "./services/helpers/delegated-approval-constants";

export {
  AutoApprovalCatalogSchema,
  AutoApprovalConfigResponseSchema,
  AutoApprovalConfigSchema,
  AutoApprovalInputDetailsSchema,
  AutoApprovalInputValuesSchema,
  AutoApprovalOutcomeSchema,
  AutoApprovalSelectedSchema,
  AutoApprovalSiblingsSchema
} from "./router/auto-approval-schemas";
export { registerApprovalPolicyRouter } from "./router/approval-policy-router";
export type {
  TApprovalPolicyEndpointsConfig,
  TApprovalPolicyRouterConfig,
  TApprovalPolicyRouterServices,
  TApprovalPolicyTypeRoutes,
  TAutoApprovalEndpointHandlers,
  TAutoApprovalEndpointsConfig
} from "./router/approval-policy-router";
export {
  areAutoApprovalInputsRequiredTogether,
  getAutoApprovalSummary,
  getClosestFailedRule,
  hasAutoApprovalRuleWithoutInputs,
  isDevicePostureCondition,
  toAutoApprovalOutcome,
  toAutoApprovalPolicyResponse
} from "./models/auto-approval-rules";
export { SECRETS_MANAGEMENT_AUTO_APPROVAL_AVAILABILITY } from "./models/auto-approval-types";
export type {
  TAutoApprovalConfig,
  TAutoApprovalContext,
  TAutoApprovalEvidence,
  TAutoApprovalInputValue,
  TAutoApprovalOutcome,
  TAutoApprovalPolicyResponse,
  TDevicePostureJudge,
  TStoredAutoApproval
} from "./models/auto-approval-types";
export type {
  TAutoApprovalCatalog,
  TAutoApprovalInputDetails,
  TAutoApprovalService,
  TAutoApprovalTransaction
} from "./services/auto-approval/service";

export type TApprovalsDeps = (
  | { db: TDbClient }
  // Tests pass in-memory stores instead.
  | { transactionRunner: TTransactionRunner<TApprovalsStores>; stores: TApprovalsPoolStores }
) & {
  eventEmitterService: TEventEmitterService;
  orgPermissionService: Pick<TOrgPermissionService, "getOrgPermission">;
  projectPermissionService: Pick<TProjectPermissionService, "getProjectPermission">;
  groupService: Pick<TGroupService, "findUserGroupsInOrg" | "findGroupsByIds">;
  groupMemberService: Pick<TGroupMemberService, "listUserIdsByGroupIds" | "findGroupIdsOfUser">;
  membershipService: Pick<
    TMembershipService,
    "listMembers" | "within" | "findEffectiveOrgMembership" | "findProjectMemberIds"
  >;
  userService: Pick<TUserService, "listUsersByIds" | "findUser">;
  organizationsService: Pick<TOrganizationsService, "findRootOrgId">;
  projectsService: Pick<TProjectsService, "findProject">;
  connectionAccessService: Pick<
    TConnectionAccessService,
    | "connectForProject"
    | "within"
    | "assertProviderOnPlan"
    | "revealMany"
    | "findById"
    | "findByIds"
    | "listAvailable"
    | "reveal"
  >;
  // Auto-approval providers reach services behind a gateway.
  gatewayConnectionService: Pick<TGatewayConnectionService, "getPlatformConnectionDetailsByGatewayId" | "withProxy">;
  gatewayRoutingService: Pick<TGatewayRoutingService, "runWithPoolFailover">;
  // The org's AI model, which judges AI auto-approval conditions.
  aiService: Pick<TAiService, "getOrgAiModel" | "runJudge">;
  kmsDataKeyService: Pick<TKmsDataKeyService, "createCipherPairWithDataKey">;
  // Approver Slack DMs and the clicks on them.
  workflowIntegrationService: Pick<TWorkflowIntegrationService, "findInOrg">;
  chatDeliveryService: Pick<
    TChatDeliveryService,
    | "slackDirectMessageReadiness"
    | "sendSlackDirectMessage"
    | "update"
    | "postSlackEphemeral"
    | "openSlackModal"
    | "post"
  >;
  inAppNotificationService: Pick<TInAppNotificationService, "createUserNotifications">;
  mailer: Pick<TDomainMailer, "sendMail">;
  // Without SMTP the mailer writes a mail to the log, so notification emails are skipped.
  isSmtpConfigured: boolean;
  // The close rewrite takes its wording from the request type's alert provider.
  alertProviderRegistry: Pick<TAlertProviderRegistry, "get" | "messageClosingKeys">;
  blocklist: TApprovalsBlocklist;
  // Where a delegated approval system calls Infisical back. Delegated dispatch fails without it.
  siteUrl?: string;
  // Tests pass fakes for the delegated approval systems.
  delegatedApprovalProviders?: TDelegatedApprovalProviders;
  // Tests pass fakes for the services auto-approval rules check, or a fake engine.
  autoApprovalProviders?: TAutoApprovalProviderRegistry;
  autoApprovalService?: TAutoApprovalService;
  // Tests pass a fake that records the notices.
  notificationService?: TApprovalNotificationService;
  now?: () => Date;
};

const DELEGATED_APPROVAL_PROVIDERS: TDelegatedApprovalProviders = {
  [DelegatedApprovalPolicyType.ServiceNow]: new ServiceNowApprovalClient()
};

const buildStoreAccess = (db: TDbClient) => ({
  transactionRunner: new TransactionRunner<TApprovalsStores>(db, (trx, locks) => {
    const connection = singleStoreConnection(trx);
    return {
      approvalPolicyStore: new ApprovalPolicyStore(connection),
      approvalRequestStore: new ApprovalRequestStore(connection),
      approvalGrantStore: new ApprovalGrantStore(connection),
      autoApprovalConfigStore: new AutoApprovalConfigStore(connection),
      delegatedApprovalPolicyStore: new DelegatedApprovalPolicyStore(connection),
      delegatedApprovalRequestStore: new DelegatedApprovalRequestStore(connection),
      approvalSlackMessageStore: new ApprovalSlackMessageStore(connection),
      policySecretEnvironmentStore: new PolicySecretEnvironmentStore(connection),
      locks: new PostgresApprovalsLocks(trx, locks)
    };
  }),
  stores: {
    approvalPolicyStore: new ApprovalPolicyStore(poolStoreConnection(db)),
    approvalRequestStore: new ApprovalRequestStore(poolStoreConnection(db)),
    approvalGrantStore: new ApprovalGrantStore(poolStoreConnection(db)),
    autoApprovalConfigStore: new AutoApprovalConfigStore(poolStoreConnection(db)),
    delegatedApprovalPolicyStore: new DelegatedApprovalPolicyStore(poolStoreConnection(db)),
    delegatedApprovalRequestStore: new DelegatedApprovalRequestStore(poolStoreConnection(db)),
    approvalSlackMessageStore: new ApprovalSlackMessageStore(poolStoreConnection(db)),
    policySecretEnvironmentStore: new PolicySecretEnvironmentStore(poolStoreConnection(db))
  }
});

// "Someone has to approve this before it happens", for every product: policies, requests, their steps and decisions,
// grants and break-glass. A product plugs in through a TApprovalType (and a TApprovalScope for a scope of its own)
// registered here before start(). Depends on Access Control and User Accounts (approvers), Organizations and
// Projects (permissions) and Events (the outbox).
export class ApprovalsModule {
  readonly approvalPolicyService: TApprovalPolicyService;

  readonly approvalRequestService: TApprovalRequestService;

  readonly approvalDecisionService: TApprovalDecisionService;

  readonly approvalGrantService: TApprovalGrantService;

  readonly approvalLifecycleService: TApprovalLifecycleService;

  readonly approvalAccessService: TApprovalAccessService;

  readonly approvalRevisableReviewService: TApprovalRevisableReviewService;

  // A policy's auto-approval rules and their evaluation, for products that store their own policies.
  readonly autoApprovalService: TAutoApprovalService;

  readonly privilegeGrantsDeletedConsumer: TEventConsumer<unknown>;

  // Policy and request writes for requests a delegated approval system (ServiceNow) reviews.
  readonly delegatedApprovalService: TDelegatedApprovalService;

  readonly delegatedApprovalCallbackService: TDelegatedApprovalCallbackService;

  readonly delegatedApprovalDispatchConsumer: TEventConsumer<unknown>;

  readonly delegatedApprovalDecisionConsumer: TEventConsumer<unknown>;

  readonly approvalSlackDirectMessageService: TApprovalSlackDirectMessageService;

  readonly approvalSlackDmResolutionConsumer: TEventConsumer<unknown>;

  // The Slack interaction handler, registered with Workflow Integrations.
  readonly approvalSlackDecisionService: TApprovalSlackDecisionService;

  // What an approval type's hooks read, for a product service that needs the same view.
  readonly reads: TApprovalReads;

  private readonly registry = new ApprovalTypeRegistry();

  private readonly legacyPorts = new LegacyPorts();

  private started = false;

  constructor(deps: TApprovalsDeps) {
    const { transactionRunner, stores } = "db" in deps ? buildStoreAccess(deps.db) : deps;
    this.autoApprovalService =
      deps.autoApprovalService ??
      new AutoApprovalService(
        transactionRunner,
        stores,
        deps.connectionAccessService,
        deps.groupService,
        deps.groupMemberService,
        deps.membershipService,
        deps.userService,
        deps.gatewayConnectionService,
        deps.gatewayRoutingService,
        deps.aiService,
        AUTO_APPROVAL_AI_TOOL_CATALOG,
        deps.autoApprovalProviders ?? AUTO_APPROVAL_PROVIDER_REGISTRY,
        this.legacyPorts
      );
    const memberDeps = { membershipService: deps.membershipService, organizationsService: deps.organizationsService };
    this.approvalSlackDirectMessageService = new ApprovalSlackDirectMessageService(
      stores,
      deps.chatDeliveryService,
      deps.kmsDataKeyService,
      deps.userService,
      memberDeps,
      deps.alertProviderRegistry
    );
    const notificationService =
      deps.notificationService ??
      new ApprovalNotificationService(
        deps.groupMemberService,
        deps.userService,
        memberDeps,
        deps.inAppNotificationService,
        deps.mailer,
        deps.chatDeliveryService,
        this.approvalSlackDirectMessageService,
        deps.eventEmitterService,
        { isSmtpConfigured: deps.isSmtpConfigured }
      );
    const now = deps.now ?? (() => new Date());
    const context = new ApprovalContext({
      stores,
      registry: this.registry,
      eventEmitterService: deps.eventEmitterService,
      orgPermissionService: deps.orgPermissionService,
      projectPermissionService: deps.projectPermissionService,
      groupService: deps.groupService,
      groupMemberService: deps.groupMemberService,
      membershipService: deps.membershipService,
      userService: deps.userService,
      notificationService,
      now
    });
    const decorator = new RequestDecorator(stores, context);

    this.reads = context.reads;
    this.approvalPolicyService = new ApprovalPolicyService(
      transactionRunner,
      stores,
      context,
      this.autoApprovalService
    );
    this.approvalRequestService = new ApprovalRequestService(
      transactionRunner,
      stores,
      context,
      decorator,
      deps.projectPermissionService,
      this.autoApprovalService
    );
    this.approvalDecisionService = new ApprovalDecisionService(transactionRunner, stores, context, decorator);
    this.approvalGrantService = new ApprovalGrantService(
      transactionRunner,
      stores,
      context,
      deps.projectPermissionService
    );
    this.approvalLifecycleService = new ApprovalLifecycleService(transactionRunner, stores, context);
    this.approvalAccessService = new ApprovalAccessService(
      stores,
      context,
      deps.projectPermissionService,
      this.autoApprovalService
    );
    this.approvalRevisableReviewService = new ApprovalRevisableReviewService(transactionRunner, stores, context);
    this.privilegeGrantsDeletedConsumer = new PrivilegeGrantsDeletedConsumer(this.approvalLifecycleService);

    const providers = deps.delegatedApprovalProviders ?? DELEGATED_APPROVAL_PROVIDERS;
    this.delegatedApprovalService = new DelegatedApprovalService(
      transactionRunner,
      stores,
      deps.connectionAccessService,
      deps.eventEmitterService,
      this.approvalLifecycleService
    );
    this.delegatedApprovalCallbackService = new DelegatedApprovalCallbackService(
      transactionRunner,
      stores,
      this.approvalLifecycleService,
      deps.kmsDataKeyService,
      deps.eventEmitterService,
      deps.siteUrl,
      now
    );
    this.delegatedApprovalDispatchConsumer = new DelegatedApprovalDispatchConsumer(
      new DelegatedApprovalDispatchService(
        transactionRunner,
        stores,
        this.approvalLifecycleService,
        this.delegatedApprovalCallbackService,
        deps.projectsService,
        deps.connectionAccessService,
        providers,
        this.registry
      )
    );
    this.delegatedApprovalDecisionConsumer = new DelegatedApprovalDecisionConsumer(
      new DelegatedApprovalDecisionService(
        transactionRunner,
        stores,
        this.approvalLifecycleService,
        deps.connectionAccessService,
        this.registry,
        providers,
        deps.membershipService,
        this.legacyPorts
      )
    );

    this.approvalSlackDmResolutionConsumer = new ApprovalSlackDmResolutionConsumer(
      this.approvalSlackDirectMessageService,
      deps.alertProviderRegistry
    );
    this.approvalSlackDecisionService = new ApprovalSlackDecisionService(
      stores,
      context.reads,
      deps.workflowIntegrationService,
      deps.chatDeliveryService,
      deps.userService,
      deps.organizationsService,
      memberDeps,
      deps.blocklist,
      this.approvalDecisionService,
      this.approvalAccessService,
      (type) => this.registry.find(type),
      () => this.legacyPorts.get().slackDecisions
    );
  }

  registerLegacyPorts(ports: TApprovalsLegacyPorts): void {
    this.legacyPorts.register(ports);
  }

  // Products register before start(), which seals the registry.
  registerType(type: TApprovalType): void {
    this.registry.register(type);
  }

  registerScope(scope: TApprovalScope): void {
    this.registry.registerScope(scope);
  }

  start(): void {
    if (this.started) throw new Error("Approvals was already started");
    this.legacyPorts.assertRegistered();
    this.registry.seal();
    this.started = true;
  }
}
