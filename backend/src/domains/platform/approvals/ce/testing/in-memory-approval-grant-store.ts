import { StateConflictError } from "@app/domains/lib/errors";

import { ApprovalGrant, TApprovalGrantRecord } from "../models/approval-grant";
import { ApprovalRequestGrantStatus } from "../models/enums";
import { TApprovalGrantStore, TGrantFilter } from "../services/dependencies";
import { clone, InMemoryApprovalsState } from "./in-memory-approvals-state";

type TStoredGrant = TApprovalGrantRecord & { seq: number };

export class InMemoryApprovalGrantStore implements TApprovalGrantStore {
  private afterFindByIdHook: (() => Promise<void>) | null = null;

  constructor(private readonly state: InMemoryApprovalsState) {}

  // Runs once, right after the next findById returns its copy, so a test can land another writer before the save.
  onceAfterFindById(hook: () => Promise<void>): void {
    this.afterFindByIdHook = hook;
  }

  private get rows() {
    return this.state.rows.grants;
  }

  private read(id: string): ApprovalGrant | null {
    const row = this.rows.get(id);
    return row ? ApprovalGrant.restore(clone(row)) : null;
  }

  private select(predicate: (grant: TStoredGrant) => boolean): ApprovalGrant[] {
    return [...this.rows.values()]
      .filter(predicate)
      .sort((a, b) => a.seq - b.seq)
      .map((row) => ApprovalGrant.restore(clone(row)));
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

  async list(filter: TGrantFilter) {
    return this.select(
      (grant) =>
        grant.type === filter.type &&
        grant.projectId === filter.projectId &&
        (!filter.status || grant.status === filter.status) &&
        (!filter.grantee ||
          (filter.grantee.isMachineIdentity
            ? grant.granteeMachineIdentityId === filter.grantee.id
            : grant.granteeUserId === filter.grantee.id))
    );
  }

  // A grant belongs to the scope of the request that issued it; one without a request reads as project-level.
  async listByScope(filter: { type: string; projectId: string; scopeType: string | null; scopeId: string | null }) {
    return this.select((grant) => {
      if (grant.type !== filter.type || grant.projectId !== filter.projectId) return false;
      const request = grant.requestId ? this.state.rows.requests.get(grant.requestId) : undefined;
      if (filter.scopeType === null) return (request?.scopeType ?? null) === null;
      return request?.scopeType === filter.scopeType && request?.scopeId === filter.scopeId;
    });
  }

  async listByRequestIds(requestIds: string[]) {
    return this.select((grant) => grant.requestId !== null && requestIds.includes(grant.requestId));
  }

  async listActiveByPolicy(policyId: string) {
    return this.select(
      (grant) =>
        grant.status === ApprovalRequestGrantStatus.Active &&
        grant.requestId !== null &&
        this.state.rows.requests.get(grant.requestId)?.policyId === policyId
    );
  }

  async create(grant: ApprovalGrant) {
    if (this.rows.has(grant.id)) throw new Error(`Approval grant ${grant.id} already exists`);
    const record = clone(grant.toJSON());
    this.rows.set(grant.id, { ...record, createdAt: record.createdAt ?? this.state.now(), seq: this.state.nextSeq() });
    return this.read(grant.id) as ApprovalGrant;
  }

  // Only a revocation changes a grant, and only from the status it was read with.
  async save(grant: ApprovalGrant) {
    const stored = this.rows.get(grant.id);
    if (!stored || stored.status !== grant.persistedStatus) {
      throw new StateConflictError({ message: "Grant is not active" });
    }
    const record = grant.toJSON();
    this.rows.set(grant.id, {
      ...stored,
      status: record.status,
      revokedAt: record.revokedAt,
      revokedByUserId: record.revokedByUserId,
      revocationReason: record.revocationReason
    });
    return this.read(grant.id) as ApprovalGrant;
  }

  async expireOverdue(now: Date) {
    let count = 0;
    for (const [id, row] of this.rows) {
      if (row.status === ApprovalRequestGrantStatus.Active && row.expiresAt && new Date(row.expiresAt) < now) {
        this.rows.set(id, { ...row, status: ApprovalRequestGrantStatus.Expired });
        count += 1;
      }
    }
    return count;
  }

  async findByIdForUpdate(id: string) {
    return this.read(id);
  }

  async revokeActiveByIds(ids: string[], now: Date) {
    let count = 0;
    for (const id of ids) {
      const row = this.rows.get(id);
      if (row?.status === ApprovalRequestGrantStatus.Active) {
        this.rows.set(id, { ...row, status: ApprovalRequestGrantStatus.Revoked, revokedAt: now });
        count += 1;
      }
    }
    return count;
  }
}
