import { ApprovalPolicy, TApprovalPolicyRecord } from "../models/approval-policy";
import { ApproverType } from "../models/enums";
import { TApprovalPolicyStore, TPolicyScopeFilter, TRequestableScope } from "../services/dependencies";
import { clone, InMemoryApprovalsState } from "./in-memory-approvals-state";

const inScope = (policy: TApprovalPolicyRecord, filter: { scopeType?: string | null; scopeId?: string | null }) => {
  if (filter.scopeType === null) return policy.scopeType === null;
  if (typeof filter.scopeType === "string") {
    if (policy.scopeType !== filter.scopeType) return false;
    if (typeof filter.scopeId === "string") return policy.scopeId === filter.scopeId;
  }
  return true;
};

const hasApprover = (policy: TApprovalPolicyRecord) => policy.steps.some((step) => step.approvers.length > 0);

export class InMemoryApprovalPolicyStore implements TApprovalPolicyStore {
  constructor(private readonly state: InMemoryApprovalsState) {}

  private get rows() {
    return this.state.rows.policies;
  }

  private read(id: string): ApprovalPolicy | null {
    const row = this.rows.get(id);
    return row ? ApprovalPolicy.restore(clone(row)) : null;
  }

  private filter(predicate: (policy: TApprovalPolicyRecord) => boolean): ApprovalPolicy[] {
    return [...this.rows.values()].filter(predicate).map((row) => ApprovalPolicy.restore(clone(row)));
  }

  async findById(id: string) {
    return this.read(id);
  }

  async findByIdForUpdate(id: string) {
    return this.read(id);
  }

  async findByIdForShare(id: string) {
    return this.read(id);
  }

  async listByScope(filter: TPolicyScopeFilter) {
    return this.filter(
      (policy) => policy.type === filter.type && policy.projectId === filter.projectId && inScope(policy, filter)
    ).sort((a, b) => a.id.localeCompare(b.id));
  }

  async findOneInScope(filter: { type: string; scopeType: string | null; scopeId: string | null }) {
    return (
      this.filter(
        (policy) =>
          policy.type === filter.type && policy.scopeType === filter.scopeType && policy.scopeId === filter.scopeId
      )[0] ?? null
    );
  }

  async listInScopes(filter: { type: string; scopeType: string; scopeIds: string[] }) {
    return this.filter(
      (policy) =>
        policy.type === filter.type &&
        policy.scopeType === filter.scopeType &&
        policy.scopeId !== null &&
        filter.scopeIds.includes(policy.scopeId)
    );
  }

  async listByIds(ids: string[]) {
    return this.filter((policy) => ids.includes(policy.id));
  }

  async listRequestableScopes(filter: { type: string; scopeType: string; scopeIds: string[] }) {
    const byScope = new Map<string, TRequestableScope>();
    [...this.rows.values()]
      .filter(
        (policy) =>
          policy.type === filter.type &&
          policy.scopeType === filter.scopeType &&
          policy.scopeId !== null &&
          filter.scopeIds.includes(policy.scopeId) &&
          (hasApprover(policy) || Boolean(this.state.rows.autoApprovalConfigs.get(policy.id)?.rules.length))
      )
      .forEach((policy) => {
        const scopeId = policy.scopeId as string;
        const hasApprovers = (byScope.get(scopeId)?.hasApprovers ?? false) || hasApprover(policy);
        byScope.set(scopeId, { scopeId, hasApprovers });
      });
    return [...byScope.values()];
  }

  async isProjectApprover(filter: {
    projectId: string;
    userId: string;
    groupIds: string[];
    type?: string;
    scopeType?: string;
  }) {
    return [...this.rows.values()].some(
      (policy) =>
        policy.projectId === filter.projectId &&
        (filter.type === undefined || policy.type === filter.type) &&
        (filter.scopeType === undefined || policy.scopeType === filter.scopeType) &&
        policy.steps.some((step) =>
          step.approvers.some(
            (approver) =>
              (approver.type === ApproverType.User && approver.id === filter.userId) ||
              (approver.type === ApproverType.Group && filter.groupIds.includes(approver.id))
          )
        )
    );
  }

  async create(policy: ApprovalPolicy) {
    if (this.rows.has(policy.id)) throw new Error(`Approval policy ${policy.id} already exists`);
    this.rows.set(policy.id, clone(policy.toJSON()));
    return this.read(policy.id) as ApprovalPolicy;
  }

  // Writes only what the model changed, and moves updatedAt only for a row write, as the Postgres trigger does.
  async save(policy: ApprovalPolicy) {
    const stored = this.rows.get(policy.id);
    if (!stored) throw new Error(`Approval policy ${policy.id} does not exist`);
    const changes = policy.pendingChanges();
    const record = clone(policy.toJSON());
    const next: TApprovalPolicyRecord = { ...stored };
    if (changes.row) {
      Object.assign(next, {
        name: record.name,
        maxRequestTtl: record.maxRequestTtl,
        conditions: record.conditions,
        constraints: record.constraints,
        bypassForMachineIdentities: record.bypassForMachineIdentities,
        enforcementLevel: record.enforcementLevel,
        updatedAt: this.state.touch(stored.updatedAt)
      });
    }
    if (changes.steps) next.steps = record.steps;
    if (changes.bypassers) next.bypassers = record.bypassers;
    this.rows.set(policy.id, next);
    return this.read(policy.id) as ApprovalPolicy;
  }

  // Steps, bypassers and auto-approval rules cascade; requests keep their rows with policyId set null.
  async deleteById(id: string) {
    this.rows.delete(id);
    this.state.rows.autoApprovalConfigs.delete(id);
    this.state.rows.requests.forEach((request) => {
      if (request.policyId === id) Object.assign(request, { policyId: null });
    });
  }

  async deleteInScope(scope: { type: string; scopeType: string; scopeId: string }) {
    const ids = [...this.rows.values()]
      .filter((row) => row.type === scope.type && row.scopeType === scope.scopeType && row.scopeId === scope.scopeId)
      .map((row) => row.id);
    await Promise.all(ids.map((id) => this.deleteById(id)));
  }
}
