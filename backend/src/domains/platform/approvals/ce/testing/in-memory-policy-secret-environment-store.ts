import { ApprovalPolicyType } from "../models/enums";
import { PolicySecretEnvironment } from "../models/policy-secret-environment";
import { TPolicySecretEnvironmentStore } from "../services/dependencies";
import { clone, InMemoryApprovalsState } from "./in-memory-approvals-state";

export class InMemoryPolicySecretEnvironmentStore implements TPolicySecretEnvironmentStore {
  constructor(private readonly state: InMemoryApprovalsState) {}

  private get rows() {
    return this.state.rows.secretEnvironments;
  }

  private policyOf(policyId: string) {
    return this.state.rows.policies.get(policyId);
  }

  async listInEnvironment(filter: { envId: string; policyIds: string[] }) {
    return this.rows
      .filter((row) => row.envId === filter.envId && filter.policyIds.includes(row.policyId))
      .map((row) => PolicySecretEnvironment.restore(clone(row)));
  }

  // Memory has no row locks.
  // eslint-disable-next-line class-methods-use-this
  async lockByPolicyId() {}

  async create(environments: PolicySecretEnvironment[]) {
    this.rows.push(...environments.map((environment) => environment.toJSON()));
  }

  async deleteByPolicyId(policyId: string) {
    this.state.rows.secretEnvironments = this.rows.filter((row) => row.policyId !== policyId);
  }

  async findSecretAccessPolicyForPath(filter: { envIds: string[]; secretPath: string; excludePolicyId?: string }) {
    const match = this.rows.find(
      (row) =>
        this.policyOf(row.policyId)?.type === ApprovalPolicyType.SecretAccess &&
        row.policyId !== filter.excludePolicyId &&
        filter.envIds.includes(row.envId) &&
        row.secretPath === filter.secretPath
    );
    return match
      ? { policyId: match.policyId, policyName: this.policyOf(match.policyId)!.name, envId: match.envId }
      : null;
  }

  async findPolicyInEnvironment(envId: string) {
    const policy = this.rows
      .filter((row) => row.envId === envId)
      .map((row) => this.policyOf(row.policyId))
      .find(Boolean);
    return policy ? { policyName: policy.name, policyType: policy.type as ApprovalPolicyType } : null;
  }

  async countPoliciesByEnvIds(envIds: string[]) {
    const policies = new Map<string, Set<string>>();
    this.rows
      .filter((row) => envIds.includes(row.envId))
      .forEach((row) => policies.set(row.envId, (policies.get(row.envId) ?? new Set()).add(row.policyId)));
    return Object.fromEntries([...policies].map(([envId, ids]) => [envId, ids.size]));
  }
}
