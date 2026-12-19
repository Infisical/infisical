import { ProjectType } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { TReadOptions } from "@app/domains/lib/data-access";
import type { SmtpTemplates } from "@app/domains/lib/mail";
import { TTelemetryEntry } from "@app/domains/lib/telemetry";
import { TStoreLocks, TTransaction } from "@app/domains/lib/transactions";
import type { TAppConnection } from "@app/domains/platform/app-connections/ce/module";
import type { TAuditLogEvent } from "@app/domains/platform/audit-log/ce/module";
import type { TEventInput } from "@app/domains/platform/events/ce/module";
import type { NotificationType } from "@app/domains/platform/in-app-notifications/ce/module";
import type { TActorContextService } from "@app/domains/platform/organizations/ce/module";
import type { ChatMessage } from "@app/domains/platform/workflow-integrations/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import type { TSlackPayload } from "@app/lib/slack/slack-webhook";
import type { TAiJudgeResult, TAiRequestContext, TAiTool } from "@app/services/ai/ai-types";

import { ApprovalGrant, TApprovalGrantRecord } from "../models/approval-grant";
import { ApprovalPolicy, TApprovalPolicyRecord } from "../models/approval-policy";
import { ApprovalRequest, TApprovalRequestRecord } from "../models/approval-request";
import { ApprovalSlackMessage } from "../models/approval-slack-message";
import { TApproverRecord } from "../models/approver";
import { AutoApprovalConfig } from "../models/auto-approval-config";
import { TAutoApprovalDeviceCheck, TDevicePostureJudge } from "../models/auto-approval-types";
import { TDelegatedApprovalProviderDetails } from "../models/delegated-approval-details";
import { DelegatedApprovalPolicy, TDelegatedApprovalSupportedPolicyType } from "../models/delegated-approval-policy";
import { DelegatedApprovalRequest } from "../models/delegated-approval-request";
import { DelegatedApprovalDecision, DelegatedApprovalPolicyType } from "../models/delegated-enums";
import { DelegatedRequestTransition } from "../models/delegated-request-transition";
import {
  ApprovalAuditAction,
  ApprovalNotificationEvent,
  ApprovalPolicyScope,
  ApprovalPolicyType,
  ApprovalRequestApprovalDecision,
  ApprovalRequestClosure,
  ApprovalRequestGrantStatus,
  ApprovalRequestStatus,
  PolicyManagementAction
} from "../models/enums";
import { PolicySecretEnvironment, TPolicySecretEnvironmentRecord } from "../models/policy-secret-environment";

// Which policies of one type a read covers. scopeType null means project-level policies only; undefined means any.
export type TPolicyScopeFilter = {
  type: string;
  projectId: string;
  scopeType?: string | null;
  scopeId?: string | null;
};

export type TRequestableScope = { scopeId: string; hasApprovers: boolean };

// The user or group a membership change takes off a project's policies. Naming neither matches nothing.
export type TApproverSubjectFilter = {
  projectId: string;
  scopeType?: string;
  scopeId?: string;
  userId?: string;
  groupId?: string;
};

// Policies of one project or one org naming any of the users, or the group, as a step approver. Naming neither, or
// neither a project nor an org, matches nothing.
export type TApproverLookup = {
  type?: string;
  scopeType?: string;
  scopeId?: string;
  userIds?: string[];
  groupId?: string;
} & ({ projectId: string; organizationId?: undefined } | { projectId?: undefined; organizationId: string });

export type TUserApproversInScopes = { userIds: string[]; scopeTypes: string[] };

