import { poolStoreConnection, ReadFrom } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { ApprovalPolicy } from "../models/approval-policy";
import { ApprovalPolicyType } from "../models/enums";
import { ApprovalPolicyStore } from "./approval-policy-store";
import { ApprovalsInstanceCountStore } from "./approvals-instance-count-store";

describe("ApprovalsInstanceCountStore", () => {
  const h = setupIntegration({ freshDatabase: true });

  test("should count secret change and secret access policies apart, leaving out other types", async () => {
    // Setup
    const connection = poolStoreConnection(h.db);
    const policies = new ApprovalPolicyStore(connection);
    const org = await h.factories.organization();
    const { project } = await h.factories.project({ orgId: org.id, environments: [] });
    const save = (type: ApprovalPolicyType, name: string) =>
      policies.create(
        ApprovalPolicy.create({
          projectId: project.id,
          organizationId: org.id,
          type,
          name,
          conditions: {},
          constraints: {},
          steps: [],
          scopeType: null,
          scopeId: null
        })
      );
    await save(ApprovalPolicyType.SecretChange, "change");
    await save(ApprovalPolicyType.SecretAccess, "access-one");
    await save(ApprovalPolicyType.SecretAccess, "access-two");
    await save(ApprovalPolicyType.CertRequest, "certificates");

    // Action
    const counts = await new ApprovalsInstanceCountStore(connection).getInstanceCounts({
      readFrom: ReadFrom.Primary
    });

    // Assert
    expect(counts).toEqual({ secretApprovalPolicies: 1, accessApprovalPolicies: 2 });
  });
});
