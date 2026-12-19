import { randomUUID } from "node:crypto";

import { RuleViolationError, StateConflictError } from "@app/domains/lib/errors";

import { ApprovalGrant } from "../models/approval-grant";
import { ApproverIdentity } from "../models/approver-identity";
import { ApprovalRequestGrantStatus, ApprovalRequestStatus, AutoApprovalBuiltInSubject } from "../models/enums";
import { describeApprovalSlackMessageStoreContract } from "./approval-slack-message-store-contract";
import { describeApprovalStoresContract } from "./approval-stores-contract";
import { ApprovalsSeeder, step, userApprover } from "./approvals-fixture";
import { describeDelegatedApprovalStoreContract } from "./delegated-approval-store-contract";
import { InMemoryApprovalsStores } from "./in-memory-approvals-stores";
import { describePolicyMaintenanceStoreContract } from "./policy-maintenance-store-contract";

const NOW = new Date("2026-12-17T10:00:00Z");

const setup = () => {
  const memory = new InMemoryApprovalsStores(() => NOW);
  return { memory, stores: memory.stores, seed: new ApprovalsSeeder(memory) };
};

describe("InMemoryApprovalPolicyStore", () => {
  test("should leave updatedAt alone when only the steps change", async () => {
    // Setup
    const { stores, seed } = setup();
    const policy = await seed.policy();
    policy.changeSteps([step([userApprover(randomUUID())])]);

    // Action
    const saved = await stores.approvalPolicyStore.save(policy);

    // Assert
    expect(saved.updatedAt.getTime()).toBe(policy.updatedAt.getTime());
  });

  test("should move updatedAt when the row changes", async () => {
    // Setup
    const { stores, seed } = setup();
    const policy = await seed.policy();
    policy.rename("Renamed");

    // Action
    const saved = await stores.approvalPolicyStore.save(policy);

    // Assert
    expect(saved.isUnchangedSince(policy.updatedAt)).toBe(false);
  });

  test("should hand out copies a caller cannot change the stored row through", async () => {
    // Setup
    const { stores, seed } = setup();
    const policy = await seed.policy();
    const copy = (await stores.approvalPolicyStore.findById(policy.id))!;

    // Action
    copy.rename("Not saved");

    // Assert
    expect((await stores.approvalPolicyStore.findById(policy.id))?.name).toBe("Production access");
  });
});

describe("InMemoryApprovalRequestStore", () => {
  test("should refuse a save that lost a race", async () => {
    // Setup
    const { stores, seed } = setup();
    const approverId = randomUUID();
    const created = await seed.request(await seed.policy({ steps: [step([userApprover(approverId)])] }));
    const first = (await stores.approvalRequestStore.findById(created.id))!;
    const stale = (await stores.approvalRequestStore.findById(created.id))!;
    first.approve(ApproverIdentity.of(approverId, []), null, NOW);
    await stores.approvalRequestStore.save(first);
    stale.cancel();

    // Action
    const saved = stores.approvalRequestStore.save(stale);

    // Assert
    await expect(saved).rejects.toThrow(new StateConflictError({ message: "Request is not pending" }));
    expect((await stores.approvalRequestStore.findById(created.id))?.status).toBe(ApprovalRequestStatus.Approved);
  });

  test("should close only pending requests and return the ones it closed", async () => {
    // Setup
    const { stores, seed } = setup();
    const policy = await seed.policy();
    const pending = await seed.request(policy);
    const overdue = await seed.request(policy, { expiresAt: new Date(NOW.getTime() - 1000) });

    // Action
    const expired = await stores.approvalRequestStore.closeOverdue(500);
    const cancelled = await stores.approvalRequestStore.closePending(
      { policyId: policy.id },
      ApprovalRequestStatus.Cancelled
    );

    // Assert
    expect(expired.map((request) => request.id)).toEqual([overdue.id]);
    expect(cancelled.map((request) => [request.id, request.status])).toEqual([
      [pending.id, ApprovalRequestStatus.Cancelled]
    ]);
  });

  test("should list newest first", async () => {
    // Setup
    const { stores, seed } = setup();
    const policy = await seed.policy();
    const older = await seed.request(policy, { now: new Date(NOW.getTime() - 1000) });
    const newer = await seed.request(policy, { now: NOW });

    // Action
    const listed = await stores.approvalRequestStore.list({ type: policy.type, projectId: policy.projectId });

    // Assert
    expect(listed.map((request) => request.id)).toEqual([newer.id, older.id]);
  });
});