export type TApprovalPolicyStore = {
  findById(id: string, options?: TReadOptions): Promise<ApprovalPolicy | null>;
  // Lock-taking reads: the decision that follows runs on the transaction holding them.
  findByIdForUpdate(id: string): Promise<ApprovalPolicy | null>;
  findByIdForShare(id: string): Promise<ApprovalPolicy | null>;
  listByScope(filter: TPolicyScopeFilter, options?: TReadOptions): Promise<ApprovalPolicy[]>;
  findOneInScope(
    filter: { type: string; scopeType: string | null; scopeId: string | null },
    options?: TReadOptions
  ): Promise<ApprovalPolicy | null>;
  listInScopes(
    filter: { type: string; scopeType: string; scopeIds: string[] },
    options?: TReadOptions
  ): Promise<ApprovalPolicy[]>;
  listByIds(ids: string[], options?: TReadOptions): Promise<ApprovalPolicy[]>;
  countInProjects(filter: TPolicyCountFilter, options?: TReadOptions): Promise<number>;
  // Scopes whose policy can grant a request: it names an approver or holds an auto-approval rule.
  listRequestableScopes(
    filter: { type: string; scopeType: string; scopeIds: string[] },
    options?: TReadOptions
  ): Promise<TRequestableScope[]>;
  isProjectApprover(
    filter: { projectId: string; userId: string; groupIds: string[]; type?: string; scopeType?: string },
    options?: TReadOptions
  ): Promise<boolean>;
  listNamingApprover(filter: TApproverLookup, options?: TReadOptions): Promise<{ id: string; name: string }[]>;
  // Throws RuleViolationError when the scope already has the one policy its type allows.
  create(policy: ApprovalPolicy): Promise<ApprovalPolicy>;
  // Writes the policy row and replaces its steps and bypassers.
  save(policy: ApprovalPolicy): Promise<ApprovalPolicy>;
  deleteById(id: string): Promise<void>;
  // Without a type, deletes the scope's policies of every type.
  deleteInScope(scope: { type?: string; scopeType: string; scopeId: string }): Promise<void>;
  // Take the user or group off the steps, or the bypass lists, of the project's policies that name it. The policy
  // rows are not written, so their updatedAt stays.
  removeStepApprover(filter: TApproverSubjectFilter): Promise<void>;
  removeBypasser(filter: TApproverSubjectFilter): Promise<void>;
  removeUserStepApprovers(filter: TUserApproversInScopes & { projectIds: string[] }): Promise<void>;
  // Select the orgs' projects (pending deletion included) in the query: a large org's ids would pass the bind limit.
  removeUserStepApproversInOrgs(filter: TUserApproversInScopes & { orgIds: string[] }): Promise<void>;
  removeUserBypassersInOrgs(filter: TUserApproversInScopes & { orgIds: string[] }): Promise<void>;
};

// Owns approval_policy_secret_environments: the environments and secret path each secrets management policy governs.
export type TPolicySecretEnvironmentStore = {
  listInEnvironment(
    filter: { envId: string; policyIds: string[] },
    options?: TReadOptions
  ): Promise<PolicySecretEnvironment[]>;
  // Locks the policy's rows until the caller commits.
  lockByPolicyId(policyId: string): Promise<void>;
  create(environments: PolicySecretEnvironment[]): Promise<void>;
  deleteByPolicyId(policyId: string): Promise<void>;
  // A secret access policy, other than the excluded one, governing exactly this path in one of the environments.
  findSecretAccessPolicyForPath(
    filter: { envIds: string[]; secretPath: string; excludePolicyId?: string },
    options?: TReadOptions
  ): Promise<{ policyId: string; policyName: string; envId: string } | null>;
  findPolicyInEnvironment(
    envId: string,
    options?: TReadOptions
  ): Promise<{ policyName: string; policyType: ApprovalPolicyType } | null>;
  // Distinct policies per environment; an environment with none is left out.
  countPoliciesByEnvIds(envIds: string[], options?: TReadOptions): Promise<Record<string, number>>;
};

export type TRequestFilter = {
  type: string;
  projectId: string;
  status?: ApprovalRequestStatus;
  scopeType?: string | null;
  scopeId?: string | null;
};

export type TLinkedRecord = {
  policyId: string;
  connectionId: string;
  subject: string;
  stableId: string;
  recordId: string;
};

export type TRequesterFilter = { id: string; isMachineIdentity: boolean };

// Which pending requests a close reaches. Never empty, so a close can't reach every org's requests.
export type TPendingRequestSelector =
  | { ids: string[] }
  | { policyId: string }
  | { type: string; scopeType: string; scopeId: string };

