import { RuleViolationError } from "@app/domains/lib/errors";

import { ApprovalPolicy, TApprovalPolicyRecord } from "../models/approval-policy";
import { TApproverRecord } from "../models/approver";
import { ApprovalPolicyType, ApproverType } from "../models/enums";
import {
  TApprovalPolicyStore,
  TApproverLookup,
  TApproverSubjectFilter,
  TPolicyCountFilter,
  TPolicyScopeFilter,
  TRequestableScope,
  TUserApproversInScopes
} from "../services/dependencies";
import { clone, InMemoryApprovalsState } from "./in-memory-approvals-state";

const inScope = (policy: TApprovalPolicyRecord, filter: { scopeType?: string | null; scopeId?: string | null }) => {
  if (filter.scopeType === null) return policy.scopeType === null;
  if (typeof filter.scopeType === "string") {
    if (policy.scopeType !== filter.scopeType) return false;
    if (typeof filter.scopeId === "string") return policy.scopeId === filter.scopeId;
  }
  return true;
};

const inScopeType = (policy: TApprovalPolicyRecord, filter: { scopeType?: string; scopeId?: string }) =>
  typeof filter.scopeType !== "string" ||
  (policy.scopeType === filter.scopeType && (typeof filter.scopeId !== "string" || policy.scopeId === filter.scopeId));

const isSubject = (approver: TApproverRecord, filter: { userId?: string; groupId?: string }) =>
  filter.userId
    ? approver.type === ApproverType.User && approver.id === filter.userId
    : approver.type === ApproverType.Group && approver.id === filter.groupId;

const isOneOfUsers = (approver: TApproverRecord, userIds: string[]) =>
  approver.type === ApproverType.User && userIds.includes(approver.id);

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

  async countInProjects({ types, projectIds, excludeScopeType }: TPolicyCountFilter) {
    return this.filter(
      (policy) =>
        types.includes(policy.type) &&
        projectIds.includes(policy.projectId) &&
        (!excludeScopeType || policy.scopeType !== excludeScopeType)
    ).length;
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

  async listNamingApprover(filter: TApproverLookup) {
    if (!filter.projectId && !filter.organizationId) return [];
    if (!filter.userIds?.length && !filter.groupId) return [];
    const names = (approver: TApproverRecord) =>
      filter.userIds?.length
        ? isOneOfUsers(approver, filter.userIds)
        : approver.type === ApproverType.Group && approver.id === filter.groupId;
    return [...this.rows.values()]
      .filter(
        (policy) =>
          (filter.projectId
            ? policy.projectId === filter.projectId
            : policy.organizationId === filter.organizationId) &&
          (!filter.type || policy.type === filter.type) &&
          inScopeType(policy, filter) &&
          policy.steps.some((policyStep) => policyStep.approvers.some(names))
      )
      .map((policy) => ({ id: policy.id, name: policy.name }));
  }

  async create(policy: ApprovalPolicy) {
    if (this.rows.has(policy.id)) throw new Error(`Approval policy ${policy.id} already exists`);
    const record = policy.toJSON();
    const scopeTaken =
      record.type === ApprovalPolicyType.PamAccess &&
      record.scopeId !== null &&
      [...this.rows.values()].some(
        (row) => row.type === record.type && row.scopeType === record.scopeType && row.scopeId === record.scopeId
      );
    if (scopeTaken) {
      throw new RuleViolationError({
        message: "An approval policy already governs this scope. Update it instead of creating another."
      });
    }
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

  // Mirrors the FK cascades: auto-approval rules, secret environments and delegated policies go with it, requests
  // keep their rows with policyId set null.
  async deleteById(id: string) {
    this.rows.delete(id);
    this.state.rows.autoApprovalConfigs.delete(id);
    this.state.rows.delegatedPolicies.forEach((delegated, key) => {
      if (delegated.policyId === id) this.state.rows.delegatedPolicies.delete(key);
    });
    this.state.rows.secretEnvironments = this.state.rows.secretEnvironments.filter((row) => row.policyId !== id);
    this.state.rows.requests.forEach((request) => {
      if (request.policyId === id) Object.assign(request, { policyId: null });
    });
  }

  async deleteInScope(scope: { type?: string; scopeType: string; scopeId: string }) {
    const ids = [...this.rows.values()]
      .filter(
        (row) =>
          (scope.type === undefined || row.type === scope.type) &&
          row.scopeType === scope.scopeType &&
          row.scopeId === scope.scopeId
      )
      .map((row) => row.id);
    await Promise.all(ids.map((id) => this.deleteById(id)));
  }

  private rewrite(
    matches: (policy: TApprovalPolicyRecord) => boolean,
    keeps: { approver?: (approver: TApproverRecord) => boolean; bypasser?: (bypasser: TApproverRecord) => boolean }
  ) {
    [...this.rows.values()].filter(matches).forEach((policy) => {
      const { approver, bypasser } = keeps;
      this.rows.set(policy.id, {
        ...policy,
        steps: approver
          ? policy.steps.map((policyStep) => ({ ...policyStep, approvers: policyStep.approvers.filter(approver) }))
          : policy.steps,
        bypassers: bypasser ? policy.bypassers.filter(bypasser) : policy.bypassers
      });
    });
  }

  async removeStepApprover(filter: TApproverSubjectFilter) {
    if (!filter.userId && !filter.groupId) return;
    this.rewrite((policy) => policy.projectId === filter.projectId && inScopeType(policy, filter), {
      approver: (approver) => !isSubject(approver, filter)
    });
  }

  async removeBypasser(filter: TApproverSubjectFilter) {
    if (!filter.userId && !filter.groupId) return;
    this.rewrite((policy) => policy.projectId === filter.projectId && inScopeType(policy, filter), {
      bypasser: (bypasser) => !isSubject(bypasser, filter)
    });
  }

  async removeUserStepApprovers({
    projectIds,
    userIds,
    scopeTypes
  }: TUserApproversInScopes & { projectIds: string[] }) {
    this.rewrite(
      (policy) =>
        projectIds.includes(policy.projectId) && policy.scopeType !== null && scopeTypes.includes(policy.scopeType),
      { approver: (approver) => !isOneOfUsers(approver, userIds) }
    );
  }

  // In memory a project's org is the org its policies name.
  async removeUserStepApproversInOrgs({ orgIds, userIds, scopeTypes }: TUserApproversInScopes & { orgIds: string[] }) {
    this.rewrite(
      (policy) =>
        orgIds.includes(policy.organizationId) && policy.scopeType !== null && scopeTypes.includes(policy.scopeType),
      { approver: (approver) => !isOneOfUsers(approver, userIds) }
    );
  }

  async removeUserBypassersInOrgs({ orgIds, userIds, scopeTypes }: TUserApproversInScopes & { orgIds: string[] }) {
    this.rewrite(
      (policy) =>
        orgIds.includes(policy.organizationId) && policy.scopeType !== null && scopeTypes.includes(policy.scopeType),
      { bypasser: (bypasser) => !isOneOfUsers(bypasser, userIds) }
    );
  }
}
