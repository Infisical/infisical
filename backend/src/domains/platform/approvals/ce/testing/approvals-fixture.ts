import { randomUUID } from "node:crypto";

import { ApprovalGrant } from "../models/approval-grant";
import { ApprovalPolicy, TCreateApprovalPolicyInput } from "../models/approval-policy";
import { ApprovalRequest } from "../models/approval-request";
import { ApprovalPolicyType, ApproverType } from "../models/enums";
import { TPolicyStepRecord } from "../models/policy-step";
import { Requester } from "../models/requester";
import { TAutoApprovalConfigInput } from "../services/dependencies";
import { InMemoryApprovalsStores } from "./in-memory-approvals-stores";

export const userApprover = (id: string) => ({ type: ApproverType.User, id });
export const groupApprover = (id: string) => ({ type: ApproverType.Group, id });

export const step = (approvers: { type: ApproverType; id: string }[], requiredApprovals = 1): TPolicyStepRecord => ({
  name: null,
  requiredApprovals,
  notifyApprovers: true,
  approvers
});

export const policyFixture = (overrides: Partial<TCreateApprovalPolicyInput> = {}): ApprovalPolicy =>
  ApprovalPolicy.create({
    projectId: randomUUID(),
    organizationId: randomUUID(),
    type: ApprovalPolicyType.PamAccess,
    name: "Production access",
    conditions: [],
    constraints: {},
    steps: [step([userApprover(randomUUID())])],
    scopeType: null,
    scopeId: null,
    ...overrides
  });

// Rows written straight to the stores, for state a test starts from rather than the behavior it checks.
export class ApprovalsSeeder {
  constructor(private readonly memory: InMemoryApprovalsStores) {}

  policy(overrides: Partial<TCreateApprovalPolicyInput> = {}): Promise<ApprovalPolicy> {
    return this.memory.stores.approvalPolicyStore.create(policyFixture(overrides));
  }

  async autoApprovalRules(policyId: string, config?: TAutoApprovalConfigInput): Promise<void> {
    await this.memory.stores.autoApprovalConfigStore.replace(
      policyId,
      config ?? {
        inputs: [],
        rules: [
          { name: "Trusted requester", conditions: [{ subject: "requester", constraint: "is-one-of", values: [] }] }
        ]
      }
    );
  }

  request(
    policy: ApprovalPolicy,
    {
      requesterId = randomUUID(),
      payload = { resourceId: randomUUID() },
      expiresAt = null,
      now
    }: { requesterId?: string; payload?: unknown; expiresAt?: Date | null; now?: Date } = {}
  ): Promise<ApprovalRequest> {
    return this.memory.stores.approvalRequestStore.create(
      ApprovalRequest.open(
        {
          projectId: policy.projectId,
          organizationId: policy.organizationId,
          policy: {
            id: policy.id,
            type: policy.type,
            scopeType: policy.scopeType,
            scopeId: policy.scopeId,
            steps: policy.steps
          },
          requester: Requester.user(requesterId, { name: "Rae", email: "rae@example.com" }),
          payload,
          expiresAt
        },
        now
      )
    );
  }

  grant(request: ApprovalRequest, attributes: unknown = request.payload): Promise<ApprovalGrant> {
    return this.memory.stores.approvalGrantStore.create(ApprovalGrant.issue({ attributes, expiresAt: null }, request));
  }
}