export type TApprovalRequestStore = {
  findById(id: string, options?: TReadOptions): Promise<ApprovalRequest | null>;
  findByIdForUpdate(id: string): Promise<ApprovalRequest | null>;
  listPendingByPolicyForUpdate(policyId: string): Promise<ApprovalRequest[]>;
  // Deletes the scope's requests with their steps and decisions; their grants stay, with no request. Without a type,
  // deletes the scope's requests of every type.
  deleteInScope(scope: { type?: string; scopeType: string; scopeId: string }): Promise<void>;
  listByIds(ids: string[], options?: TReadOptions): Promise<ApprovalRequest[]>;
  // Newest first, as every list page shows them.
  list(filter: TRequestFilter, options?: TReadOptions): Promise<ApprovalRequest[]>;
  listPage(
    filter: TRequestFilter & { scopeType: string; scopeId: string },
    page: { offset?: number; limit?: number },
    options?: TReadOptions
  ): Promise<{ requests: ApprovalRequest[]; totalCount: number }>;
  listPendingByRequester(
    filter: { type: string; projectId: string; requester: TRequesterFilter },
    options?: TReadOptions
  ): Promise<ApprovalRequest[]>;
  create(request: ApprovalRequest): Promise<ApprovalRequest>;
  // Persists a decision: the status and current step, step progress, new and revised decisions, and a changed
  // auto-approval outcome. Refused when another writer moved the request off the status it was read with.
  save(request: ApprovalRequest): Promise<ApprovalRequest>;
  // Closes the policy's open revisable requests, for a policy being deleted.
  closeOpenByPolicy(policyId: string): Promise<void>;
  // Moves pending requests to a closed status in one conditional update and returns those it moved. A request
  // another writer already closed is skipped, which is what keeps a rolling deploy with old pods safe.
  closePending(
    filter: TPendingRequestSelector,
    status: ApprovalRequestStatus.Cancelled | ApprovalRequestStatus.Expired
  ): Promise<ApprovalRequest[]>;
  closeOverdue(limit: number): Promise<ApprovalRequest[]>;
  // Whether an approved request on the policy already linked this record through an auto-approval form field.
  hasApprovedRequestLinkingRecord(record: TLinkedRecord, options?: TReadOptions): Promise<boolean>;
  // The same, for requests a rule approved, which stay open until merged (secret change).
  hasAutoApprovedRequestLinkingRecord(record: TLinkedRecord, options?: TReadOptions): Promise<boolean>;
};

export type TGrantFilter = {
  type: string;
  projectId: string;
  status?: ApprovalRequestGrantStatus;
  grantee?: TRequesterFilter;
};

export type TApprovalGrantStore = {
  findById(id: string, options?: TReadOptions): Promise<ApprovalGrant | null>;
  list(filter: TGrantFilter, options?: TReadOptions): Promise<ApprovalGrant[]>;
  listByScope(
    filter: { type: string; projectId: string; scopeType: string | null; scopeId: string | null },
    options?: TReadOptions
  ): Promise<ApprovalGrant[]>;
  listByRequestIds(requestIds: string[], options?: TReadOptions): Promise<ApprovalGrant[]>;
  listActiveByPolicy(policyId: string, options?: TReadOptions): Promise<ApprovalGrant[]>;
  findByIdForUpdate(id: string): Promise<ApprovalGrant | null>;
  create(grant: ApprovalGrant): Promise<ApprovalGrant>;
  save(grant: ApprovalGrant): Promise<ApprovalGrant>;
  expireOverdue(now: Date): Promise<number>;
  // Revokes, with no revoking user, the ones still active.
  revokeActiveByIds(ids: string[], now: Date): Promise<number>;
};

export type TAutoApprovalConfigInput = {
  inputs: { connectionId: string; subject: string }[];
  rules: {
    name: string;
    conditions: {
      connectionId?: string | null;
      subject: string;
      constraint: string;
      values: string[];
      prompt?: string | null;
      contextConnectionIds?: string[];
    }[];
  }[];
};

export type TAutoApprovalConfigStore = {
  // Only policies with stored inputs or rules are in the map.
  findByPolicyIds(policyIds: string[], options?: TReadOptions): Promise<Map<string, AutoApprovalConfig>>;
  // Null when the policy stores no inputs or rules.
  findByPolicyId(policyId: string, options?: TReadOptions): Promise<AutoApprovalConfig | null>;
  // Throws RuleViolationError when a rule checks a request form field the config doesn't declare.
  replace(policyId: string, config: TAutoApprovalConfigInput): Promise<void>;
};

export type TApprovalsLocks = TStoreLocks & {
  // Frozen key and hash: pods of the previous release claim the same records during a deploy.
  linkedRecords(
    policyId: string,
    records: { connectionId: string; subject: string; stableId: string }[]
  ): Promise<void>;
};

