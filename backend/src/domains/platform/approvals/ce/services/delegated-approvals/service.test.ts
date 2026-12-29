import { randomUUID } from "node:crypto";

import { describe, expect, test, vi } from "vitest";

import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { TTransaction } from "@app/domains/lib/transactions";
import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";

import { DelegatedApprovalPolicyType, DelegatedApprovalRequestStatus } from "../../models/delegated-enums";
import { DelegatedRequestTransition } from "../../models/delegated-request-transition";
import { ApprovalPolicyType, ApprovalRequestStatus } from "../../models/enums";
import { buildDelegatedApprovals } from "../../testing/delegated-approval-fixture";
import { DELEGATED_APPROVAL_DISPATCH_REQUESTED_EVENT } from "../helpers/delegated-approval-events";

const setup = async (scenario: Parameters<ReturnType<typeof buildDelegatedApprovals>["seedScenario"]>[0] = {}) => {
  const approvals = buildDelegatedApprovals();
  const seeded = await approvals.seedScenario(scenario);
  return { ...approvals, ...seeded, service: approvals.module.delegatedApprovalService };
};

const inTransaction = <T>(approvals: Awaited<ReturnType<typeof setup>>, work: (tx: TTransaction) => Promise<T>) =>
  approvals.memory.transactionRunner.run(({ tx }) => work(tx));

const failDispatch = async (approvals: Awaited<ReturnType<typeof setup>>) => {
  await approvals.stores.delegatedApprovalRequestStore.apply(
    approvals.delegatedRequest.id,
    DelegatedRequestTransition.failDispatch(approvals.delegatedRequest.dispatchEventId, "ServiceNow was down.")
  );
};

const pendingView = async (approvals: Awaited<ReturnType<typeof setup>>) =>
  (await approvals.readApproval(approvals.approvalRequest.id))!;

describe("DelegatedApprovalService.within(tx).createRequest", () => {
  test("records the dispatch event in the same transaction as the request row", async () => {
    // Setup
    const approvals = await setup();
    const another = await approvals.seed.request(approvals.policy);

    // Action
    const { request, tx } = await inTransaction(approvals, async (transaction) => ({
      tx: transaction,
      request: await approvals.service.within(transaction).createRequest({
        approvalRequest: { id: another.id, type: ApprovalPolicyType.SecretAccess },
        delegatedPolicy: { type: DelegatedApprovalPolicyType.ServiceNow }
      })
    }));

    // Assert
    expect(request).toMatchObject({
      requestId: another.id,
      providerType: DelegatedApprovalPolicyType.ServiceNow,
      status: DelegatedApprovalRequestStatus.PendingDispatch,
      details: {}
    });
    expect(approvals.events.emittedInTransaction).toEqual([
      {
        tx,
        events: [
          {
            id: request.dispatchEventId,
            type: DELEGATED_APPROVAL_DISPATCH_REQUESTED_EVENT,
            data: { delegatedRequestId: request.id }
          }
        ]
      }
    ]);
  });

  test("refuses a policy type no delegated approval system reviews", async () => {
    // Setup
    const approvals = await setup();

    // Action
    const creating = inTransaction(approvals, (tx) =>
      approvals.service.within(tx).createRequest({
        approvalRequest: { id: approvals.approvalRequest.id, type: ApprovalPolicyType.PamAccess },
        delegatedPolicy: { type: DelegatedApprovalPolicyType.ServiceNow }
      })
    );

    // Assert
    await expect(creating).rejects.toThrow(RuleViolationError);
    expect(approvals.events.emitted).toHaveLength(0);
  });
});

