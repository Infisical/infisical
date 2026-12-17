import { TActorContext } from "@app/domains/lib/actor-context";
import { TReadOptions } from "@app/domains/lib/data-access";
import type { SmtpTemplates } from "@app/domains/lib/mail";
import { TTelemetryEntry } from "@app/domains/lib/telemetry";
import { TStoreLocks } from "@app/domains/lib/transactions";
import type { TEventInput } from "@app/domains/platform/events/ce/module";
import type { NotificationType } from "@app/domains/platform/in-app-notifications/ce/module";
import type { ChatMessage, TSlackMessage } from "@app/domains/platform/workflow-integrations/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";

import { ApprovalGrant, TApprovalGrantRecord } from "../models/approval-grant";
import { ApprovalPolicy, TApprovalPolicyRecord } from "../models/approval-policy";
import { ApprovalRequest, TApprovalRequestRecord } from "../models/approval-request";
import {
  ApprovalAccessStatus,
  ApprovalAuditAction,
  ApprovalNotificationEvent,
  ApprovalPolicyScope,
  ApprovalPolicyType,
  ApprovalRequestApprovalDecision,
  ApprovalRequestClosure,
  ApprovalRequestGrantStatus,
  ApprovalRequestStatus,
  ApproverType,
  PolicyManagementAction
} from "../models/enums";

// Which policies of one type a read covers. scopeType null means project-level policies only; undefined means any.
export type TPolicyScopeFilter = {
  type: string;
  projectId: string;
  scopeType?: string | null;
  scopeId?: string | null;
};

export type TRequestableScope = { scopeId: string; hasApprovers: boolean };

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
  // Scopes whose policy can grant a request: it names an approver or holds an auto-approval rule.
  listRequestableScopes(
    filter: { type: string; scopeType: string; scopeIds: string[] },
    options?: TReadOptions
  ): Promise<TRequestableScope[]>;
  isProjectApprover(
    filter: { projectId: string; userId: string; groupIds: string[]; type?: string; scopeType?: string },
    options?: TReadOptions
  ): Promise<boolean>;
  create(policy: ApprovalPolicy): Promise<ApprovalPolicy>;
  // Writes the policy row and replaces its steps and bypassers.
  save(policy: ApprovalPolicy): Promise<ApprovalPolicy>;
  deleteById(id: string): Promise<void>;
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

export type TApprovalRequestStore = {
  findById(id: string, options?: TReadOptions): Promise<ApprovalRequest | null>;
  findByIdForUpdate(id: string): Promise<ApprovalRequest | null>;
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
  // Inserts a new request with its steps and eligible approvers.
  create(request: ApprovalRequest): Promise<ApprovalRequest>;
  // Persists a decision: the status and current step, step progress and new decisions. Refused when another writer
  // moved the request off the status it was read with.
  save(request: ApprovalRequest): Promise<ApprovalRequest>;
  // Moves pending requests to a closed status in one conditional update and returns those it moved. A request
  // another writer already closed is skipped, which is what keeps a rolling deploy with old pods safe.
  closePending(
    filter: { ids?: string[]; policyId?: string; type?: string; scopeType?: string; scopeId?: string },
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
  create(grant: ApprovalGrant): Promise<ApprovalGrant>;
  save(grant: ApprovalGrant): Promise<ApprovalGrant>;
};

export type TApprovalsLocks = TStoreLocks & {
  // Frozen key and hash: pods of the previous release claim the same records during a deploy.
  linkedRecords(keys: string[]): Promise<void>;
};

export type TApprovalsStores = {
  approvalPolicyStore: TApprovalPolicyStore;
  approvalRequestStore: TApprovalRequestStore;
  approvalGrantStore: TApprovalGrantStore;
  locks: TApprovalsLocks;
};

export type TAccessStatus = {
  accessStatus: ApprovalAccessStatus;
  grantExpiresAt: Date | null;
  pendingRequestId: string | null;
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

export type TApprovalApprover = { type: ApproverType; id: string };

// Read access to Approvals' own data, handed to a type's hooks as an argument so a type never builds its own queries
// on the approval tables and the module and the types it serves need no wiring cycle.
export type TApprovalReads = {
  listPolicies(
    filter: { type: string; projectId: string; scopeType?: string | null; scopeId?: string | null },
    options?: TReadOptions
  ): Promise<TApprovalPolicyView[]>;
  findPolicy(policyId: string, options?: TReadOptions): Promise<TApprovalPolicyView | null>;
  listActiveGrants(
    filter: { type: string; projectId: string; grantee: TRequesterFilter },
    options?: TReadOptions
  ): Promise<TApprovalGrantView[]>;
};

export type TApprovalNotification = {
  inApp?: { type: NotificationType; title: string; body: string; link?: string };
  email?: { subjectLine: string; template: SmtpTemplates; substitutions: Record<string, unknown> };
  chat?: { workflowIntegrationId: string; channelIds: string[]; message: ChatMessage }[];
  slackDirectMessage?: { workflowIntegrationId: string; allowDecisions: boolean; message: TSlackMessage };
};

// What issuing a grant needs from the type, read before the approval transaction opens.
export type TApprovalGrantSpec = { attributes: unknown; expiresAt: Date | null };

export type TAutoApprovalDevice = {
  verificationId: string;
  serialNumber: string;
  facts: unknown;
  policy: unknown;
} | null;

// The one extension point. A product implements it next to the code that owns the resource and registers it with
// approvals.registerType before approvals.start(). Only type, matchPolicy and validateConstraints are required;
// everything else falls back to shared behavior. Hooks run before the approval transaction or after it commits,
// never inside it, so none of them gets a transaction.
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
  // After the grant commits, for anything the grant implies outside Approvals' tables. Must not throw.
  afterGrantIssued?(args: { request: TApprovalRequestView; grant: TApprovalGrantView }): Promise<void>;
  // After the approval that completes the request commits. Must never throw: the approval can't be undone.
  postApprovalRoutine?(request: TApprovalRequestView, actor?: TApprovalActor): Promise<void>;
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
    action: ApprovalAuditAction;
    request: TApprovalRequestView;
    grantId?: string;
    actorId: string;
    comment?: string;
    bypassReason?: string;
  }): Promise<unknown>;
  buildNotification?(args: {
    event: ApprovalNotificationEvent;
    request: TApprovalRequestView;
    decidedBy?: string;
    comment?: string;
    bypassReason?: string;
    failureReason?: string;
  }): Promise<TApprovalNotification | null>;
  // Called inside the transaction to build the outbox event, so it must not touch the database.
  buildEvent?(args: {
    event: ApprovalNotificationEvent | ApprovalRequestClosure;
    request: TApprovalRequestView;
  }): TEventInput | null;
  allowsSlackDecisions?(request: TApprovalRequestView, workflowIntegrationId: string): Promise<boolean>;
  filterActiveApprovers?(request: TApprovalRequestView, approvers: TApprovalApprover[]): Promise<TApprovalApprover[]>;

  isLiveApprover?(args: {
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
