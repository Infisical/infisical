import { RuleViolationError } from "@app/domains/lib/errors";

import { DelegatedApprovalPolicy } from "../models/delegated-approval-policy";
import { TDelegatedApprovalPolicyStore } from "../services/dependencies";
import { clone, InMemoryApprovalsState } from "./in-memory-approvals-state";

export class InMemoryDelegatedApprovalPolicyStore implements TDelegatedApprovalPolicyStore {
  constructor(private readonly state: InMemoryApprovalsState) {}

  private get rows() {
    return this.state.rows.delegatedPolicies;
  }

  private findRow(policyId: string) {
    return [...this.rows.values()].find((row) => row.policyId === policyId);
  }

  async findByPolicyId(policyId: string) {
    const row = this.findRow(policyId);
    return row ? DelegatedApprovalPolicy.restore(clone(row)) : null;
  }

  async create(policy: DelegatedApprovalPolicy) {
    const record = policy.toJSON();
    if (this.findRow(record.policyId)) {
      throw new RuleViolationError({
        message: `Approval policy with ID '${record.policyId}' already has a delegated approver configured`
      });
    }
    const now = this.state.now();
    const stored = { ...clone(record), createdAt: now, updatedAt: now };
    this.rows.set(stored.id, stored);
    return DelegatedApprovalPolicy.restore(clone(stored));
  }

  async save(policy: DelegatedApprovalPolicy) {
    const record = policy.toJSON();
    const row = this.findRow(record.policyId);
    if (!row) return null;
    const stored = {
      ...row,
      type: record.type,
      connectionId: record.connectionId,
      updatedAt: this.state.touch(row.updatedAt)
    };
    this.rows.set(stored.id, stored);
    return DelegatedApprovalPolicy.restore(clone(stored));
  }

  async deleteByPolicyId(policyId: string) {
    const row = this.findRow(policyId);
    if (!row) return null;
    this.rows.delete(row.id);
    return DelegatedApprovalPolicy.restore(clone(row));
  }
}
