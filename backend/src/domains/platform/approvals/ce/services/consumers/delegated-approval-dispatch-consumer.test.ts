import { randomUUID } from "node:crypto";

import { UnrecoverableError } from "bullmq";
import { describe, expect, test, vi } from "vitest";

import { EventOutboxStatus, EventResultStatus, MAX_OUTBOX_ATTEMPTS } from "@app/domains/platform/events/ce/module";
import { buildEvents } from "@app/domains/platform/events/ce/testing/build-events";

import { DelegatedApprovalRequest } from "../../models/delegated-approval-request";
import { DelegatedApprovalPolicyType, DelegatedApprovalRequestStatus } from "../../models/delegated-enums";
import { DelegatedRequestTransition } from "../../models/delegated-request-transition";
import { ApprovalRequestStatus } from "../../models/enums";
import { buildDelegatedApprovals } from "../../testing/delegated-approval-fixture";
import { DELEGATED_APPROVAL_DISPATCH_RETRY_HINT } from "../helpers/delegated-approval-constants";
import { DELEGATED_APPROVAL_DISPATCH_REQUESTED_EVENT } from "../helpers/delegated-approval-events";

vi.mock("@app/lib/logger", () => ({
  logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  initLogger: () => {}
}));

const RETRY_REASON = `ServiceNow did not respond. ${DELEGATED_APPROVAL_DISPATCH_RETRY_HINT}`;
const SERVICENOW_RECORD = { type: DelegatedApprovalPolicyType.ServiceNow, recordNumber: "INFAR1000000" };

const setup = async (scenario: Parameters<ReturnType<typeof buildDelegatedApprovals>["seedScenario"]>[0] = {}) => {
  const approvals = buildDelegatedApprovals();
  const seeded = await approvals.seedScenario(scenario);
  const consumer = approvals.module.delegatedApprovalDispatchConsumer;
  return { ...approvals, ...seeded, consumer };
};

const failWith = (approvals: Awaited<ReturnType<typeof setup>>, error: Error) =>
  approvals.serviceNow.failDispatch(error);

