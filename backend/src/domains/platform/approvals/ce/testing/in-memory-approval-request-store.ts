import { StateConflictError } from "@app/domains/lib/errors";

import { ApprovalRequest, TApprovalRequestRecord } from "../models/approval-request";
import { ApprovalRequestStatus, ApprovalReviewMode } from "../models/enums";
import { TApprovalRequestStore, TLinkedRecord, TRequesterFilter, TRequestFilter } from "../services/dependencies";
import { clone, InMemoryApprovalsState } from "./in-memory-approvals-state";

type TStoredRequest = TApprovalRequestRecord & { seq: number };

const matchesFilter = (request: TStoredRequest, filter: TRequestFilter) => {
  if (request.type !== filter.type || request.projectId !== filter.projectId) return false;
  if (filter.status && request.status !== filter.status) return false;
  if (filter.scopeType === null) return request.scopeType === null;
  if (typeof filter.scopeType === "string") {
    if (request.scopeType !== filter.scopeType) return false;
    if (typeof filter.scopeId === "string") return request.scopeId === filter.scopeId;
  }
  return true;
};

const newestFirst = (a: TStoredRequest, b: TStoredRequest) =>
  b.createdAt.getTime() - a.createdAt.getTime() || b.seq - a.seq;

const isRequester = (request: TStoredRequest, requester: TRequesterFilter) =>
  requester.isMachineIdentity ? request.machineIdentityId === requester.id : request.requesterId === requester.id;

const linksRecord = (request: TStoredRequest, { connectionId, subject, stableId, recordId }: TLinkedRecord) => {
  const inputs = (request.autoApprovalEvidence as { inputs?: unknown } | null)?.inputs;
  if (!Array.isArray(inputs)) return false;
  return (inputs as { connectionId?: string; subject?: string; stableId?: string; id?: string }[]).some(
    (input) =>
      input.connectionId === connectionId &&
      input.subject === subject &&
      (input.stableId === stableId || input.id === recordId)
  );
};

export class InMemoryApprovalRequestStore implements TApprovalRequestStore {
  private afterFindByIdHook: (() => Promise<void>) | null = null;

  constructor(private readonly state: InMemoryApprovalsState) {}

  // Runs once, right after the next findById returns its copy: a test's way to let another writer land between a
  // service's read and its transaction.
  onceAfterFindById(hook: () => Promise<void>): void {
    this.afterFindByIdHook = hook;
  }

  private get rows() {
    return this.state.rows.requests;
  }

  private read(id: string): ApprovalRequest | null {
    const row = this.rows.get(id);
    return row ? ApprovalRequest.restore(clone(row)) : null;
  }

  private select(predicate: (request: TStoredRequest) => boolean): TStoredRequest[] {
    return [...this.rows.values()].filter(predicate);
  }

  private static toModels(rows: TStoredRequest[]): ApprovalRequest[] {
    return rows.map((row) => ApprovalRequest.restore(clone(row)));
  }

  async findById(id: string) {
    const found = this.read(id);
    const hook = this.afterFindByIdHook;
    if (hook) {
      this.afterFindByIdHook = null;
      await hook();
    }
    return found;
  }

  async findByIdForUpdate(id: string) {
    return this.read(id);
  }

  async listByIds(ids: string[]) {
    return InMemoryApprovalRequestStore.toModels(this.select((request) => ids.includes(request.id)));
  }

  async list(filter: TRequestFilter) {
    return InMemoryApprovalRequestStore.toModels(
      this.select((request) => matchesFilter(request, filter)).sort(newestFirst)
    );
  }

  async listPage(
    filter: TRequestFilter & { scopeType: string; scopeId: string },
    page: { offset?: number; limit?: number }
  ) {
    const matching = this.select((request) => matchesFilter(request, filter)).sort(newestFirst);
    const offset = page.offset ?? 0;
    const sliced = page.limit ? matching.slice(offset, offset + page.limit) : matching.slice(offset);
    return { requests: InMemoryApprovalRequestStore.toModels(sliced), totalCount: sliced.length ? matching.length : 0 };
  }

  async listPendingByRequester(filter: { type: string; projectId: string; requester: TRequesterFilter }) {
    return InMemoryApprovalRequestStore.toModels(
      this.select(
        (request) =>
          request.type === filter.type &&
          request.projectId === filter.projectId &&
          request.status === ApprovalRequestStatus.Pending &&
          isRequester(request, filter.requester)
      )
    );
  }

  async create(request: ApprovalRequest) {
    if (this.rows.has(request.id)) throw new Error(`Approval request ${request.id} already exists`);
    this.rows.set(request.id, { ...clone(request.toJSON()), seq: this.state.nextSeq() });
    return this.read(request.id) as ApprovalRequest;
  }

