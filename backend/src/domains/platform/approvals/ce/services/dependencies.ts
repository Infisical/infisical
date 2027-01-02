import { ProjectType } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { TReadOptions } from "@app/domains/lib/data-access";
import type { SmtpTemplates } from "@app/domains/lib/mail";
import { TTelemetryEntry } from "@app/domains/lib/telemetry";
import { TStoreLocks, TTransaction } from "@app/domains/lib/transactions";
import type { TAppConnection } from "@app/domains/platform/app-connections/ce/module";
import type { TAuditLogEvent } from "@app/domains/platform/audit-log-core/ce/module";
import type { TEventInput } from "@app/domains/platform/events/ce/module";
import type { NotificationType } from "@app/domains/platform/in-app-notifications/ce/module";
import type { TActorContextService } from "@app/domains/platform/organizations/ce/module";
import type { ChatMessage } from "@app/domains/platform/workflow-integrations/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import type { TSlackPayload } from "@app/lib/slack/slack-webhook";

import { ApprovalGrant, TApprovalGrantRecord } from "../models/approval-grant";
import { ApprovalPolicy, TApprovalPolicyRecord } from "../models/approval-policy";
import { ApprovalRequest, TApprovalRequestRecord } from "../models/approval-request";
import { ApprovalSlackMessage } from "../models/approval-slack-message";
import { TApproverRecord } from "../models/approver";
import { AutoApprovalConfig } from "../models/auto-approval-config";
import { TAutoApprovalDeviceCheck } from "../models/auto-approval-types";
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
  ApprovalRequestClosure,
  ApprovalRequestGrantStatus,
  ApprovalRequestStatus,
  PolicyManagementAction
} from "../models/enums";
import { PolicySecretEnvironment, TPolicySecretEnvironmentRecord } from "../models/policy-secret-environment";

// scopeType null = project-level policies only, undefined = any.
export type TPolicyScopeFilter = {
  type: string;
  projectId: string;
  scopeType?: string | null;
  scopeId?: string | null;
};

export type TRequestableScope = { scopeId: string; hasApprovers: boolean };

// Naming neither userId nor groupId matches nothing.
export type TApproverSubjectFilter = {
  projectId: string;
  scopeType?: string;
  scopeId?: string;
  userId?: string;
  groupId?: string;
};

// Naming no users and no group matches nothing.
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
  // Take row locks, so run the decision that follows on the same transaction.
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
  // Scopes whose policy names an approver or has an auto-approval rule.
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
  // Doesn't write the policy rows, so their updatedAt stays.
  removeStepApprover(filter: TApproverSubjectFilter): Promise<void>;
  removeBypasser(filter: TApproverSubjectFilter): Promise<void>;
  removeUserStepApprovers(filter: TUserApproversInScopes & { projectIds: string[] }): Promise<void>;
  // Selects the orgs' projects (pending deletion included) in SQL: a big org's ids would blow the bind limit.
  removeUserStepApproversInOrgs(filter: TUserApproversInScopes & { orgIds: string[] }): Promise<void>;
  removeUserBypassersInOrgs(filter: TUserApproversInScopes & { orgIds: string[] }): Promise<void>;
};

// The environments and secret path each secrets management policy governs.
export type TPolicySecretEnvironmentStore = {
  listInEnvironment(
    filter: { envId: string; policyIds: string[] },
    options?: TReadOptions
  ): Promise<PolicySecretEnvironment[]>;
  lockByPolicyId(policyId: string): Promise<void>;
  create(environments: PolicySecretEnvironment[]): Promise<void>;
  deleteByPolicyId(policyId: string): Promise<void>;
  // Another secret access policy governing exactly this path in one of the envs.
  findSecretAccessPolicyForPath(
    filter: { envIds: string[]; secretPath: string; excludePolicyId?: string },
    options?: TReadOptions
  ): Promise<{ policyId: string; policyName: string; envId: string } | null>;
  findPolicyInEnvironment(
    envId: string,
    options?: TReadOptions
  ): Promise<{ policyName: string; policyType: ApprovalPolicyType } | null>;
  // Envs with no policies are left out.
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
  // Grants survive with no request. Without a type, deletes requests of every type.
  deleteInScope(scope: { type?: string; scopeType: string; scopeId: string }): Promise<void>;
  listByIds(ids: string[], options?: TReadOptions): Promise<ApprovalRequest[]>;
  // Newest first.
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
  // Refused when another writer changed the request's status since it was read.
  save(request: ApprovalRequest): Promise<ApprovalRequest>;
  closeOpenByPolicy(policyId: string): Promise<void>;
  // One conditional update, returns what it moved. Skips requests another writer already closed, which keeps
  // rolling deploys with old pods safe.
  closePending(
    filter: TPendingRequestSelector,
    status: ApprovalRequestStatus.Cancelled | ApprovalRequestStatus.Expired
  ): Promise<ApprovalRequest[]>;
  closeOverdue(limit: number): Promise<ApprovalRequest[]>;
  // Whether an approved request on the policy already used this record in an auto-approval form field.
  hasApprovedRequestLinkingRecord(record: TLinkedRecord, options?: TReadOptions): Promise<boolean>;
  // Same, for rule-approved requests that stay open until merged (secret change).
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
  // Leaves the revoking user empty.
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
  // Policies with no stored inputs or rules are left out.
  findByPolicyIds(policyIds: string[], options?: TReadOptions): Promise<Map<string, AutoApprovalConfig>>;
  // Null when the policy stores no inputs or rules.
  findByPolicyId(policyId: string, options?: TReadOptions): Promise<AutoApprovalConfig | null>;
  // Throws RuleViolationError when a rule reads a form field the config doesn't declare.
  replace(policyId: string, config: TAutoApprovalConfigInput): Promise<void>;
};