describe("InMemoryApprovalGrantStore", () => {
  test("should revoke a grant once", async () => {
    // Setup
    const { stores, seed } = setup();
    const request = await seed.request(await seed.policy());
    const grant = await stores.approvalGrantStore.create(
      ApprovalGrant.issue({ attributes: {}, expiresAt: null }, request)
    );
    const loaded = (await stores.approvalGrantStore.findById(grant.id))!;
    const stale = (await stores.approvalGrantStore.findById(grant.id))!;
    loaded.revoke("a", "done");
    await stores.approvalGrantStore.save(loaded);
    stale.revoke("b", "again");

    // Action
    const saved = stores.approvalGrantStore.save(stale);

    // Assert
    await expect(saved).rejects.toThrow(new StateConflictError({ message: "Grant is not active" }));
    expect((await stores.approvalGrantStore.findById(grant.id))?.status).toBe(ApprovalRequestGrantStatus.Revoked);
  });
});

describe("InMemoryAutoApprovalConfigStore", () => {
  test("should refuse a rule on a form field the config doesn't declare and keep the stored rules", async () => {
    // Setup
    const { stores, seed } = setup();
    const policy = await seed.policy();
    await seed.autoApprovalRules(policy.id);

    // Action
    const replaced = stores.autoApprovalConfigStore.replace(policy.id, {
      inputs: [],
      rules: [{ name: "Ticket", conditions: [{ connectionId: "c", subject: "issue", constraint: "is", values: [] }] }]
    });

    // Assert
    await expect(replaced).rejects.toThrow(
      new RuleViolationError({
        message: "Rule 'Ticket' checks 'issue', which is not in the policy's request form fields"
      })
    );
    const stored = (await stores.autoApprovalConfigStore.findByPolicyIds([policy.id])).get(policy.id);
    expect(stored?.rules.map((rule) => rule.conditions[0].subject)).toEqual([AutoApprovalBuiltInSubject.Requester]);
  });

  test("should leave a policy without rules out of the map", async () => {
    // Setup
    const { stores, seed } = setup();
    const policy = await seed.policy();
    await stores.autoApprovalConfigStore.replace(policy.id, { inputs: [], rules: [] });

    // Action
    const found = await stores.autoApprovalConfigStore.findByPolicyIds([policy.id]);

    // Assert
    expect(found.has(policy.id)).toBe(false);
  });
});

describeDelegatedApprovalStoreContract("InMemoryDelegatedApprovalStores", async () => {
  const { stores, seed } = setup();
  return {
    policies: stores.delegatedApprovalPolicyStore,
    requests: stores.delegatedApprovalRequestStore,
    newApprovalPolicy: async () => ({ policyId: (await seed.policy()).id, connectionId: randomUUID() }),
    newApprovalRequest: async () => {
      const request = await seed.request(await seed.policy());
      return { id: request.id, organizationId: request.organizationId, projectId: request.projectId };
    }
  };
});

describeApprovalSlackMessageStoreContract("InMemoryApprovalSlackMessageStore", async () => {
  const { stores, seed } = setup();
  return {
    store: stores.approvalSlackMessageStore,
    newApprovalRequest: async () => {
      const request = await seed.request(await seed.policy());
      return {
        id: request.id,
        organizationId: request.organizationId,
        userId: randomUUID(),
        workflowIntegrationId: randomUUID()
      };
    }
  };
});

describePolicyMaintenanceStoreContract("InMemory", async () => {
  const { stores } = setup();
  return {
    policies: stores.approvalPolicyStore,
    environments: stores.policySecretEnvironmentStore,
    newProject: async () => ({ orgId: randomUUID(), projectId: randomUUID(), envIds: [randomUUID(), randomUUID()] }),
    newUserId: async () => randomUUID()
  };
});

describeApprovalStoresContract("InMemory", async () => {
  const { stores } = setup();
  return {
    policies: stores.approvalPolicyStore,
    requests: stores.approvalRequestStore,
    grants: stores.approvalGrantStore,
    delegatedPolicies: stores.delegatedApprovalPolicyStore,
    delegatedRequests: stores.delegatedApprovalRequestStore,
    slackMessages: stores.approvalSlackMessageStore,
    newProject: async () => ({ orgId: randomUUID(), projectId: randomUUID() }),
    newUserId: async () => randomUUID(),
    newConnectionId: async () => randomUUID(),
    newSlackIntegrationId: async () => randomUUID()
  };
});
