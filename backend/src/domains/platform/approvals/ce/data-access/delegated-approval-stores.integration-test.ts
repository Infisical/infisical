import { randomUUID } from "node:crypto";

import { TableName } from "@app/db/schemas";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { ApprovalPolicy } from "../models/approval-policy";
import { ApprovalRequest } from "../models/approval-request";
import { ApprovalPolicyType } from "../models/enums";
import { Requester } from "../models/requester";
import { describeDelegatedApprovalStoreContract } from "../testing/delegated-approval-store-contract";
import { ApprovalPolicyStore } from "./approval-policy-store";
import { ApprovalRequestStore } from "./approval-request-store";
import { DelegatedApprovalPolicyStore } from "./delegated-approval-policy-store";
import { DelegatedApprovalRequestStore } from "./delegated-approval-request-store";

const h = setupIntegration();

describeDelegatedApprovalStoreContract("Postgres", async () => {
  const org = await h.factories.organization();
  const { project } = await h.factories.project({ orgId: org.id });
  const requester = await h.factories.user();
  const connection = poolStoreConnection(h.db);
  const approvalPolicies = new ApprovalPolicyStore(connection);
  const approvalRequests = new ApprovalRequestStore(connection);

  const newApprovalPolicy = () =>
    approvalPolicies.create(
      ApprovalPolicy.create({
        projectId: project.id,
        organizationId: org.id,
        type: ApprovalPolicyType.SecretAccess,
        name: `Delegated ${randomUUID()}`,
        conditions: [],
        constraints: {},
        steps: [],
        scopeType: null,
        scopeId: null
      })
    );

  return {
    policies: new DelegatedApprovalPolicyStore(connection),
    requests: new DelegatedApprovalRequestStore(connection),
    newApprovalPolicy: async () => {
      const policy = await newApprovalPolicy();
      const [appConnection] = await h
        .db(TableName.AppConnection)
        .insert({
          name: `servicenow-${randomUUID()}`,
          app: "servicenow",
          method: "basic-auth",
          encryptedCredentials: Buffer.from("{}"),
          orgId: org.id
        })
        .returning("id");
      return { policyId: policy.id, connectionId: appConnection.id };
    },
    newApprovalRequest: async () => {
      const policy = await newApprovalPolicy();
      const request = await approvalRequests.create(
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
      return { id: request.id, organizationId: org.id, projectId: project.id };
    }
  };
});