describe("DelegatedApprovalService policies", () => {
  test("creates, retargets and deletes the delegated approver of a secret access policy", async () => {
    // Setup
    const approvals = await setup({ withDelegatedPolicy: false });
    const other = approvals.connections.add({
      id: randomUUID(),
      orgId: approvals.policy.organizationId,
      app: AppConnectionProvider.ServiceNow
    });

    // Action
    const created = await inTransaction(approvals, (tx) =>
      approvals.service.within(tx).createPolicy({
        policyId: approvals.policy.id,
        type: DelegatedApprovalPolicyType.ServiceNow,
        connectionId: approvals.connection.id
      })
    );
    const updated = await inTransaction(approvals, (tx) =>
      approvals.service.within(tx).updatePolicy({ policyId: approvals.policy.id, connectionId: other.id })
    );

    // Assert
    expect(created).toMatchObject({ policyId: approvals.policy.id, connectionId: approvals.connection.id });
    expect(updated?.connectionId).toBe(other.id);
    expect(
      (await inTransaction(approvals, (tx) => approvals.service.within(tx).findPolicy(approvals.policy.id)))
        ?.connectionId
    ).toBe(other.id);
    expect(
      (await inTransaction(approvals, (tx) => approvals.service.within(tx).deletePolicy(approvals.policy.id)))?.id
    ).toBe(created.id);
    expect(
      await inTransaction(approvals, (tx) => approvals.service.within(tx).findPolicy(approvals.policy.id))
    ).toBeNull();
  });

  test("refuses a connection from another org as if it did not exist", async () => {
    // Setup
    const approvals = await setup({ withDelegatedPolicy: false });
    const foreign = approvals.connections.add({
      id: randomUUID(),
      orgId: randomUUID(),
      app: AppConnectionProvider.ServiceNow
    });

    // Action
    const creating = inTransaction(approvals, (tx) =>
      approvals.service.within(tx).createPolicy({
        policyId: approvals.policy.id,
        type: DelegatedApprovalPolicyType.ServiceNow,
        connectionId: foreign.id
      })
    );

    // Assert
    await expect(creating).rejects.toThrow(
      new EntityNotFoundError({ message: `App Connection with ID '${foreign.id}' not found` })
    );
  });

  test("refuses a connection to another app and names the one to pick", async () => {
    // Setup
    const approvals = await setup({ withDelegatedPolicy: false });
    const jira = approvals.connections.add({
      id: randomUUID(),
      orgId: approvals.policy.organizationId,
      app: AppConnectionProvider.Jira
    });

    // Action
    const creating = inTransaction(approvals, (tx) =>
      approvals.service.within(tx).createPolicy({
        policyId: approvals.policy.id,
        type: DelegatedApprovalPolicyType.ServiceNow,
        connectionId: jira.id
      })
    );

    // Assert
    await expect(creating).rejects.toThrow(
      `Jira Connection with ID '${jira.id}' cannot be used as a ServiceNow delegated approver. Select a ServiceNow Connection instead.`
    );
  });

  test("refuses to update a policy without a delegated approver", async () => {
    // Setup
    const approvals = await setup({ withDelegatedPolicy: false });

    // Action
    const updating = inTransaction(approvals, (tx) =>
      approvals.service.within(tx).updatePolicy({ policyId: approvals.policy.id, connectionId: randomUUID() })
    );

    // Assert
    await expect(updating).rejects.toThrow(
      new EntityNotFoundError({
        message: `Approval policy with ID '${approvals.policy.id}' has no delegated approver configured`
      })
    );
  });
});

