import { randomUUID } from "node:crypto";

import { TableName } from "@app/db/schemas";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { describeApprovalStoresContract } from "../testing/approval-stores-contract";
import { ApprovalGrantStore } from "./approval-grant-store";
import { ApprovalPolicyStore } from "./approval-policy-store";
import { ApprovalRequestStore } from "./approval-request-store";
import { ApprovalSlackMessageStore } from "./approval-slack-message-store";
import { DelegatedApprovalPolicyStore } from "./delegated-approval-policy-store";
import { DelegatedApprovalRequestStore } from "./delegated-approval-request-store";

const h = setupIntegration();

describeApprovalStoresContract("Postgres", async () => {
  const connection = poolStoreConnection(h.db);
  return {
    policies: new ApprovalPolicyStore(connection),
    requests: new ApprovalRequestStore(connection),
    grants: new ApprovalGrantStore(connection),
    delegatedPolicies: new DelegatedApprovalPolicyStore(connection),
    delegatedRequests: new DelegatedApprovalRequestStore(connection),
    slackMessages: new ApprovalSlackMessageStore(connection),
    newProject: async () => {
      const org = await h.factories.organization();
      const { project } = await h.factories.project({ orgId: org.id });
      return { orgId: org.id, projectId: project.id };
    },
    newUserId: async () => (await h.factories.user()).id,
    newConnectionId: async (orgId) => {
      const [appConnection] = await h
        .db(TableName.AppConnection)
        .insert({
          name: `servicenow-${randomUUID()}`,
          app: "servicenow",
          method: "basic-auth",
          encryptedCredentials: Buffer.from("{}"),
          orgId
        })
        .returning("id");
      return appConnection.id;
    },
    newSlackIntegrationId: async (orgId) => {
      const [integration] = await h
        .db(TableName.WorkflowIntegrations)
        .insert({ orgId, slug: `slack-${randomUUID().slice(0, 8)}`, integration: "slack", status: "installed" })
        .returning("id");
      return integration.id as string;
    }
  };
});
