import { randomUUID } from "node:crypto";

import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";

import { DelegatedApprovalPolicy } from "../models/delegated-approval-policy";
import { DelegatedApprovalRequest } from "../models/delegated-approval-request";
import { DelegatedApprovalPolicyType, DelegatedApprovalRequestStatus } from "../models/delegated-enums";
import { DelegatedRequestTransition } from "../models/delegated-request-transition";
import { TDelegatedApprovalPolicyStore, TDelegatedApprovalRequestStore } from "../services/dependencies";

export type TDelegatedApprovalStoreHarness = {
  policies: TDelegatedApprovalPolicyStore;
  requests: TDelegatedApprovalRequestStore;
  // An approval policy and a ServiceNow connection in its org, for a delegated policy to point at.
  newApprovalPolicy: () => Promise<{ policyId: string; connectionId: string }>;
  newApprovalRequest: () => Promise<{ id: string; organizationId: string; projectId: string }>;
};

const primary = { readFrom: ReadFrom.Primary };

export const describeDelegatedApprovalStoreContract = (
  name: string,
  setup: () => Promise<TDelegatedApprovalStoreHarness>
) => {
  describe(`${name} delegated policies (contract)`, () => {
    test("creates, retargets and deletes the delegated approver of a policy", async () => {
      const { policies, newApprovalPolicy } = await setup();
      const { policyId, connectionId } = await newApprovalPolicy();
      const created = await policies.create(
        DelegatedApprovalPolicy.create({ policyId, type: DelegatedApprovalPolicyType.ServiceNow, connectionId })
      );

      expect((await policies.findByPolicyId(policyId, primary))?.toJSON()).toEqual(created.toJSON());

      const other = await newApprovalPolicy();
      created.retarget({ connectionId: other.connectionId });
      expect((await policies.save(created))?.connectionId).toBe(other.connectionId);
      expect((await policies.findByPolicyId(policyId, primary))?.connectionId).toBe(other.connectionId);

      expect((await policies.deleteByPolicyId(policyId))?.id).toBe(created.id);
      expect(await policies.deleteByPolicyId(policyId)).toBeNull();
      expect(await policies.findByPolicyId(policyId, primary)).toBeNull();
    });

    test("refuses a second delegated approver on one policy", async () => {
      const { policies, newApprovalPolicy } = await setup();
      const { policyId, connectionId } = await newApprovalPolicy();
      const input = { policyId, type: DelegatedApprovalPolicyType.ServiceNow, connectionId };
      await policies.create(DelegatedApprovalPolicy.create(input));

      await expect(policies.create(DelegatedApprovalPolicy.create(input))).rejects.toThrow(
        new RuleViolationError({
          message: `Approval policy with ID '${policyId}' already has a delegated approver configured`
        })
      );
    });

    test("saves nothing for a policy without a delegated approver", async () => {
      const { policies, newApprovalPolicy } = await setup();
      const { policyId, connectionId } = await newApprovalPolicy();

      expect(
        await policies.save(
          DelegatedApprovalPolicy.create({ policyId, type: DelegatedApprovalPolicyType.ServiceNow, connectionId })
        )
      ).toBeNull();
    });
  });

  describe(`${name} delegated requests (contract)`, () => {
    const newRequest = async (harness: TDelegatedApprovalStoreHarness) => {
      const approvalRequest = await harness.newApprovalRequest();
      const request = await harness.requests.create(
        DelegatedApprovalRequest.create({
          requestId: approvalRequest.id,
          providerType: DelegatedApprovalPolicyType.ServiceNow
        })
      );
      return { approvalRequest, request };
    };

    test("reads a request by its id, its approval request and its provider record", async () => {
      const harness = await setup();
      const { approvalRequest, request } = await newRequest(harness);
      const { request: other } = await newRequest(harness);
      const providerRequestId = randomUUID();
      await harness.requests.apply(request.id, DelegatedRequestTransition.deliver(providerRequestId));

      expect(request.status).toBe(DelegatedApprovalRequestStatus.PendingDispatch);
      expect((await harness.requests.findById(request.id, primary))?.requestId).toBe(approvalRequest.id);
      expect((await harness.requests.findByRequestId(approvalRequest.id, primary))?.id).toBe(request.id);
      expect(
        (await harness.requests.listByRequestIds([approvalRequest.id, other.requestId])).map((row) => row.id).sort()
      ).toEqual([request.id, other.id].sort());
      const found = await harness.requests.findByProviderRequestId(providerRequestId, primary);
      expect(found?.request.id).toBe(request.id);
      expect(found?.organizationId).toBe(approvalRequest.organizationId);
      expect(found?.projectId).toBe(approvalRequest.projectId);
      expect(await harness.requests.findByProviderRequestId(randomUUID(), primary)).toBeNull();
    });

    test("refuses a second delegated request for one approval request, or one for a missing approval request", async () => {
      const harness = await setup();
      const { approvalRequest } = await newRequest(harness);
      const missingId = randomUUID();

      await expect(
        harness.requests.create(
          DelegatedApprovalRequest.create({
            requestId: approvalRequest.id,
            providerType: DelegatedApprovalPolicyType.ServiceNow
          })
        )
      ).rejects.toThrow(
        new RuleViolationError({
          message: `Approval request with ID '${approvalRequest.id}' already has a delegated approval request`
        })
      );
      await expect(
        harness.requests.create(
          DelegatedApprovalRequest.create({
            requestId: missingId,
            providerType: DelegatedApprovalPolicyType.ServiceNow
          })
        )
      ).rejects.toThrow(new EntityNotFoundError({ message: `Approval request with ID '${missingId}' not found` }));
    });

    test("applies a transition only while its expected state holds, so the loser gets null", async () => {
      const harness = await setup();
      const { request } = await newRequest(harness);
      const provider = { type: DelegatedApprovalPolicyType.ServiceNow, recordNumber: "INFAR0001" };

      const delivered = await harness.requests.apply(
        request.id,
        DelegatedRequestTransition.deliver("record-1", provider)
      );
      const late = await harness.requests.apply(request.id, DelegatedRequestTransition.deliver("record-2"));

      expect(delivered?.status).toBe(DelegatedApprovalRequestStatus.WaitingApproval);
      expect(delivered?.providerRequestId).toBe("record-1");
      expect(delivered?.details).toEqual({ statusReason: null, provider });
      expect(late).toBeNull();
      expect((await harness.requests.findById(request.id, primary))?.providerRequestId).toBe("record-1");
    });

    test("merges a new status reason into the stored details", async () => {
      const harness = await setup();
      const { request } = await newRequest(harness);
      const provider = { type: DelegatedApprovalPolicyType.ServiceNow, recordNumber: "INFAR0002" };
      await harness.requests.apply(request.id, DelegatedRequestTransition.deliver("record-3", provider));

      const waiting = await harness.requests.apply(
        request.id,
        DelegatedRequestTransition.awaitDecision("Not decided yet.", false)
      );

      expect(waiting?.details).toEqual({ statusReason: "Not decided yet.", provider });
      expect(waiting?.status).toBe(DelegatedApprovalRequestStatus.WaitingApproval);
    });

    test("fails and resends a dispatch only for the event still allowed to deliver it", async () => {
      const harness = await setup();
      const { request } = await newRequest(harness);

      expect(
        await harness.requests.apply(request.id, DelegatedRequestTransition.failDispatch(randomUUID(), "Down."))
      ).toBeNull();
      const failed = await harness.requests.apply(
        request.id,
        DelegatedRequestTransition.failDispatch(request.dispatchEventId, "Down.")
      );
      expect(failed?.status).toBe(DelegatedApprovalRequestStatus.FailedDispatch);
      expect(failed?.details.statusReason).toBe("Down.");

      const nextEventId = randomUUID();
      const resent = await harness.requests.apply(request.id, DelegatedRequestTransition.resend(nextEventId));
      expect(resent?.dispatchEventId).toBe(nextEventId);
      expect(resent?.status).toBe(DelegatedApprovalRequestStatus.FailedDispatch);
      expect(
        await harness.requests.apply(request.id, DelegatedRequestTransition.reopenDispatch(request.dispatchEventId))
      ).toBeNull();

      const reopened = await harness.requests.apply(request.id, DelegatedRequestTransition.reopenDispatch(nextEventId));
      expect(reopened?.status).toBe(DelegatedApprovalRequestStatus.PendingDispatch);
      expect(reopened?.details.statusReason).toBeNull();
      expect(await harness.requests.apply(request.id, DelegatedRequestTransition.resend(randomUUID()))).toBeNull();
    });

    test("issues the callback token once", async () => {
      const harness = await setup();
      const { request } = await newRequest(harness);

      expect(await harness.requests.issueCallbackToken(request.id, Buffer.from("first"))).toBe(true);
      expect(await harness.requests.issueCallbackToken(request.id, Buffer.from("second"))).toBe(false);
      expect((await harness.requests.findById(request.id, primary))?.encryptedCallbackToken?.toString()).toBe("first");
    });

    test("lets one caller claim the decision read until the claim goes stale", async () => {
      const harness = await setup();
      const { request } = await newRequest(harness);
      const now = new Date("2026-11-01T12:00:00.000Z");
      const staleBefore = new Date(now.getTime() - 60_000);

      expect(await harness.requests.claimDecisionRead(request.id, { staleBefore, now })).toBeNull();
      await harness.requests.apply(request.id, DelegatedRequestTransition.deliver("record-4"));

      const claimed = await harness.requests.claimDecisionRead(request.id, { staleBefore, now });
      expect(claimed?.decisionReadRequestedAt?.getTime()).toBe(now.getTime());
      expect(await harness.requests.claimDecisionRead(request.id, { staleBefore, now })).toBeNull();

      const later = new Date(now.getTime() + 120_000);
      expect(
        await harness.requests.claimDecisionRead(request.id, {
          staleBefore: new Date(later.getTime() - 60_000),
          now: later
        })
      ).not.toBeNull();

      const released = await harness.requests.apply(
        request.id,
        DelegatedRequestTransition.awaitDecision("Stopped.", true)
      );
      expect(released?.decisionReadRequestedAt).toBeNull();
      expect(await harness.requests.claimDecisionRead(request.id, { staleBefore, now })).not.toBeNull();
    });

    test("counts callback attempts", async () => {
      const harness = await setup();
      const { request } = await newRequest(harness);

      expect((await harness.requests.incrementCallbackAttempts(request.id))?.callbackAttempts).toBe(1);
      expect((await harness.requests.incrementCallbackAttempts(request.id))?.callbackAttempts).toBe(2);
      expect(await harness.requests.incrementCallbackAttempts(randomUUID())).toBeNull();
    });

    test("decides or fails only a request awaiting a decision", async () => {
      const harness = await setup();
      const { request } = await newRequest(harness);
      const { request: other } = await newRequest(harness);

      expect(await harness.requests.apply(request.id, DelegatedRequestTransition.decide(true))).toBeNull();
      await harness.requests.apply(request.id, DelegatedRequestTransition.deliver("record-5"));
      expect((await harness.requests.apply(request.id, DelegatedRequestTransition.decide(true)))?.status).toBe(
        DelegatedApprovalRequestStatus.Approved
      );
      expect(await harness.requests.apply(request.id, DelegatedRequestTransition.fail("Too late."))).toBeNull();

      await harness.requests.apply(other.id, DelegatedRequestTransition.deliver("record-6"));
      const failed = await harness.requests.apply(other.id, DelegatedRequestTransition.fail("Gone."));
      expect(failed?.status).toBe(DelegatedApprovalRequestStatus.Failed);
      expect(failed?.details.statusReason).toBe("Gone.");
    });
  });
};