export type TDelegatedApprovalPolicyStore = {
  findByPolicyId(policyId: string, options?: TReadOptions): Promise<DelegatedApprovalPolicy | null>;
  // Throws RuleViolationError when the approval policy already has a delegated approver.
  create(policy: DelegatedApprovalPolicy): Promise<DelegatedApprovalPolicy>;
  // Null when the row is gone.
  save(policy: DelegatedApprovalPolicy): Promise<DelegatedApprovalPolicy | null>;
  deleteByPolicyId(policyId: string): Promise<DelegatedApprovalPolicy | null>;
};

// A delegated request found by the delegated approval system's record id, with the org and project of the approval
// request it reviews.
export type TDelegatedApprovalRequestInScope = {
  request: DelegatedApprovalRequest;
  organizationId: string;
  projectId: string;
};

export type TDelegatedApprovalRequestStore = {
  findById(id: string, options?: TReadOptions): Promise<DelegatedApprovalRequest | null>;
  findByRequestId(requestId: string, options?: TReadOptions): Promise<DelegatedApprovalRequest | null>;
  listByRequestIds(requestIds: string[], options?: TReadOptions): Promise<DelegatedApprovalRequest[]>;
  findByProviderRequestId(
    providerRequestId: string,
    options?: TReadOptions
  ): Promise<TDelegatedApprovalRequestInScope | null>;
  // Throws RuleViolationError when the approval request already has a delegated request, and EntityNotFoundError
  // when the approval request does not exist.
  create(request: DelegatedApprovalRequest): Promise<DelegatedApprovalRequest>;
  // One conditional update. Null when the row no longer holds what the transition expects, so of concurrent writers
  // only one gets the row back.
  apply(id: string, transition: DelegatedRequestTransition): Promise<DelegatedApprovalRequest | null>;
  // Stores the callback token only if the row has none yet. False when another writer stored one first.
  issueCallbackToken(id: string, encryptedCallbackToken: Buffer): Promise<boolean>;
  // Claims the decision read-back for a waiting request whose claim is missing or older than staleBefore, in one
  // conditional update. Concurrent claims serialize on the row lock and only one gets the row back.
  claimDecisionRead(id: string, input: { staleBefore: Date; now: Date }): Promise<DelegatedApprovalRequest | null>;
  incrementCallbackAttempts(id: string): Promise<DelegatedApprovalRequest | null>;
};

// Owns approval_request_slack_messages.
export type TApprovalSlackMessageStore = {
  create(message: ApprovalSlackMessage): Promise<void>;
  findById(id: string, options?: TReadOptions): Promise<ApprovalSlackMessage | null>;
  // Oldest first. The close rewrite passes the primary, since a close can be handled moments after a DM is stored.
  listByRequestIds(
    input: { orgId: string; approvalRequestIds: string[] },
    options?: TReadOptions
  ): Promise<ApprovalSlackMessage[]>;
  deleteById(id: string): Promise<void>;
};

export type TApprovalsStores = {
  approvalPolicyStore: TApprovalPolicyStore;
  approvalRequestStore: TApprovalRequestStore;
  approvalGrantStore: TApprovalGrantStore;
  autoApprovalConfigStore: TAutoApprovalConfigStore;
  delegatedApprovalPolicyStore: TDelegatedApprovalPolicyStore;
  delegatedApprovalRequestStore: TDelegatedApprovalRequestStore;
  approvalSlackMessageStore: TApprovalSlackMessageStore;
  policySecretEnvironmentStore: TPolicySecretEnvironmentStore;
  locks: TApprovalsLocks;
};

// What a type's hooks see. Records, not models, so a type never reaches a model's methods.
export type TApprovalPolicyView = TApprovalPolicyRecord;
export type TApprovalRequestView = TApprovalRequestRecord;
export type TApprovalGrantView = TApprovalGrantRecord;

// The approver in a hook: an authenticated actor, or one a Slack click acts as.
export type TApprovalActor = TActorContext & {
  id: string;
  type: ActorType;
  orgId: string;
  authMethod: string | null;
};

export type TApprovalApprover = TApproverRecord;

export type TPolicyCountFilter = { types: string[]; projectIds: string[]; excludeScopeType?: string };

