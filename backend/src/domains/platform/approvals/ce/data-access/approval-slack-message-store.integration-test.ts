import { TableName } from "@app/db/schemas";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { ApprovalPolicy } from "../models/approval-policy";
import { ApprovalRequest } from "../models/approval-request";
import { ApprovalPolicyType } from "../models/enums";
import { Requester } from "../models/requester";
import { describeApprovalSlackMessageStoreContract } from "../testing/approval-slack-message-store-contract";
import { ApprovalPolicyStore } from "./approval-policy-store";
import { ApprovalRequestStore } from "./approval-request-store";
import { ApprovalSlackMessageStore } from "./approval-slack-message-store";

const h = setupIntegration();

describeApprovalSlackMessageStoreContract("ApprovalSlackMessageStore", async () => {
  const connection = poolStoreConnection(h.db);
  const policies = new ApprovalPolicyStore(connection);
  const requests = new ApprovalRequestStore(connection);

  return {
    store: new ApprovalSlackMessageStore(connection),
    newApprovalRequest: async () => {
      const org = await h.factories.organization();
      const { project } = await h.factories.project({ orgId: org.id });
      const [approver, requester] = await Promise.all([h.factories.user(), h.factories.user()]);
      const [integration] = await h
        .db(TableName.WorkflowIntegrations)
        .insert({
          orgId: org.id,
          slug: `slack-${crypto.randomUUID().slice(0, 8)}`,
          integration: "slack",
          status: "installed"
        })
        .returning("id");
      const policy = await policies.create(
        ApprovalPolicy.create({
          projectId: project.id,
          organizationId: org.id,
          type: ApprovalPolicyType.PamAccess,
          name: "Prod",
          conditions: [],
          constraints: {},
          steps: [],
          scopeType: null,
          scopeId: null
        })
      );
      const request = await requests.create(
        ApprovalRequest.open({
          projectId: project.id,
          organizationId: org.id,
          policy: {
            id: policy.id,
            type: policy.type,
            scopeType: policy.scopeType,
            scopeId: policy.scopeId,
            steps: policy.steps
          },
          requester: Requester.user(requester.id, { name: "Rae", email: "rae@example.com" }),
          payload: {},
          expiresAt: null
        })
      );
      return {
        id: request.id,
        organizationId: org.id,
        userId: approver.id,
        workflowIntegrationId: integration.id as string
      };
    }
  };
});