describe("DelegatedApprovalDispatchConsumer", () => {
  test("delivers the request and records the provider's record id and number", async () => {
    // Setup
    const approvals = await setup();
    approvals.serviceNow.onDispatch = async () => ({ providerRequestId: "snow-1", providerDetails: SERVICENOW_RECORD });

    // Action
    const results = await approvals.consumer.handle([approvals.dispatchEvent(approvals.delegatedRequest)]);

    // Assert
    expect(results).toEqual([{ id: approvals.delegatedRequest.dispatchEventId, status: EventResultStatus.Delivered }]);
    expect(approvals.serviceNow.dispatched).toHaveLength(1);
    const [{ input, connection }] = approvals.serviceNow.dispatched;
    expect(connection.id).toBe(approvals.connection.id);
    expect(input).toMatchObject({
      delegatedRequestId: approvals.delegatedRequest.id,
      approvalRequestId: approvals.approvalRequest.id,
      organizationId: approvals.approvalRequest.organizationId,
      productType: "secret-manager",
      project: { id: approvals.approvalRequest.projectId, name: "Payments" },
      requester: { name: "Rae", email: "rae@example.com" },
      callback: { url: "https://infisical.example.com/api/v1/delegated-approvals/callback" },
      details: { permissions: ["secrets: read"] }
    });
    expect(input.callback.token).toMatch(/^inf_ext_/);
    expect(await approvals.readDelegated(approvals.delegatedRequest.id)).toMatchObject({
      status: DelegatedApprovalRequestStatus.WaitingApproval,
      providerRequestId: "snow-1",
      details: { statusReason: null, provider: SERVICENOW_RECORD }
    });
  });

  test("delivers a request whose provider reported no record number", async () => {
    // Setup
    const approvals = await setup();

    // Action
    const results = await approvals.consumer.handle([approvals.dispatchEvent(approvals.delegatedRequest)]);

    // Assert
    expect(results.map((result) => result.status)).toEqual([EventResultStatus.Delivered]);
    expect((await approvals.readDelegated(approvals.delegatedRequest.id))?.details).toEqual({ statusReason: null });
  });

  test("sends the same callback token on every attempt", async () => {
    // Setup
    const approvals = await setup();
    failWith(approvals, new Error("ServiceNow did not respond."));
    await approvals.consumer.handle([approvals.dispatchEvent(approvals.delegatedRequest)]);
    approvals.serviceNow.onDispatch = async () => ({ providerRequestId: "snow-1" });

    // Action
    await approvals.consumer.handle([approvals.dispatchEvent(approvals.delegatedRequest)]);

    // Assert
    const [first, second] = approvals.serviceNow.dispatched;
    expect(second.input.callback.token).toBe(first.input.callback.token);
  });

  test("asks the outbox to retry a transient provider failure and tells the user it will", async () => {
    // Setup
    const approvals = await setup();
    failWith(approvals, new Error("ServiceNow did not respond."));

    // Action
    const results = await approvals.consumer.handle([approvals.dispatchEvent(approvals.delegatedRequest)]);

    // Assert
    expect(results).toEqual([
      {
        id: approvals.delegatedRequest.dispatchEventId,
        status: EventResultStatus.Retry,
        error: "ServiceNow did not respond."
      }
    ]);
    expect(await approvals.readDelegated(approvals.delegatedRequest.id)).toMatchObject({
      status: DelegatedApprovalRequestStatus.FailedDispatch,
      details: { statusReason: RETRY_REASON }
    });
  });

  test("fails terminally on an unrecoverable error without promising a retry", async () => {
    // Setup
    const approvals = await setup();
    failWith(approvals, new UnrecoverableError("ServiceNow rejected the credentials."));

    // Action
    const results = await approvals.consumer.handle([approvals.dispatchEvent(approvals.delegatedRequest)]);

    // Assert
    expect(results).toEqual([
      {
        id: approvals.delegatedRequest.dispatchEventId,
        status: EventResultStatus.Failed,
        error: "ServiceNow rejected the credentials."
      }
    ]);
    expect(await approvals.readDelegated(approvals.delegatedRequest.id)).toMatchObject({
      status: DelegatedApprovalRequestStatus.FailedDispatch,
      details: { statusReason: "ServiceNow rejected the credentials." }
    });
  });

  test("closes the request when a transient failure lands on the last attempt", async () => {
    // Setup
    const approvals = await setup();
    failWith(approvals, new Error("ServiceNow did not respond."));

    // Action
    const results = await approvals.consumer.handle([
      approvals.dispatchEvent(approvals.delegatedRequest, { isFinalAttempt: true })
    ]);

    // Assert
    expect(results.map((result) => result.status)).toEqual([EventResultStatus.Failed]);
    expect(await approvals.readDelegated(approvals.delegatedRequest.id)).toMatchObject({
      status: DelegatedApprovalRequestStatus.Failed,
      details: {
        statusReason: `ServiceNow did not respond. Infisical could not send this request after ${MAX_OUTBOX_ATTEMPTS} attempts and closed it. Create a new request.`
      }
    });
    expect((await approvals.readApproval(approvals.approvalRequest.id))?.status).toBe(ApprovalRequestStatus.Cancelled);
  });

  test("keeps a terminal failure on the last attempt resendable", async () => {
    // Setup
    const approvals = await setup();
    failWith(approvals, new UnrecoverableError("ServiceNow rejected the credentials."));

    // Action
    const [result] = await approvals.consumer.handle([
      approvals.dispatchEvent(approvals.delegatedRequest, { isFinalAttempt: true })
    ]);

    // Assert
    expect(result.status).toBe(EventResultStatus.Failed);
    expect((await approvals.readDelegated(approvals.delegatedRequest.id))?.status).toBe(
      DelegatedApprovalRequestStatus.FailedDispatch
    );
    expect((await approvals.readApproval(approvals.approvalRequest.id))?.status).toBe(ApprovalRequestStatus.Pending);
  });

  test("fails terminally when the approval request is no longer pending", async () => {
    // Setup
    const approvals = await setup();
    await approvals.lifecycle.cancelPendingRequest(approvals.approvalRequest.id);

    // Action
    const [result] = await approvals.consumer.handle([approvals.dispatchEvent(approvals.delegatedRequest)]);

    // Assert
    expect(result).toMatchObject({
      status: EventResultStatus.Failed,
      error: "The approval request is no longer pending, so it was not sent to the delegated approval system."
    });
    expect(approvals.serviceNow.dispatched).toHaveLength(0);
    expect((await approvals.readDelegated(approvals.delegatedRequest.id))?.status).toBe(
      DelegatedApprovalRequestStatus.FailedDispatch
    );
  });

  test("fails terminally when the approval request expired before it was sent", async () => {
    // Setup
    const approvals = await setup({
      openedAt: new Date(Date.now() - 120_000),
      expiresAt: new Date(Date.now() - 60_000)
    });

    // Action
    const [result] = await approvals.consumer.handle([approvals.dispatchEvent(approvals.delegatedRequest)]);

    // Assert
    expect(result.status).toBe(EventResultStatus.Failed);
    expect(approvals.serviceNow.dispatched).toHaveLength(0);
    const stored = await approvals.readDelegated(approvals.delegatedRequest.id);
    expect(stored?.status).toBe(DelegatedApprovalRequestStatus.FailedDispatch);
    expect(stored?.details.statusReason).toContain("expired");
  });

  test("fails terminally when the policy's delegated approver was removed", async () => {
    // Setup
    const approvals = await setup({ withDelegatedPolicy: false });

    // Action
    const [result] = await approvals.consumer.handle([approvals.dispatchEvent(approvals.delegatedRequest)]);

    // Assert
    expect(result).toMatchObject({
      status: EventResultStatus.Failed,
      error:
        "The policy's delegated approver was removed before the request could be sent. Configure a delegated approver on the policy and create the request again."
    });
    expect(approvals.serviceNow.dispatched).toHaveLength(0);
  });

  test("fails terminally when the connection is gone", async () => {
    // Setup
    const approvals = await setup();
    approvals.connections.connections.delete(approvals.connection.id);

    // Action
    const [result] = await approvals.consumer.handle([approvals.dispatchEvent(approvals.delegatedRequest)]);

    // Assert
    expect(result.status).toBe(EventResultStatus.Failed);
    expect(result.error).toContain(`App Connection with ID '${approvals.connection.id}' was not found`);
    expect(approvals.serviceNow.dispatched).toHaveLength(0);
  });

  test("marks the event delivered without calling the provider when the request is gone", async () => {
    // Setup
    const approvals = await setup();

    // Action
    const results = await approvals.consumer.handle([
      approvals.dispatchEvent({ id: randomUUID(), dispatchEventId: approvals.delegatedRequest.dispatchEventId })
    ]);

    // Assert
    expect(results.map((result) => result.status)).toEqual([EventResultStatus.Delivered]);
    expect(approvals.serviceNow.dispatched).toHaveLength(0);
  });

  test.each([
    [
      "is no longer awaiting dispatch",
      [DelegatedRequestTransition.deliver("snow-1"), DelegatedRequestTransition.decide(true)]
    ],
    ["was already delivered", [DelegatedRequestTransition.recordDelivery("snow-1")]]
  ])("marks the event delivered without calling the provider when the request %s", async (_, transitions) => {
    // Setup
    const approvals = await setup();
    for (const transition of transitions) {
      // eslint-disable-next-line no-await-in-loop -- transitions apply in order
      await approvals.stores.delegatedApprovalRequestStore.apply(approvals.delegatedRequest.id, transition);
    }

    // Action
    const results = await approvals.consumer.handle([approvals.dispatchEvent(approvals.delegatedRequest)]);

    // Assert
    expect(results.map((result) => result.status)).toEqual([EventResultStatus.Delivered]);
    expect(approvals.serviceNow.dispatched).toHaveLength(0);
  });

  test("dispatches different requests together", async () => {
    // Setup
    const approvals = await setup();
    const other = await approvals.seedScenario();
    let releaseFirst: () => void = () => {};
    const firstHeld = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    approvals.serviceNow.onDispatch = async (input) => {
      if (input.delegatedRequestId === approvals.delegatedRequest.id) await firstHeld;
      return { providerRequestId: `snow-${input.delegatedRequestId}` };
    };

    // Action
    const pending = approvals.consumer.handle([
      approvals.dispatchEvent(approvals.delegatedRequest),
      approvals.dispatchEvent(other.delegatedRequest)
    ]);

    // Assert
    try {
      await vi.waitFor(() => expect(approvals.serviceNow.dispatched).toHaveLength(2));
    } finally {
      releaseFirst();
    }
    expect((await pending).map((result) => result.status)).toEqual([
      EventResultStatus.Delivered,
      EventResultStatus.Delivered
    ]);
  });

  test("handles a second event for the same request only after the first settles", async () => {
    // Setup
    const approvals = await setup();
    let releaseFirst: () => void = () => {};
    const firstHeld = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    approvals.serviceNow.onDispatch = async () => {
      await firstHeld;
      throw new Error("ServiceNow did not respond.");
    };
    const findById = vi.spyOn(approvals.stores.delegatedApprovalRequestStore, "findById");
    const event = approvals.dispatchEvent(approvals.delegatedRequest);

    // Action
    const pending = approvals.consumer.handle([event, { ...event, id: randomUUID() }]);

    // Assert
    try {
      await vi.waitFor(() => expect(approvals.serviceNow.dispatched).toHaveLength(1));
      await new Promise((resolve) => {
        setTimeout(resolve, 30);
      });
      expect(findById).toHaveBeenCalledTimes(1);
    } finally {
      releaseFirst();
    }
    const results = await pending;
    expect(findById).toHaveBeenCalledTimes(2);
    expect(results.map((result) => result.status)).toEqual([EventResultStatus.Retry, EventResultStatus.Delivered]);
  });

  test("skips a superseded event batched with the event that replaced it", async () => {
    // Setup
    const approvals = await setup();
    approvals.serviceNow.onDispatch = async () => ({ providerRequestId: "snow-2" });
    const superseded = approvals.dispatchEvent(approvals.delegatedRequest, { id: randomUUID() });

    // Action
    const results = await approvals.consumer.handle([superseded, approvals.dispatchEvent(approvals.delegatedRequest)]);

    // Assert
    expect(results.map((result) => result.status)).toEqual([EventResultStatus.Delivered, EventResultStatus.Delivered]);
    expect(approvals.serviceNow.dispatched).toHaveLength(1);
    expect(await approvals.readDelegated(approvals.delegatedRequest.id)).toMatchObject({
      status: DelegatedApprovalRequestStatus.WaitingApproval,
      providerRequestId: "snow-2"
    });
  });

  test.each([
    ["an earlier attempt", false],
    ["its last attempt", true]
  ])(
    "marks an event superseded by a resend delivered on %s without dispatching or closing the request",
    async (_, isFinalAttempt) => {
      // Setup
      const approvals = await setup();
      const { delegatedRequest, stores } = approvals;
      await stores.delegatedApprovalRequestStore.apply(
        delegatedRequest.id,
        DelegatedRequestTransition.failDispatch(delegatedRequest.dispatchEventId, RETRY_REASON)
      );
      const resent = await stores.delegatedApprovalRequestStore.apply(
        delegatedRequest.id,
        DelegatedRequestTransition.resend(randomUUID())
      );

      // Action
      const results = await approvals.consumer.handle([approvals.dispatchEvent(delegatedRequest, { isFinalAttempt })]);

      // Assert
      expect(results.map((result) => result.status)).toEqual([EventResultStatus.Delivered]);
      expect(approvals.serviceNow.dispatched).toHaveLength(0);
      expect(await approvals.readDelegated(delegatedRequest.id)).toEqual(resent?.toJSON());
      expect((await approvals.readApproval(approvals.approvalRequest.id))?.status).toBe(ApprovalRequestStatus.Pending);
    }
  );

  test("stops when a resend lands between loading the request and reopening it", async () => {
    // Setup
    const approvals = await setup();
    const { delegatedRequest, stores } = approvals;
    const failed = await stores.delegatedApprovalRequestStore.apply(
      delegatedRequest.id,
      DelegatedRequestTransition.failDispatch(delegatedRequest.dispatchEventId, RETRY_REASON)
    );
    const resent = await stores.delegatedApprovalRequestStore.apply(
      delegatedRequest.id,
      DelegatedRequestTransition.resend(randomUUID())
    );
    vi.spyOn(stores.delegatedApprovalRequestStore, "findById").mockResolvedValueOnce(
      DelegatedApprovalRequest.restore(failed!.toJSON())
    );

    // Action
    const results = await approvals.consumer.handle([approvals.dispatchEvent(delegatedRequest)]);

    // Assert
    expect(results.map((result) => result.status)).toEqual([EventResultStatus.Delivered]);
    expect(approvals.serviceNow.dispatched).toHaveLength(0);
    expect(await approvals.readDelegated(delegatedRequest.id)).toEqual(resent?.toJSON());
  });

  test("fails an unreadable payload terminally", async () => {
    // Setup
    const approvals = await setup();

    // Action
    const [result] = await approvals.consumer.handle([
      approvals.dispatchEvent(approvals.delegatedRequest, { data: { delegatedRequestId: "not-a-uuid" } })
    ]);

    // Assert
    expect(result.status).toBe(EventResultStatus.Failed);
    expect(result.error).toContain("Unreadable delegated approval dispatch payload");
    expect(approvals.serviceNow.dispatched).toHaveLength(0);
  });
});

