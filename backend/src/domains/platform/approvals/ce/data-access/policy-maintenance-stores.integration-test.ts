import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { describePolicyMaintenanceStoreContract } from "../testing/policy-maintenance-store-contract";
import { ApprovalPolicyStore } from "./approval-policy-store";
import { PolicySecretEnvironmentStore } from "./policy-secret-environment-store";

const h = setupIntegration();

describePolicyMaintenanceStoreContract("Postgres", async () => {
  const connection = poolStoreConnection(h.db);
  return {
    policies: new ApprovalPolicyStore(connection),
    environments: new PolicySecretEnvironmentStore(connection),
    newProject: async () => {
      const org = await h.factories.organization();
      const { project, environments } = await h.factories.project({ orgId: org.id });
      return { orgId: org.id, projectId: project.id, envIds: [environments[0].id, environments[1].id] };
    },
    newUserId: async () => (await h.factories.user()).id
  };
});
