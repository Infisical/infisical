import { ReadFrom } from "@app/domains/lib/data-access";

import { ApprovalGrant } from "../models/approval-grant";
import { ApprovalPolicy } from "../models/approval-policy";
import { ApprovalRequest } from "../models/approval-request";
import { ApprovalPolicyType, ApproverType } from "../models/enums";
import { Requester } from "../models/requester";
import { TApprovalGrantStore, TApprovalPolicyStore, TApprovalRequestStore } from "../services/dependencies";

export type TApprovalStoresHarness = {
  policies: TApprovalPolicyStore;
  requests: TApprovalRequestStore;
  grants: TApprovalGrantStore;
  newProject: () => Promise<{ orgId: string; projectId: string }>;
  newUserId: () => Promise<string>;
};

const primary = { readFrom: ReadFrom.Primary };

// What the policy, request and grant stores do together, run on the Postgres and the in-memory stores.
export const describeApprovalStoresContract = (name: string, setup: () => Promise<TApprovalStoresHarness>) => {
  describe(`${name} approval stores contract`, () => {
    const scenario = async () => {
      const harness = await setup();
      const project = await harness.newProject();
      const [approverId, requesterId] = [await harness.newUserId(), await harness.newUserId()];
      const createPolicy = () =>
        harness.policies.create(
          ApprovalPolicy.create({
            projectId: project.projectId,
            organizationId: project.orgId,
            type: ApprovalPolicyType.SecretAccess,
            name: "Prod",
            conditions: {},
            constraints: {},
            steps: [
              {
                name: null,
                requiredApprovals: 1,
                notifyApprovers: false,
                approvers: [{ type: ApproverType.User, id: approverId }]
              }
            ],
            scopeType: null,
            scopeId: null
          })
        );
      const createRequest = (policy: ApprovalPolicy) =>
        harness.requests.create(
          ApprovalRequest.open({
            projectId: project.projectId,
            organizationId: project.orgId,
            policy: { id: policy.id, type: policy.type, scopeType: null, scopeId: null, steps: policy.snapshotSteps() },
            requester: Requester.user(requesterId, { name: "Rae", email: "rae@example.com" }),
            payload: {}
          })
        );
      const createGrant = (request: ApprovalRequest) =>
        harness.grants.create(ApprovalGrant.issue({ attributes: {}, expiresAt: null }, request));
      return { ...harness, project, approverId, requesterId, createPolicy, createRequest, createGrant };
    };

    test("should list only the active grants of the policy's requests", async () => {
      // Setup
      const { grants, createPolicy, createRequest, createGrant } = await scenario();
      const [policy, otherPolicy] = [await createPolicy(), await createPolicy()];
      const active = await createGrant(await createRequest(policy));
      const revoked = await createGrant(await createRequest(policy));
      revoked.revoke(null, null);
      await grants.save(revoked);
      await createGrant(await createRequest(otherPolicy));

      // Action
      const listed = await grants.listActiveByPolicy(policy.id, primary);

      // Assert
      expect(listed.map((grant) => grant.id)).toEqual([active.id]);
    });
  });
};