// Read access to Approvals' own data, handed to a type's hooks as an argument so a type never builds its own queries
// on the approval tables and the module and the types it serves need no wiring cycle.
export type TApprovalReads = {
  listPolicies(
    filter: { type: string; projectId: string; scopeType?: string | null; scopeId?: string | null },
    options?: TReadOptions
  ): Promise<TApprovalPolicyView[]>;
  findPolicy(policyId: string, options?: TReadOptions): Promise<TApprovalPolicyView | null>;
  listPoliciesByIds(policyIds: string[], options?: TReadOptions): Promise<TApprovalPolicyView[]>;
  countPolicies(filter: TPolicyCountFilter, options?: TReadOptions): Promise<number>;
  // No permission check: for code that already decided the caller may see it.
  findRequest(requestId: string, options?: TReadOptions): Promise<TApprovalRequestView | null>;
  listRequestsByIds(requestIds: string[], options?: TReadOptions): Promise<TApprovalRequestView[]>;
  // What the policies govern in one environment, for a secrets management type's matchPolicy.
  listSecretEnvironments(
    filter: { envId: string; policyIds: string[] },
    options?: TReadOptions
  ): Promise<TPolicySecretEnvironmentRecord[]>;
  listPendingRequests(
    filter: { type: string; projectId: string; requester: TRequesterFilter },
    options?: TReadOptions
  ): Promise<TApprovalRequestView[]>;
  listActiveGrants(
    filter: { type: string; projectId: string; grantee: TRequesterFilter },
    options?: TReadOptions
  ): Promise<TApprovalGrantView[]>;
  listGrantsByRequestIds(requestIds: string[], options?: TReadOptions): Promise<TApprovalGrantView[]>;
};

export type TApprovalNotification = {
  inApp?: { type: NotificationType; title: string; body: string; link?: string };
  email?: { subjectLine: string; template: SmtpTemplates; substitutions: Record<string, unknown> };
  chat?: { workflowIntegrationId: string; channelIds: string[]; message: ChatMessage }[];
  slackDirectMessage?: TApprovalSlackDirectMessage;
};

// A DM to each approver of a new request, through the org's Slack integration, with Approve and Deny buttons when
// allowDecisions.
export type TApprovalSlackDirectMessage = {
  workflowIntegrationId: string;
  allowDecisions: boolean;
  message: TSlackPayload;
};

// Locks a grant until the caller's transaction commits. Null when it is gone or no longer active.
export type TApprovalGrantLock = (tx: TTransaction, grantId: string) => Promise<TApprovalGrantView | null>;

// What issuing a grant needs from the type, read before the approval transaction opens.
export type TApprovalGrantSpec = { attributes: unknown; expiresAt: Date | null };

export type TAutoApprovalDevice = TAutoApprovalDeviceCheck | null;

// The one extension point. A product implements it next to the code that owns the resource and registers it with
// approvals.registerType before approvals.start(). Only type, matchPolicy and validateConstraints are required;
// everything else falls back to shared behavior. Hooks run before the approval transaction or after it commits,
// never inside it, so none of them gets a transaction.
export type TReportApprovedActionFailure = (failureReason: string) => Promise<void>;