describe("DelegatedApprovalService.retryDispatch", () => {
  test("supersedes the previous dispatch event with a new one in the same transaction", async () => {
    // Setup
    const approvals = await setup();
    await failDispatch(approvals);

    // Action
    const { delegatedRequest, delegatedPolicy } = await approvals.service.retryDispatch({
      approvalRequest: await pendingView(approvals)
    });

    // Assert
    expect(delegatedPolicy).toEqual(approvals.delegatedPolicy?.toJSON());
    expect(delegatedRequest.dispatchEventId).not.toBe(approvals.delegatedRequest.dispatchEventId);
    expect(delegatedRequest.status).toBe(DelegatedApprovalRequestStatus.FailedDispatch);
    expect(approvals.events.emittedInTransaction).toHaveLength(1);
    expect(approvals.events.emittedInTransaction[0].events).toEqual([
      {
        id: delegatedRequest.dispatchEventId,
        type: DELEGATED_APPROVAL_DISPATCH_REQUESTED_EVENT,
        data: { delegatedRequestId: approvals.delegatedRequest.id }
      }
    ]);
  });

  test("emits a new event id on every resend", async () => {
    // Setup
    const approvals = await setup();
    await failDispatch(approvals);
    const approvalRequest = await pendingView(approvals);

    // Action
    await approvals.service.retryDispatch({ approvalRequest });
    await approvals.service.retryDispatch({ approvalRequest });

    // Assert
    const [first, second] = approvals.events.emitted;
    expect(approvals.events.emitted).toHaveLength(2);
    expect(first.id).not.toBe(second.id);
  });

  test("should refuse a resend when the request left failed_dispatch before it landed", async () => {
    // Setup
    const approvals = await setup();
    await failDispatch(approvals);
    const store = approvals.stores.delegatedApprovalRequestStore;
    const failed = await store.findByRequestId(approvals.approvalRequest.id);
    await store.apply(
      approvals.delegatedRequest.id,
      DelegatedRequestTransition.reopenDispatch(approvals.delegatedRequest.dispatchEventId)
    );
    const staleRead = vi.spyOn(store, "findByRequestId").mockResolvedValueOnce(failed);
    const before = await approvals.readDelegated(approvals.delegatedRequest.id);

    // Action
    const retrying = approvals.service.retryDispatch({ approvalRequest: await pendingView(approvals) });

    // Assert
    await expect(retrying).rejects.toThrow("Only requests that failed to reach ServiceNow can be sent again");
    expect(staleRead).toHaveBeenCalledTimes(1);
    expect(await approvals.readDelegated(approvals.delegatedRequest.id)).toEqual(before);
    expect(approvals.events.emitted).toHaveLength(0);
  });

  test("refuses a request without a delegated approval", async () => {
    // Setup
    const approvals = await setup();
    const plain = await approvals.seed.request(approvals.policy);

    // Action
    const retrying = approvals.service.retryDispatch({ approvalRequest: plain.toJSON() });

    // Assert
    await expect(retrying).rejects.toThrow(
      new RuleViolationError({
        message: `Request with ID '${plain.id}' is not reviewed in an external approval system`
      })
    );
    expect(approvals.events.emitted).toHaveLength(0);
  });

  test("refuses a request that is no longer pending", async () => {
    // Setup
    const approvals = await setup();
    await failDispatch(approvals);

    // Action
    const retrying = approvals.service.retryDispatch({
      approvalRequest: { ...(await pendingView(approvals)), status: ApprovalRequestStatus.Cancelled }
    });

    // Assert
    await expect(retrying).rejects.toThrow("Only pending requests can be sent again");
    expect(approvals.events.emitted).toHaveLength(0);
  });

  test("refuses an expired request", async () => {
    // Setup
    const approvals = await setup();
    await failDispatch(approvals);

    // Action
    const retrying = approvals.service.retryDispatch({
      approvalRequest: { ...(await pendingView(approvals)), expiresAt: new Date("2020-01-01T00:00:00.000Z") }
    });

    // Assert
    await expect(retrying).rejects.toThrow("This request has expired. Create a new request instead.");
    expect(approvals.events.emitted).toHaveLength(0);
  });

  test("refuses a request whose policy no longer delegates approval", async () => {
    // Setup
    const approvals = await setup({ withDelegatedPolicy: false });
    await failDispatch(approvals);

    // Action
    const retrying = approvals.service.retryDispatch({ approvalRequest: await pendingView(approvals) });

    // Assert
    await expect(retrying).rejects.toThrow(
      "The policy for this request no longer uses an external approval system. Create a new request instead."
    );
    expect(approvals.events.emitted).toHaveLength(0);
  });

  test.each([
    ["pending dispatch", []],
    ["waiting for approval", [DelegatedRequestTransition.deliver("snow-1")]],
    ["approved", [DelegatedRequestTransition.deliver("snow-1"), DelegatedRequestTransition.decide(true)]]
  ])("refuses a request that is %s", async (_, transitions) => {
    // Setup
    const approvals = await setup();
    for (const transition of transitions) {
      // eslint-disable-next-line no-await-in-loop -- transitions apply in order
      await approvals.stores.delegatedApprovalRequestStore.apply(approvals.delegatedRequest.id, transition);
    }
    const before = await approvals.readDelegated(approvals.delegatedRequest.id);

    // Action
    const retrying = approvals.service.retryDispatch({ approvalRequest: await pendingView(approvals) });

    // Assert
    await expect(retrying).rejects.toThrow("Only requests that failed to reach ServiceNow can be sent again");
    expect(await approvals.readDelegated(approvals.delegatedRequest.id)).toEqual(before);
    expect(approvals.events.emitted).toHaveLength(0);
  });
});