export type TApprovalsLocks = TStoreLocks & {
  // Don't change the key or hash: previous-release pods claim the same records during a deploy.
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

// Found by the provider's record id; org and project come from the approval request.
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
  // Throws RuleViolationError when the approval request already has one, EntityNotFoundError when it's gone.
  create(request: DelegatedApprovalRequest): Promise<DelegatedApprovalRequest>;
  // One conditional update. Null when the row no longer matches what the transition expects, so only one of
  // several concurrent writers gets the row back.
  apply(id: string, transition: DelegatedRequestTransition): Promise<DelegatedApprovalRequest | null>;
  // False when another writer stored a token first.
  issueCallbackToken(id: string, encryptedCallbackToken: Buffer): Promise<boolean>;
  // Claims when there's no claim or it's older than staleBefore. Concurrent claims serialize on the row lock and
  // only one gets the row back.
  claimDecisionRead(id: string, input: { staleBefore: Date; now: Date }): Promise<DelegatedApprovalRequest | null>;
  incrementCallbackAttempts(id: string): Promise<DelegatedApprovalRequest | null>;
};

export type TApprovalSlackMessageStore = {
  create(message: ApprovalSlackMessage): Promise<void>;
  findById(id: string, options?: TReadOptions): Promise<ApprovalSlackMessage | null>;
  // Oldest first. The close rewrite reads the primary since a close can land moments after a DM is stored.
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

// Records, not models, so a type's hooks never reach a model's methods.
export type TApprovalPolicyView = TApprovalPolicyRecord;
export type TApprovalRequestView = TApprovalRequestRecord;
export type TApprovalGrantView = TApprovalGrantRecord;

// An authenticated actor, or the approver a Slack click acts as.
export type TApprovalActor = TActorContext & {
  id: string;
  type: ActorType;
  orgId: string;
  authMethod: string | null;
};

export const toApprovalActor = (actor: TActorContext): TApprovalActor => ({
  ...actor,
  id: actor.principal.id,
  type: actor.principal.type,
  authMethod: actor.principal.type === ActorType.USER ? actor.principal.authMethod : null,
  orgId: actor.org.id
});

export type TApprovalApprover = TApproverRecord;

export type TPolicyCountFilter = { types: string[]; projectIds: string[]; excludeScopeType?: string };

// Passed to type hooks so types never query the approval tables themselves and there's no wiring cycle.
export type TApprovalReads = {
  listPolicies(
    filter: { type: string; projectId: string; scopeType?: string | null; scopeId?: string | null },
    options?: TReadOptions
  ): Promise<TApprovalPolicyView[]>;
  findPolicy(policyId: string, options?: TReadOptions): Promise<TApprovalPolicyView | null>;
  listPoliciesByIds(policyIds: string[], options?: TReadOptions): Promise<TApprovalPolicyView[]>;
  countPolicies(filter: TPolicyCountFilter, options?: TReadOptions): Promise<number>;
  // No permission check.
  findRequest(requestId: string, options?: TReadOptions): Promise<TApprovalRequestView | null>;
  listRequestsByIds(requestIds: string[], options?: TReadOptions): Promise<TApprovalRequestView[]>;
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

// Approve and Deny buttons only when allowDecisions.
export type TApprovalSlackDirectMessage = {
  workflowIntegrationId: string;
  allowDecisions: boolean;
  message: TSlackPayload;
};

// Read before the approval transaction opens.
export type TApprovalGrantSpec = { attributes: unknown; expiresAt: Date | null };

export type TAutoApprovalDevice = TAutoApprovalDeviceCheck | null;

export type TReportApprovedActionFailure = (failureReason: string) => Promise<void>;

export type OptOut = { readonly optedOut: string };
// A hook a product must either write or decline, saying why, so a missing one is never an oversight.
export type RequiredHook<F> = F | OptOut;
export const optOut = (reason: string): OptOut => ({ optedOut: reason });
export const hookOf = <F extends (...args: never[]) => unknown>(hook: RequiredHook<F>): F | undefined =>
  typeof hook === "function" ? hook : undefined;

// Where a policy lives and a request is judged. scopeType and scopeId are null at the project.
export type TApprovalScopeTarget = {
  orgId: string;
  projectId: string;
  scopeType: string | null;
  scopeId: string | null;
};

// A scope other than the project (a PAM folder, a PKI Application, a signer). Types can share one.
export type TApprovalScope = {
  scopeType: ApprovalPolicyScope;
  resolveProjectId(scopeId: string): Promise<string>;
  assertCanManagePolicies(args: {
    projectId: string;
    scopeId: string;
    actor: TApprovalActor;
    action: PolicyManagementAction;
  }): Promise<void>;
  // May throw when the actor can't enter the scope at all.
  canReadRequests(args: { projectId: string; scopeId: string; actor: TApprovalActor }): Promise<boolean>;
  canReadGrants(args: { projectId: string; scopeId: string; actor: TApprovalActor }): Promise<boolean>;
  // Asked when the actor can't revoke every grant in the project. Without it, only project-wide revoke counts.
  assertCanRevokeGrants?(args: { projectId: string; scopeId: string; actor: TApprovalActor }): Promise<void>;
};

export type TApprovalPolicyRules = {
  match(reads: TApprovalReads, projectId: string, inputs: unknown): Promise<TApprovalPolicyView | null>;
  validate(policy: TApprovalPolicyView, requestData: unknown): { valid: boolean; errors?: string[] };
  noMatchMessage?: string;
  onePerScope?: boolean;
  // Policies can only be created on this scope, though the type's requests can be listed on its other ones.
  requiredScope?: ApprovalPolicyScope;
  // Merges an update into the stored constraints. Without it, an update replaces them.
  mergeConstraints?(stored: unknown, update: unknown): unknown;
  // After the manage check, before any other create check.
  assertPlanAllows?(args: { projectId: string; actor: TApprovalActor }): Promise<void>;
  // After the one-policy-per-scope check, so a duplicate gets that error rather than the cap's.
  assertWithinLimit?(args: { actor: TApprovalActor; reads: TApprovalReads }): Promise<void>;
};

export type TActiveApproversArgs = TApprovalScopeTarget & {
  approvers: TApprovalApprover[];
  // Set under the request's lock. Read only through the owning domain's within(tx) then: any other read takes a
  // second connection while this one is held.
  tx?: TTransaction;
};

export type TSelfApproval =
  | "allow"
  | { deny: string }
  | { policySetting: { allows(policy: TApprovalPolicyView): boolean; refusal: string } };

export type TApproverRefusals = {
  noAccess: string;
  // For someone who has access, but not through the group that names them. Falls back to noAccess.
  groupLostAccess?: string;
  // Only with requireCurrentPolicy.
  policyGone?: string;
};

export type TApproverRules = {
  // Which of these approvers still have access. A request keeps the approvers it was raised with, so this is asked on
  // every approve and reject (before the lock and again under it), for the inbox, for notices and when a policy is
  // saved. A user counts directly or through a group, a group only while the group itself has access.
  filterActiveApprovers(args: TActiveApproversArgs): Promise<TApprovalApprover[]>;
  refusals: TApproverRefusals | ((target: TApprovalScopeTarget) => TApproverRefusals);
  // Refuses a policy save naming someone filterActiveApprovers drops.
  describeIneligible?(args: {
    projectId: string;
    scopeId: string | null;
    ineligible: TApprovalApprover[];
    as: "approver" | "bypasser";
  }): string | undefined | Promise<string>;
  // The reviewer must also be named on the scope's current policy, not only on the request.
  requireCurrentPolicy?: boolean;
  selfApproval: TSelfApproval;
};

export type TDecisionRules = {
  // Refuses approving a request whose subject changed since it was raised. A rejection is always allowed. Runs before
  // the lock, so it can read freely.
  assertRequestValid: RequiredHook<(request: TApprovalRequestView) => Promise<void>>;
  // Pending requests that can never pass because too few of their approvers can still approve.
  findBlockedRequestIds?(requests: TApprovalRequestView[]): Promise<Set<string>>;
};

// Approving gives the requester access that lasts until it expires or is revoked.
export type TGrantOutcome = {
  kind: "grant";
  // Called before the approval transaction.
  prepare(request: TApprovalRequestView, breakGlass: { bypassReason: string } | null): Promise<TApprovalGrantSpec>;
  // Whether a grant's attributes, or a request's payload, cover what these inputs name.
  matches(payload: unknown, inputs: unknown): boolean;
  // A grant can be issued before it can be used (a signing window). Without it, a grant works at once.
  hasStarted?(attributes: unknown, now: Date): boolean;
  // Runs in the approval's transaction so the access outside Approvals' tables never lags the approval; throwing
  // rolls it back. DB writes only, through the owning domain's within(tx), since the request row is locked. See
  // "Approvals and Access Control share a transaction" in domains/AGENTS.md.
  applyInTransaction: RequiredHook<
    (tx: TTransaction, args: { request: TApprovalRequestView; grant: TApprovalGrantView }) => Promise<void>
  >;
  // Ends what the grant opened, in the revocation's transaction: a throw keeps the grant active. DB writes only. The
  // returned callback runs after the commit, for signals that can't be undone, and must not throw.
  revokeInTransaction: RequiredHook<
    (tx: TTransaction, args: { grant: TApprovalGrantView; actorId: string }) => Promise<() => void>
  >;
  // Replaces the project and scope checks.
  assertCanRevoke?(args: {
    grant: TApprovalGrantView;
    request: TApprovalRequestView | null;
    actor: TApprovalActor;
  }): Promise<void>;
};

// Approving runs something once.
export type TActionOutcome = {
  kind: "action";
  // Must never throw: the approval already committed. If the approved action fails, call reportFailure.
  runAfterCommit(
    request: TApprovalRequestView,
    actor: TApprovalActor | undefined,
    reads: TApprovalReads,
    reportFailure: TReportApprovedActionFailure
  ): Promise<void>;
  // Also runs when a pending request is cancelled, or closed because its policy was deleted. Check request.status.
  onRejected?(request: TApprovalRequestView): Promise<void>;
};

export type TApprovalRequestRules = {
  // Replaces the project-wide ApprovalRequests Create check. Not asked when assertCanCreate is set.
  assertCanSubmit?(args: { projectId: string; actor: TApprovalActor }): Promise<void>;
  // Once the policy matched. Owns the whole create check.
  assertCanCreate?(args: {
    reads: TApprovalReads;
    projectId: string;
    policy: TApprovalPolicyView;
    requestData: unknown;
    actor: TApprovalActor;
    hasAutoApprovalRules: boolean;
    skipsAutoApproval: boolean;
  }): Promise<void>;
  // Only for requests about to be stored as pending (after auto-approval).
  assertCanStayPending?(args: {
    projectId: string;
    requestData: unknown;
    actor: TApprovalActor;
    skipsApproverNotification: boolean;
  }): Promise<void>;
  // Runs under the request's lock. Throws when the product refuses (code signing, with no access left).
  assertCanWithdraw?(args: { request: TApprovalRequestView; activeGrants: TApprovalGrantView[]; now: Date }): void;
  // Lets the requester reject their own pending request without being a step approver.
  requesterCanReject?: boolean;
  // Another product cancels these requests and revokes their grants. The messages say where.
  managedElsewhere?: { cancelMessage: string; revokeMessage: string };
};

export type TApprovalMessages = {
  notification?(args: {
    event: ApprovalNotificationEvent;
    request: TApprovalRequestView;
    decidedBy?: string;
    comment?: string;
    bypassReason?: string;
    failureReason?: string;
  }): Promise<TApprovalNotification | null>;
  // Runs inside the transaction, so it must not touch the database.
  event?(args: {
    event: ApprovalNotificationEvent | ApprovalRequestClosure;
    request: TApprovalRequestView;
  }): TEventInput | null;
  // Emits Requested again each time a later step starts.
  announceEachStep?: boolean;
  audit?(args: {
    reads: TApprovalReads;
    action: ApprovalAuditAction;
    request: TApprovalRequestView;
    grantId?: string;
    actorId: string;
    comment?: string;
    bypassReason?: string;
  }): Promise<TAuditLogEvent | null>;
  telemetry?(args: {
    action: ApprovalAuditAction;
    request: TApprovalRequestView;
    decision?: string;
  }): Promise<TTelemetryEntry | null>;
};

// Each is off for a type that leaves it out.
export type TApprovalFeatures = {
  autoApproval?: {
    allows?(args: { projectId: string; requestData: unknown }): Promise<boolean>;
    // The requester's device, judged by the type's own posture policy. Without it, the type's rules can't check
    // device posture.
    getDevice?(args: { projectId: string; requestData: unknown; actor: TApprovalActor }): Promise<TAutoApprovalDevice>;
  };
  breakGlass?: {
    isEligible(args: {
      request: TApprovalRequestView;
      policy: TApprovalPolicyView;
      bypassers: TApprovalApprover[];
      actor: TApprovalActor;
      userGroupIds: Set<string>;
    }): Promise<boolean>;
  };
  slack?: {
    allowsDecisions(request: TApprovalRequestView, workflowIntegrationId: string): Promise<boolean>;
  };
  // Lets an external system (ServiceNow) decide requests.
  externalReview?: {
    // What the system is shown, and what its approved permissions are checked against. Throws bullmq's
    // UnrecoverableError for a request that can never be sent.
    buildDetails(request: TApprovalRequestView): TDelegatedApprovalDispatchDetails;
  };
};

// The one extension point: register it with approvals.registerType before approvals.start(). Optional parts fall back
// to shared behavior. Hooks run outside the approval transaction unless their comment says otherwise.
export type TApprovalType = {
  type: ApprovalPolicyType;
  // Project uses the project's own checks. A type that leaves it out can't be read or managed project-wide.
  scopes: [TApprovalTypeScope, ...TApprovalTypeScope[]];
  policy: TApprovalPolicyRules;
  approvers: TApproverRules;
  decision: TDecisionRules;
  outcome: TGrantOutcome | TActionOutcome;
  requests?: TApprovalRequestRules;
  messages?: TApprovalMessages;
  features?: TApprovalFeatures;
};

export type TApprovalTypeScope = ApprovalPolicyScope.Project | TApprovalScope;

export type TSecretAccessDispatchDetails = {
  policyType: ApprovalPolicyType.SecretAccess;
  environment: string;
  secretPath: string;
  permissions: string[];
  isTemporary: boolean;
  temporaryRange: string | null;
};

// Discriminated by the approval policy type. Another policy type is dispatched by adding its arm here
// and features.externalReview on its TApprovalType.
export type TDelegatedApprovalDispatchDetails = TSecretAccessDispatchDetails;

export type TDelegatedApprovalDispatchInput = {
  delegatedRequestId: string;
  approvalRequestId: string;
  organizationId: string;
  productType: ProjectType;
  project?: { id: string; name: string }; // project is optional because it is possible that PAM and PKI don't need it
  requester: { name: string; email: string };
  justification: string | null;
  // Plaintext token: never persist or log it.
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

// Throw bullmq's UnrecoverableError when a retry can't help; anything else is retried by the outbox.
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

// Legacy code outside domains (secret access, the legacy audit log writer), passed in through registerLegacyPorts.
export type TDelegatedApprovalLegacyPorts = {
  // The product's own notification (access request webhook). May throw; the caller logs it.
  decisionNotifiers: Record<TDelegatedApprovalSupportedPolicyType, TDelegatedApprovalDecisionNotifier>;
  // Platform as the actor. May throw; the caller logs it.
  recordPlatformAuditLog(input: { orgId: string; projectId: string; event: TAuditLogEvent }): Promise<void>;
};

export type TApprovalSlackDecisionLegacyPorts = {
  // The top-level one, since its contexts carry the audit config decision hooks record with.
  actorContextService: Pick<TActorContextService, "forPrincipal">;
  // Legacy writer, since the recorder would log Slack's callback IP. May throw; the caller tells the approver.
  recordReviewAuditLog(input: {
    orgId: string;
    projectId: string;
    user: { id: string; email: string | null; username: string };
    event: TAuditLogEvent;
  }): Promise<void>;
};

export type TApprovalsLegacyPorts = {
  delegatedApproval: TDelegatedApprovalLegacyPorts;
  slackDecisions: TApprovalSlackDecisionLegacyPorts;
};

// Cloud blocklist (EE, so taken as a type). Non-null when the subject is blocked.
export type TApprovalsBlocklist = {
  findBlock(subject: { orgIds: string[]; userId?: string; email?: string | null }): unknown;
};

export type TApprovalsInstanceCounts = {
  secretApprovalPolicies: number;
  accessApprovalPolicies: number;
};

export type TApprovalsInstanceCountStore = {
  getInstanceCounts(options?: TReadOptions): Promise<TApprovalsInstanceCounts>;
};
