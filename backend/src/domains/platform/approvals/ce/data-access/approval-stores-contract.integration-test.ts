import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { describeApprovalStoresContract } from "../testing/approval-stores-contract";
import { ApprovalGrantStore } from "./approval-grant-store";
import { ApprovalPolicyStore } from "./approval-policy-store";
import { ApprovalRequestStore } from "./approval-request-store";

const h = setupIntegration();

describeApprovalStoresContract("Postgres", async () => {
  const connection = poolStoreConnection(h.db);
  return {
    policies: new ApprovalPolicyStore(connection),
    requests: new ApprovalRequestStore(connection),
    grants: new ApprovalGrantStore(connection),
    newProject: async () => {
      const org = await h.factories.organization();
      const { project } = await h.factories.project({ orgId: org.id });
      return { orgId: org.id, projectId: project.id };
    },
    newUserId: async () => (await h.factories.user()).id
  };
});