describe("DelegatedApprovalService.cancelRequest", () => {
  test.each([
    ["pending dispatch", async () => {}],
    ["failed dispatch", failDispatch],
    [
      "waiting for approval",
      async (approvals: Awaited<ReturnType<typeof setup>>) => {
        await approvals.stores.delegatedApprovalRequestStore.apply(
          approvals.delegatedRequest.id,
          DelegatedRequestTransition.deliver("snow-1")
        );
      }
    ]
  ])("cancels a request that is %s and closes its delegated row", async (_, arrange) => {
    // Setup
    const approvals = await setup();
    await arrange(approvals);

    // Action
    const cancelled = await approvals.service.cancelRequest(approvals.approvalRequest.id);

    // Assert
    expect(cancelled?.status).toBe(ApprovalRequestStatus.Cancelled);
    expect((await approvals.readApproval(approvals.approvalRequest.id))?.status).toBe(ApprovalRequestStatus.Cancelled);
    const delegated = await approvals.readDelegated(approvals.delegatedRequest.id);
    expect([delegated?.status, delegated?.details.statusReason]).toEqual([
      DelegatedApprovalRequestStatus.Failed,
      "This request was cancelled in Infisical, so a decision made in ServiceNow no longer applies."
    ]);
  });

  test("leaves a request that is no longer pending as it was", async () => {
    // Setup
    const approvals = await setup();
    await approvals.stores.delegatedApprovalRequestStore.apply(
      approvals.delegatedRequest.id,
      DelegatedRequestTransition.deliver("snow-1")
    );
    await approvals.service.cancelRequest(approvals.approvalRequest.id);
    const before = await approvals.readDelegated(approvals.delegatedRequest.id);

    // Action
    const cancelled = await approvals.service.cancelRequest(approvals.approvalRequest.id);

    // Assert
    expect(cancelled).toBeNull();
    expect(await approvals.readDelegated(approvals.delegatedRequest.id)).toEqual(before);
  });
});

describe("DelegatedApprovalService.assertPlanAllowsPolicyEdit", () => {
  test("refuses the edit when the org's plan lacks enterprise app connections", async () => {
    // Setup
    const approvals = buildDelegatedApprovals();
    approvals.connections.refusedOrgs.add("org-1");

    // Action
    const asserting = approvals.module.delegatedApprovalService.assertPlanAllowsPolicyEdit(
      DelegatedApprovalPolicyType.ServiceNow,
      "org-1"
    );

    // Assert
    await expect(asserting).rejects.toThrow(
      "Failed to update policy: ServiceNow delegated approval is only available on plans with enterprise app connections. Upgrade your plan, or remove the delegated approver to edit this policy."
    );
  });

  test("allows the edit when the org's plan includes enterprise app connections", async () => {
    // Setup
    const approvals = buildDelegatedApprovals();
    approvals.connections.refusedOrgs.add("org-2");

    // Action
    const asserting = approvals.module.delegatedApprovalService.assertPlanAllowsPolicyEdit(
      DelegatedApprovalPolicyType.ServiceNow,
      "org-1"
    );

    // Assert
    await expect(asserting).resolves.toBeUndefined();
  });
});