// Why this consumer exists: a dispatch that fails is kept by the outbox and tried again, instead of
// depending on an enqueue that ran after the request committed and could be lost with it.
describe("DelegatedApprovalDispatchConsumer through the outbox", () => {
  const setupOutbox = async () => {
    const approvals = await setup();
    const { eventEmitterService, eventDeliveryService, outboxEntryStore } = buildEvents({
      consumers: [approvals.consumer]
    });
    const emitDispatch = (id: string) =>
      eventEmitterService.emit([
        {
          id,
          type: DELEGATED_APPROVAL_DISPATCH_REQUESTED_EVENT,
          data: { delegatedRequestId: approvals.delegatedRequest.id }
        }
      ]);
    return {
      ...approvals,
      emitDispatch,
      drain: () => eventDeliveryService.drain(approvals.consumer.name),
      rows: () => outboxEntryStore.all(),
      elapseBackoff: () => outboxEntryStore.elapseBackoff()
    };
  };

  test("retries a dispatch the provider refused and delivers it on a later flush", async () => {
    // Setup
    const approvals = await setupOutbox();
    let calls = 0;
    approvals.serviceNow.onDispatch = async () => {
      calls += 1;
      if (calls === 1) throw new Error("ServiceNow did not respond.");
      return { providerRequestId: "snow-1" };
    };
    await approvals.emitDispatch(approvals.delegatedRequest.dispatchEventId);

    // Action
    await approvals.drain();

    // Assert
    expect(approvals.rows()[0]).toMatchObject({
      status: EventOutboxStatus.Retry,
      attempts: 1,
      lastError: "ServiceNow did not respond."
    });
    expect(await approvals.readDelegated(approvals.delegatedRequest.id)).toMatchObject({
      status: DelegatedApprovalRequestStatus.FailedDispatch,
      details: { statusReason: RETRY_REASON }
    });

    await approvals.drain();
    expect(approvals.rows()[0].status).toBe(EventOutboxStatus.Retry);
    expect(calls).toBe(1);

    approvals.elapseBackoff();
    await approvals.drain();

    expect(approvals.rows()[0]).toMatchObject({ status: EventOutboxStatus.Delivered, attempts: 1 });
    expect(await approvals.readDelegated(approvals.delegatedRequest.id)).toMatchObject({
      status: DelegatedApprovalRequestStatus.WaitingApproval,
      providerRequestId: "snow-1",
      details: { statusReason: null }
    });
    expect(calls).toBe(2);
  });

  test("closes the request once the outbox has used up its attempts", async () => {
    // Setup
    const approvals = await setupOutbox();
    failWith(approvals, new Error("ServiceNow did not respond."));
    await approvals.emitDispatch(approvals.delegatedRequest.dispatchEventId);

    // Action
    for (let attempt = 1; attempt < MAX_OUTBOX_ATTEMPTS; attempt += 1) {
      // eslint-disable-next-line no-await-in-loop -- one drain per attempt
      await approvals.drain();
      expect(approvals.rows()[0].status).toBe(EventOutboxStatus.Retry);
      // eslint-disable-next-line no-await-in-loop -- one read per attempt
      expect((await approvals.readDelegated(approvals.delegatedRequest.id))?.status).toBe(
        DelegatedApprovalRequestStatus.FailedDispatch
      );
      approvals.elapseBackoff();
    }
    await approvals.drain();

    // Assert
    expect(approvals.serviceNow.dispatched).toHaveLength(MAX_OUTBOX_ATTEMPTS);
    expect(approvals.rows()[0]).toMatchObject({ status: EventOutboxStatus.Failed, attempts: MAX_OUTBOX_ATTEMPTS });
    expect((await approvals.readDelegated(approvals.delegatedRequest.id))?.status).toBe(
      DelegatedApprovalRequestStatus.Failed
    );
    expect((await approvals.readApproval(approvals.approvalRequest.id))?.status).toBe(ApprovalRequestStatus.Cancelled);
  });

  test("lets a resend replace the event still retrying, so its last attempt neither dispatches nor closes", async () => {
    // Setup
    const approvals = await setupOutbox();
    failWith(approvals, new Error("ServiceNow did not respond."));
    await approvals.emitDispatch(approvals.delegatedRequest.dispatchEventId);
    for (let attempt = 1; attempt < MAX_OUTBOX_ATTEMPTS; attempt += 1) {
      // eslint-disable-next-line no-await-in-loop -- one drain per attempt
      await approvals.drain();
      approvals.elapseBackoff();
    }
    expect(approvals.rows()[0]).toMatchObject({ status: EventOutboxStatus.Retry, attempts: MAX_OUTBOX_ATTEMPTS - 1 });

    // Action
    const { delegatedRequest } = await approvals.module.delegatedApprovalService.retryDispatch({
      approvalRequest: { ...(await approvals.readApproval(approvals.approvalRequest.id))!, expiresAt: null }
    });
    await approvals.emitDispatch(delegatedRequest.dispatchEventId);
    approvals.serviceNow.onDispatch = async () => ({ providerRequestId: "snow-1" });
    await approvals.drain();

    // Assert
    expect(approvals.serviceNow.dispatched).toHaveLength(MAX_OUTBOX_ATTEMPTS);
    expect(approvals.rows()[0]).toMatchObject({
      status: EventOutboxStatus.Delivered,
      attempts: MAX_OUTBOX_ATTEMPTS - 1
    });
    expect(approvals.rows()[1]).toMatchObject({ status: EventOutboxStatus.Delivered, attempts: 0 });
    expect((await approvals.readApproval(approvals.approvalRequest.id))?.status).toBe(ApprovalRequestStatus.Pending);
    expect(await approvals.readDelegated(approvals.delegatedRequest.id)).toMatchObject({
      status: DelegatedApprovalRequestStatus.WaitingApproval,
      providerRequestId: "snow-1",
      dispatchEventId: delegatedRequest.dispatchEventId
    });
  });
});