export type TApprovalType = {
  type: ApprovalPolicyType;

  matchPolicy(reads: TApprovalReads, projectId: string, inputs: unknown): Promise<TApprovalPolicyView | null>;
  validateConstraints(policy: TApprovalPolicyView, requestData: unknown): { valid: boolean; errors?: string[] };
  // The constraints an update stores, from the stored ones and the ones the caller sent. Without it, an update
  // replaces them.
  updateConstraints?(stored: unknown, update: unknown): unknown;
  // Whether a stored grant's attributes or a request's payload is for the thing these inputs name.
  matchesInputs?(payload: unknown, inputs: unknown): boolean;
  // A standing grant that already covers the inputs, for checkPolicyMatch.
  canAccess?(
    reads: TApprovalReads,
    projectId: string,
    actorId: string,
    inputs: unknown
  ): Promise<TApprovalGrantView | null>;

  // The grant an approval entitles the requester to, or null for a type that issues none. Read before the
  // transaction; Approvals writes the grant in the same transaction as the approval. A bypass is refused for a type
  // that returns null.
  prepareGrant?(
    request: TApprovalRequestView,
    breakGlass: { bypassReason: string } | null
  ): Promise<TApprovalGrantSpec | null>;
  // What a delegated approval system (ServiceNow) is shown for a request, which its approved permissions are also
  // compared against. Only a type whose policies can be delegated has it. Throws bullmq's UnrecoverableError for a
  // stored request that can never be sent.
  buildDelegatedDispatchDetails?(request: TApprovalRequestView): TDelegatedApprovalDispatchDetails;
  // After the grant commits, for anything the grant implies outside Approvals' tables. Must not throw. A revocation can
  // commit before this runs, so a type that writes access for the grant locks it in that write's own transaction with
  // lockActiveGrant (legacy code passes sealKnexTransaction(trx)) and writes nothing when it comes back null.
  afterGrantIssued?(args: {
    request: TApprovalRequestView;
    grant: TApprovalGrantView;
    lockActiveGrant: TApprovalGrantLock;
  }): Promise<void>;
  // After the approval that completes the request commits. Must never throw: the approval can't be undone. When the
  // approved action fails, call reportFailure, which tells the requester and approvers why.
  postApprovalRoutine?(
    request: TApprovalRequestView,
    actor: TApprovalActor | undefined,
    reads: TApprovalReads,
    reportFailure: TReportApprovedActionFailure
  ): Promise<void>;
  // After a rejection or cancellation commits.
  postRejectionRoutine?(request: TApprovalRequestView): Promise<void>;

  supportsAutoApproval?: boolean;
  supportsDevicePosture?: boolean;
  getAutoApprovalDevice?(args: {
    projectId: string;
    requestData: unknown;
    actor: TApprovalActor;
  }): Promise<TAutoApprovalDevice>;
  allowsAutoApproval?(args: { projectId: string; requestData: unknown }): Promise<boolean>;

  buildTelemetryEvent?(args: {
    action: ApprovalAuditAction;
    request: TApprovalRequestView;
    distinctId: string;
    decision?: string;
  }): Promise<TTelemetryEntry | null>;
  buildAuditEvent?(args: {
    reads: TApprovalReads;
    action: ApprovalAuditAction;
    request: TApprovalRequestView;
    grantId?: string;
    actorId: string;
    comment?: string;
    bypassReason?: string;
  }): Promise<TAuditLogEvent | null>;
  buildNotification?(args: {
    event: ApprovalNotificationEvent;
    request: TApprovalRequestView;
    decidedBy?: string;
    comment?: string;
    bypassReason?: string;
    failureReason?: string;
  }): Promise<TApprovalNotification | null>;
  // Set for a type whose events announce a request again, as Requested, each time a later step starts.
  announcesEachStep?: boolean;
  // Called inside the transaction to build the outbox event, so it must not touch the database.
  buildEvent?(args: {
    event: ApprovalNotificationEvent | ApprovalRequestClosure;
    request: TApprovalRequestView;
  }): TEventInput | null;
  allowsSlackDecisions?(request: TApprovalRequestView, workflowIntegrationId: string): Promise<boolean>;
  filterActiveApprovers?(request: TApprovalRequestView, approvers: TApprovalApprover[]): Promise<TApprovalApprover[]>;

  isLiveApprover?(args: {
    reads: TApprovalReads;
    projectId: string;
    scopeId: string;
    actor: TApprovalActor;
    userGroupIds: Set<string>;
  }): Promise<boolean>;
  // Which of these pending requests too few of their saved approvers can still approve for them ever to pass.
  findUndecidableRequestIds?(requests: TApprovalRequestView[]): Promise<Set<string>>;

  // Replaces the project-wide ApprovalRequests Create check a submit runs before matching a policy.
  assertCanSubmit?(args: { projectId: string; actor: TApprovalActor }): Promise<void>;
  // Runs after the actor may manage the scope and before anything else a policy create checks (a plan gate).
  beforeCreatePolicy?(args: { projectId: string; actor: TApprovalActor }): Promise<void>;
  // Runs after the one-policy-per-scope check, so a second policy for such a scope is told so rather than refused at
  // the type's cap.
  assertWithinPolicyLimit?(args: { actor: TApprovalActor; reads: TApprovalReads }): Promise<void>;
  // Set where the requester may never approve their own request; refused before any other review check.
  selfApprovalMessage?: string;
  // Set for a type whose requests and grants another product manages: cancel and revoke are refused with these.
  cancelRefusedMessage?: string;
  revokeRefusedMessage?: string;

  resolveScope?(scopeId: string): Promise<{ projectId: string }>;
  noMatchingPolicyMessage?: string;
  assertCanManagePolicy?(args: {
    projectId: string;
    scopeId: string | null;
    actor: TApprovalActor;
    action: PolicyManagementAction;
  }): Promise<void>;
  canReadScope?(args: { projectId: string; scopeId: string | null; actor: TApprovalActor }): Promise<boolean>;
  singlePolicyPerScope?: boolean;
  scopeType?: ApprovalPolicyScope;
  verifyPolicyActors?(args: {
    projectId: string;
    scopeId: string | null;
    approvers: TApprovalApprover[];
    bypassers: TApprovalApprover[];
  }): Promise<void>;
  assertCanCreateRequest?(args: {
    reads: TApprovalReads;
    projectId: string;
    policy: TApprovalPolicyView;
    requestData: unknown;
    actor: TApprovalActor;
    hasAutoApprovalRules: boolean;
    skipsAutoApproval: boolean;
  }): Promise<void>;
  // Only when the request is about to be stored as pending: after auto-approval, never for approved requests.
  assertCanCreatePendingRequest?(args: {
    projectId: string;
    requestData: unknown;
    actor: TApprovalActor;
    skipsApproverNotification: boolean;
  }): Promise<void>;
  // Before the decision's transaction. Under the lock Approvals re-checks only that the step names the approver.
  assertCanReview?(args: {
    reads: TApprovalReads;
    request: TApprovalRequestView;
    decision: ApprovalRequestApprovalDecision;
    actor: TApprovalActor;
    userGroupIds: Set<string>;
    stepApprovers: TApprovalApprover[];
  }): Promise<void>;
  // Set for a type that honors break-glass. Without it the default treats an empty bypasser list as everybody.
  isBreakGlassEligible?(args: {
    request: TApprovalRequestView;
    policy: TApprovalPolicyView;
    bypassers: TApprovalApprover[];
    actor: TApprovalActor;
    userGroupIds: Set<string>;
  }): Promise<boolean>;
  assertCanRevokeGrant?(args: {
    grant: TApprovalGrantView;
    request: TApprovalRequestView | null;
    actor: TApprovalActor;
  }): Promise<void>;
  // After a revocation commits. Must not throw.
  afterGrantRevoked?(args: { grant: TApprovalGrantView; actorId: string }): Promise<void>;
  // Under the request's lock, before withdrawRequest cancels it and revokes its active grants: throws when the
  // product doesn't allow it (code signing refuses a request with no access left).
  assertCanWithdraw?(args: { request: TApprovalRequestView; activeGrants: TApprovalGrantView[]; now: Date }): void;
  // The requester may reject their own pending request without being one of the step's approvers.
  allowsSelfRejection?: boolean;
};

