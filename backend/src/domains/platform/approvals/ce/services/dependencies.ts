import { TReadOptions } from "@app/domains/lib/data-access";
import { TStoreLocks } from "@app/domains/lib/transactions";

import { ApprovalGrant } from "../models/approval-grant";
import { ApprovalPolicy } from "../models/approval-policy";
import { ApprovalRequest } from "../models/approval-request";
import { ApprovalAccessStatus, ApprovalRequestGrantStatus, ApprovalRequestStatus } from "../models/enums";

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
