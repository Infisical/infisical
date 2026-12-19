import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";

import { DelegatedApprovalRequest, TDelegatedApprovalRequestRecord } from "../models/delegated-approval-request";
import { DelegatedApprovalRequestStatus } from "../models/delegated-enums";
import { DelegatedRequestTransition } from "../models/delegated-request-transition";
import { TDelegatedApprovalRequestInScope, TDelegatedApprovalRequestStore } from "../services/dependencies";
import { clone, InMemoryApprovalsState } from "./in-memory-approvals-state";

// structuredClone turns a Buffer into a plain Uint8Array, so the token is copied back into one.
const copy = (row: TDelegatedApprovalRequestRecord): TDelegatedApprovalRequestRecord => ({
  ...clone({ ...row, encryptedCallbackToken: null }),
  encryptedCallbackToken: row.encryptedCallbackToken ? Buffer.from(row.encryptedCallbackToken) : null
});

const toModel = (row: TDelegatedApprovalRequestRecord) => DelegatedApprovalRequest.restore(copy(row));

// Mirrors the Postgres store's conditional updates: a write whose expected values no longer hold changes nothing and
// returns null.
export class InMemoryDelegatedApprovalRequestStore implements TDelegatedApprovalRequestStore {
  constructor(private readonly state: InMemoryApprovalsState) {}

  private get rows() {
    return this.state.rows.delegatedRequests;
  }

  private write(row: TDelegatedApprovalRequestRecord, changes: Partial<TDelegatedApprovalRequestRecord>) {
    const stored = { ...row, ...changes, updatedAt: this.state.touch(row.updatedAt) };
    this.rows.set(stored.id, copy(stored));
    return toModel(stored);
  }

  async findById(id: string) {
    const row = this.rows.get(id);
    return row ? toModel(row) : null;
  }

  async findByRequestId(requestId: string) {
    const row = [...this.rows.values()].find((candidate) => candidate.requestId === requestId);
    return row ? toModel(row) : null;
  }

  async listByRequestIds(requestIds: string[]) {
    return [...this.rows.values()].filter((row) => requestIds.includes(row.requestId)).map(toModel);
  }

  async findByProviderRequestId(providerRequestId: string): Promise<TDelegatedApprovalRequestInScope | null> {
    const row = [...this.rows.values()].find((candidate) => candidate.providerRequestId === providerRequestId);
    const approvalRequest = row ? this.state.rows.requests.get(row.requestId) : undefined;
    if (!row || !approvalRequest) return null;
    return {
      request: toModel(row),
      organizationId: approvalRequest.organizationId,
      projectId: approvalRequest.projectId
    };
  }

  async create(request: DelegatedApprovalRequest) {
    const record = request.toJSON();
    if ([...this.rows.values()].some((row) => row.requestId === record.requestId)) {
      throw new RuleViolationError({
        message: `Approval request with ID '${record.requestId}' already has a delegated approval request`
      });
    }
    if (!this.state.rows.requests.has(record.requestId)) {
      throw new EntityNotFoundError({ message: `Approval request with ID '${record.requestId}' not found` });
    }
    const now = this.state.now();
    const stored = { ...record, createdAt: now, updatedAt: now };
    this.rows.set(stored.id, copy(stored));
    return toModel(stored);
  }

  async apply(id: string, transition: DelegatedRequestTransition) {
    const { expected, columns, details } = transition.toJSON();
    const row = this.rows.get(id);
    if (!row) return null;
    if (expected.status !== undefined && row.status !== expected.status) return null;
    if (expected.dispatchEventId !== undefined && row.dispatchEventId !== expected.dispatchEventId) return null;
    return this.write(row, {
      ...columns,
      ...(Object.keys(details).length ? { details: { ...row.details, ...clone(details) } } : {})
    });
  }

  async issueCallbackToken(id: string, encryptedCallbackToken: Buffer) {
    const row = this.rows.get(id);
    if (!row || row.encryptedCallbackToken) return false;
    this.write(row, { encryptedCallbackToken });
    return true;
  }

  async claimDecisionRead(id: string, { staleBefore, now }: { staleBefore: Date; now: Date }) {
    const row = this.rows.get(id);
    if (!row || row.status !== DelegatedApprovalRequestStatus.WaitingApproval) return null;
    if (row.decisionReadRequestedAt && row.decisionReadRequestedAt >= staleBefore) return null;
    return this.write(row, { decisionReadRequestedAt: now });
  }

  async incrementCallbackAttempts(id: string) {
    const row = this.rows.get(id);
    if (!row) return null;
    return this.write(row, { callbackAttempts: row.callbackAttempts + 1 });
  }
}