// A scope kind other than a project that policies of several types live on (a PKI Application). The product that owns
// the scope registers it with approvals.registerScope, so Approvals resolves and authorizes it without depending on
// that product. A type pinned to its own scope resolves it through TApprovalType.resolveScope instead.
export type TApprovalScope = {
  scopeType: ApprovalPolicyScope;
  // Throws EntityNotFoundError when the scope doesn't exist.
  resolveProjectId(scopeId: string): Promise<string>;
  assertCanManagePolicies(args: {
    projectId: string;
    scopeId: string;
    actor: TApprovalActor;
    action: PolicyManagementAction;
  }): Promise<void>;
  // May throw when the actor can't enter the scope at all, as the scope's own permission check does.
  canReadRequests(args: { projectId: string; scopeId: string; actor: TApprovalActor }): Promise<boolean>;
  canReadGrants(args: { projectId: string; scopeId: string; actor: TApprovalActor }): Promise<boolean>;
  assertCanRevokeGrants(args: { projectId: string; scopeId: string; actor: TApprovalActor }): Promise<void>;
  // Refuses approvers that aren't members of the scope.
  verifyApprovers(args: { projectId: string; scopeId: string; approvers: TApprovalApprover[] }): Promise<void>;
};

// Declared exception until AI features move into a domain: the organization's model and the judge that runs it stay
// in services/ai and come in through registerLegacyPorts, together with the judge's prompts and tool contract.
export type TAutoApprovalAiJudge = {
  getOrgAiModel(orgId: string): Promise<{ model: string } | null>;
  // Never throws: a failure comes back as a result that doesn't approve.
  runJudge(input: {
    orgId: string;
    instructions: string;
    request: TAiRequestContext;
    tools: TAiTool[];
    deadline?: number;
  }): Promise<TAiJudgeResult>;
};

// The approval policy types a delegated approval system may review.

export type TSecretAccessDispatchDetails = {
  policyType: ApprovalPolicyType.SecretAccess;
  environment: string;
  secretPath: string;
  permissions: string[];
  isTemporary: boolean;
  temporaryRange: string | null;
};