  // Lands only on the status the request was read with. Steps take the new progress and decisions are appended by id,
  // so a decision another writer stored first is kept.
  async save(request: ApprovalRequest) {
    const stored = this.rows.get(request.id);
    if (!stored || stored.status !== request.persistedStatus) {
      throw new StateConflictError({ message: "Request is not pending" });
    }
    const record = clone(request.toJSON());
    // A revisable review only writes its decision, so the row and its updatedAt stay as they were.
    const reviewOnly = request.reviewMode === ApprovalReviewMode.Revisable && !request.rowChanged;
    const steps = request.hasReplacedSteps
      ? record.steps
      : stored.steps.map((step) => {
          const next = record.steps.find((candidate) => candidate.id === step.id);
          if (!next) return step;
          const known = new Set(step.approvals.map((approval) => approval.id));
          const revised = new Map(next.approvals.map((approval) => [approval.id, approval]));
          return {
            ...step,
            status: next.status,
            startedAt: next.startedAt,
            completedAt: next.completedAt,
            approvals: [
              ...step.approvals.map((approval) => {
                const latest = revised.get(approval.id);
                return latest ? { ...approval, decision: latest.decision, comment: latest.comment } : approval;
              }),
              ...next.approvals.filter((approval) => !known.has(approval.id))
            ]
          };
        });
    this.rows.set(request.id, {
      ...stored,
      status: record.status,
      currentStep: record.currentStep,
      ...(request.hasAutoApprovalChanged && {
        autoApprovedAt: record.autoApprovedAt,
        autoApprovalEvidence: record.autoApprovalEvidence
      }),
      steps,
      updatedAt: reviewOnly ? stored.updatedAt : this.state.touch(stored.updatedAt)
    });
    return this.read(request.id) as ApprovalRequest;
  }

  async closeOpenByPolicy(policyId: string) {
    for (const request of this.select(
      (candidate) => candidate.policyId === policyId && candidate.status === ApprovalRequestStatus.Open
    )) {
      const stored = this.rows.get(request.id)!;
      this.rows.set(request.id, {
        ...stored,
        status: ApprovalRequestStatus.Closed,
        updatedAt: this.state.touch(stored.updatedAt)
      });
    }
  }

  async closePending(
    filter: { ids?: string[]; policyId?: string; type?: string; scopeType?: string; scopeId?: string },
    status: ApprovalRequestStatus.Cancelled | ApprovalRequestStatus.Expired
  ) {
    if (filter.ids && !filter.ids.length) return [];
    const closing = this.select(
      (request) =>
        request.status === ApprovalRequestStatus.Pending &&
        (!filter.ids || filter.ids.includes(request.id)) &&
        (!filter.policyId || request.policyId === filter.policyId) &&
        (!filter.type || request.type === filter.type) &&
        (!filter.scopeType || request.scopeType === filter.scopeType) &&
        (!filter.scopeId || request.scopeId === filter.scopeId)
    );
    return this.close(closing, status);
  }

  async closeOverdue(limit: number) {
    const now = this.state.now();
    const overdue = this.select(
      (request) =>
        request.status === ApprovalRequestStatus.Pending && request.expiresAt !== null && request.expiresAt < now
    ).slice(0, limit);
    return this.close(overdue, ApprovalRequestStatus.Expired);
  }

  async hasApprovedRequestLinkingRecord(record: TLinkedRecord) {
    return (
      this.select(
        (request) =>
          request.policyId === record.policyId &&
          request.status === ApprovalRequestStatus.Approved &&
          linksRecord(request, record)
      ).length > 0
    );
  }

  async hasAutoApprovedRequestLinkingRecord(record: TLinkedRecord) {
    return (
      this.select(
        (request) =>
          request.policyId === record.policyId && request.autoApprovedAt !== null && linksRecord(request, record)
      ).length > 0
    );
  }

  private close(rows: TStoredRequest[], status: ApprovalRequestStatus): ApprovalRequest[] {
    rows.forEach((row) => {
      this.rows.set(row.id, { ...row, status, updatedAt: this.state.touch(row.updatedAt) });
    });
    return rows.map((row) => this.read(row.id) as ApprovalRequest);
  }

  async deleteInScope(scope: { type?: string; scopeType: string; scopeId: string }) {
    this.select(
      (row) =>
        (scope.type === undefined || row.type === scope.type) &&
        row.scopeType === scope.scopeType &&
        row.scopeId === scope.scopeId
    ).forEach((row) => {
      this.rows.delete(row.id);
      this.state.rows.grants.forEach((grant) => {
        if (grant.requestId === row.id) Object.assign(grant, { requestId: null });
      });
      this.state.rows.delegatedRequests.forEach((delegated, id) => {
        if (delegated.requestId === row.id) this.state.rows.delegatedRequests.delete(id);
      });
      this.state.rows.slackMessages.forEach((message, id) => {
        if (message.approvalRequestId === row.id) this.state.rows.slackMessages.delete(id);
      });
    });
  }

  async listPendingByPolicyForUpdate(policyId: string) {
    return InMemoryApprovalRequestStore.toModels(
      this.select((row) => row.policyId === policyId && row.status === ApprovalRequestStatus.Pending)
    );
  }
}