// Discriminated by the approval policy type. Another policy type is dispatched by adding its arm here
// and a buildDelegatedDispatchDetails hook on its TApprovalType.
export type TDelegatedApprovalDispatchDetails = TSecretAccessDispatchDetails;

export type TDelegatedApprovalDispatchInput = {
  delegatedRequestId: string;
  approvalRequestId: string;
  organizationId: string;
  productType: ProjectType;
  project?: { id: string; name: string }; // project is optional because it is possible that PAM and PKI don't need it
  requester: { name: string; email: string };
  justification: string | null;
  // The token is plaintext only here, on its way to the provider. It is never persisted or logged.
  callback: { url: string; token: string };
  details: TDelegatedApprovalDispatchDetails;
};

export type TDelegatedApprovalDispatchResult = {
  providerRequestId: string;
  providerDetails?: TDelegatedApprovalProviderDetails;
};

export type TDelegatedApprovalReadDecisionInput = {
  delegatedRequestId: string;
  approvalRequestId: string;
  providerRequestId: string;
};

export type TDelegatedApprovalDecisionReadResult =
  | { status: "pending"; reason: string }
  | {
      status: "decided";
      decision: DelegatedApprovalDecision;
      approvalRequestId: string | null;
      permissions: string[];
      approvedBy: string[];
      decidedAt: string | null;
      notes: string | null;
    };

// A delegated approval system. Failures a retry cannot fix are bullmq's UnrecoverableError; anything else is retried
// by the outbox.
export type TDelegatedApprovalProvider = {
  dispatch(
    input: TDelegatedApprovalDispatchInput,
    connection: TAppConnection
  ): Promise<TDelegatedApprovalDispatchResult>;
  fetchDecision(
    input: TDelegatedApprovalReadDecisionInput,
    connection: TAppConnection
  ): Promise<TDelegatedApprovalDecisionReadResult>;
};

export type TDelegatedApprovalProviders = Record<DelegatedApprovalPolicyType, TDelegatedApprovalProvider>;

// Throws bullmq's UnrecoverableError for a stored request that can never be sent.
export type TDelegatedApprovalDispatchDetailsBuilder = (
  request: TApprovalRequestView
) => TDelegatedApprovalDispatchDetails;

export type TDelegatedApprovalDecisionNotifier = (notification: {
  approvalRequestId: string;
  decision: DelegatedApprovalDecision;
}) => Promise<void>;

// Declared exception until secret access requests and the legacy audit log writer move into domains; they come in
// through registerLegacyPorts.
export type TDelegatedApprovalLegacyPorts = {
  // The product's own notification (the access request webhook) once a decision is applied. May throw; the caller
  // logs it.
  decisionNotifiers: Record<TDelegatedApprovalSupportedPolicyType, TDelegatedApprovalDecisionNotifier>;
  // Records an audit log with the platform as its actor. May throw; the caller logs it.
  recordPlatformAuditLog(input: { orgId: string; projectId: string; event: TAuditLogEvent }): Promise<void>;
};

// What a decision from an approver's Slack DM needs from the top level.
export type TApprovalSlackDecisionLegacyPorts = {
  // The top level's, whose contexts carry the audit configuration that decision hooks may record with.
  actorContextService: Pick<TActorContextService, "forPrincipal">;
  // The legacy audit log writer: the recorder would add the IP address of Slack's callback, which these logs have
  // never carried. May throw; the caller reports it to the approver.
  recordReviewAuditLog(input: {
    orgId: string;
    projectId: string;
    user: { id: string; email: string | null; username: string };
    event: TAuditLogEvent;
  }): Promise<void>;
};

export type TApprovalsLegacyPorts = {
  aiJudge: TAutoApprovalAiJudge;
  // Declared exception until PAM device posture moves into a domain: PAM owns the rules a device is judged by.
  devicePostureJudge: TDevicePostureJudge;
  delegatedApproval: TDelegatedApprovalLegacyPorts;
  slackDecisions: TApprovalSlackDecisionLegacyPorts;
};

// Infisical Cloud's blocklist, which signed-in requests check in inject-actor-context. An EE domain, so taken as a
// type. Non-null when the subject is blocked.
export type TApprovalsBlocklist = {
  findBlock(subject: { orgIds: string[]; userId?: string; email?: string | null }): unknown;
};
