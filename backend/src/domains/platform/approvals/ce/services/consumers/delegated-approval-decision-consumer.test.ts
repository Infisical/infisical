import { randomUUID } from "node:crypto";

import { UnrecoverableError } from "bullmq";
import { afterEach, describe, expect, test, vi } from "vitest";

import {
  EventOutboxStatus,
  EventResultStatus,
  MAX_OUTBOX_ATTEMPTS,
  TEvent
} from "@app/domains/platform/events/ce/module";
import { buildEvents } from "@app/domains/platform/events/ce/testing/build-events";

import {
  DelegatedApprovalCallbackEvent,
  DelegatedApprovalDecision,
  DelegatedApprovalDecisionOutcome,
  DelegatedApprovalPolicyType,
  DelegatedApprovalRequestStatus
} from "../../models/delegated-enums";
import { DelegatedRequestTransition } from "../../models/delegated-request-transition";
import { ApprovalRequestStatus } from "../../models/enums";
import { buildDelegatedApprovals } from "../../testing/delegated-approval-fixture";
import { InMemoryApprovalGrantStore } from "../../testing/in-memory-approval-grant-store";
import { TDelegatedApprovalDecisionReadResult } from "../dependencies";
import {
  DELEGATED_APPROVAL_DECISION_RETRY_HINT,
  DELEGATED_APPROVAL_DECISION_STOPPED_HINT
} from "../helpers/delegated-approval-constants";

vi.mock("@app/lib/logger", () => ({
  logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  initLogger: () => {}
}));

const EXTERNAL_ID = "snow-1";
const REQUESTED_PERMISSIONS = ["secrets:        read, create", "secret-folders: edit"];
const DECISION_READ_REQUESTED_AT = new Date("2026-10-27T15:00:00.000Z");
const SERVICENOW_RECORD = { type: DelegatedApprovalPolicyType.ServiceNow, recordNumber: "INFAR1000000" };
const EVENT_TYPE = DelegatedApprovalCallbackEvent.SecretsManagementAccessRequest;

afterEach(() => {
  vi.restoreAllMocks();
});

type TScenario = Parameters<ReturnType<typeof buildDelegatedApprovals>["seedScenario"]>[0];

// Request delivered to ServiceNow as EXTERNAL_ID, with its decision read already claimed (like after a callback).
const setup = async (scenario: TScenario = {}, { withRecordNumber = true } = {}) => {
  const approvals = buildDelegatedApprovals();
  const seeded = await approvals.seedScenario(scenario);
  approvals.secretAccess.features.externalReview = {
    buildDetails: () => ({
      policyType: "secret-access" as never,
      environment: "dev",
      secretPath: "/",
      permissions: REQUESTED_PERMISSIONS,
      isTemporary: false,
      temporaryRange: null
    })
  };
  const store = approvals.stores.delegatedApprovalRequestStore;
  await store.apply(
    seeded.delegatedRequest.id,
    DelegatedRequestTransition.deliver(EXTERNAL_ID, withRecordNumber ? SERVICENOW_RECORD : undefined)
  );
  await store.claimDecisionRead(seeded.delegatedRequest.id, {
    staleBefore: new Date(0),
    now: DECISION_READ_REQUESTED_AT
  });
  const consumer = approvals.module.delegatedApprovalDecisionConsumer;
  const event = (overrides: Partial<TEvent> = {}): TEvent => ({
    specversion: "1.0",
    id: "event-1",
    source: "urn:infisical:secrets_management",
    type: EVENT_TYPE,
    time: new Date().toISOString(),
    data: {
      delegatedRequestId: seeded.delegatedRequest.id,
      approvalRequestId: seeded.approvalRequest.id,
      orgId: seeded.approvalRequest.organizationId,
      event: EVENT_TYPE,
      externalId: EXTERNAL_ID
    },
    isFinalAttempt: false,
    ...overrides
  });
  const delegated = () => approvals.readDelegated(seeded.delegatedRequest.id);
  const approval = () => approvals.readApproval(seeded.approvalRequest.id);
  return { ...approvals, ...seeded, consumer, event, delegated, approval };
};

const decided = (
  approvalRequestId: string,
  decision: DelegatedApprovalDecision,
  overrides: Partial<Extract<TDelegatedApprovalDecisionReadResult, { status: "decided" }>> = {}
): TDelegatedApprovalDecisionReadResult => ({
  status: "decided",
  decision,
  approvalRequestId,
  permissions: ["secrets:        create, read", "secret-folders: edit"],
  approvedBy: ["Grace Hopper", "Ada Lovelace"],
  decidedAt: "2026-10-20 10:15:00",
  notes: null,
  ...overrides
});

const decideWith = (
  approvals: Awaited<ReturnType<typeof setup>>,
  decision: DelegatedApprovalDecision,
  overrides: Parameters<typeof decided>[2] = {}
) => {
  approvals.serviceNow.answerDecision(decided(approvals.approvalRequest.id, decision, overrides));
};

const auditedWith = (approvals: Awaited<ReturnType<typeof setup>>, expected: Record<string, unknown>) => {
  expect(approvals.delegatedPorts.auditLogs).toHaveLength(1);
  expect(approvals.delegatedPorts.auditLogs[0]).toMatchObject({
    orgId: approvals.approvalRequest.organizationId,
    projectId: approvals.approvalRequest.projectId,
    event: {
      type: "access-approval-request-delegated-decision",
      metadata: {
        requestId: approvals.approvalRequest.id,
        policyName: "Production access",
        delegatedProviderRequestId: EXTERNAL_ID,
        permissions: REQUESTED_PERMISSIONS,
        ...expected
      }
    }
  });
};

describe("DelegatedApprovalDecisionConsumer", () => {
  test("applies an approval: both rows move, the grant is written in the same transaction", async () => {
    // Setup
    const approvals = await setup();
    decideWith(approvals, DelegatedApprovalDecision.Approved);

    // Action
    const results = await approvals.consumer.handle([approvals.event()]);

    // Assert
    expect(results).toEqual([{ id: "event-1", status: EventResultStatus.Delivered }]);
    expect(approvals.serviceNow.reads[0].input).toEqual({
      delegatedRequestId: approvals.delegatedRequest.id,
      approvalRequestId: approvals.approvalRequest.id,
      providerRequestId: EXTERNAL_ID
    });
    expect(await approvals.delegated()).toMatchObject({
      status: DelegatedApprovalRequestStatus.Approved,
      details: { statusReason: null, provider: SERVICENOW_RECORD }
    });
    expect((await approvals.approval())?.status).toBe(ApprovalRequestStatus.Approved);
    expect(approvals.secretAccess.hooks("prepare")).toEqual([
      { hook: "prepare", requestId: approvals.approvalRequest.id, bypassReason: null }
    ]);
    expect(approvals.secretAccess.hooks("applyInTransaction")).toHaveLength(1);
    auditedWith(approvals, {
      outcome: DelegatedApprovalDecisionOutcome.Applied,
      decision: DelegatedApprovalDecision.Approved,
      approvedBy: ["Grace Hopper", "Ada Lovelace"],
      decidedAt: "2026-10-20 10:15:00",
      providerRecordNumber: "INFAR1000000"
    });
    expect(approvals.delegatedPorts.notifications).toEqual([
      { approvalRequestId: approvals.approvalRequest.id, decision: DelegatedApprovalDecision.Approved }
    ]);
  });

  test("commits nothing and retries when the grant hook refuses inside the decision's transaction", async () => {
    // Setup
    const approvals = await setup();
    decideWith(approvals, DelegatedApprovalDecision.Approved);
    approvals.secretAccess.grant.applyInTransaction = async () => {
      throw new Error("The requester left the project");
    };

    // Action
    const results = await approvals.consumer.handle([approvals.event()]);

    // Assert
    expect(results).toEqual([
      { id: "event-1", status: EventResultStatus.Retry, error: "The requester left the project" }
    ]);
    expect((await approvals.delegated())?.status).toBe(DelegatedApprovalRequestStatus.WaitingApproval);
    expect((await approvals.approval())?.status).toBe(ApprovalRequestStatus.Pending);
    expect(approvals.delegatedPorts.notifications).toEqual([]);
  });

  test("applies a rejection without granting anything", async () => {
    // Setup
    const approvals = await setup();
    decideWith(approvals, DelegatedApprovalDecision.Rejected, { notes: "Not now." });

    // Action
    const results = await approvals.consumer.handle([approvals.event()]);

    // Assert
    expect(results).toEqual([{ id: "event-1", status: EventResultStatus.Delivered }]);
    expect((await approvals.delegated())?.status).toBe(DelegatedApprovalRequestStatus.Rejected);
    expect((await approvals.approval())?.status).toBe(ApprovalRequestStatus.Rejected);
    expect(approvals.secretAccess.hooks("applyInTransaction")).toHaveLength(0);
    auditedWith(approvals, { decision: DelegatedApprovalDecision.Rejected, decisionNotes: "Not now." });
  });

  test("accepts the record's permissions in whatever order and padding the system stores them", async () => {
    // Setup
    const approvals = await setup();
    decideWith(approvals, DelegatedApprovalDecision.Approved, {
      permissions: ["secret-folders:edit", "secrets:read,create"]
    });

    // Action
    await approvals.consumer.handle([approvals.event()]);

    // Assert
    expect((await approvals.delegated())?.status).toBe(DelegatedApprovalRequestStatus.Approved);
  });

  test("fails for good when the approved permissions differ from the request, and closes the request", async () => {
    // Setup
    const approvals = await setup();
    decideWith(approvals, DelegatedApprovalDecision.Approved, {
      permissions: ["secrets: read, create, delete", "secret-folders: edit"]
    });

    // Action
    const [result] = await approvals.consumer.handle([approvals.event()]);

    // Assert
    expect(result.status).toBe(EventResultStatus.Failed);
    expect(result.error).toContain("approved different permissions");
    expect(result.error).toContain("Requested: secret-folders: edit; secrets: create, read");
    expect(result.error).toContain("Approved in ServiceNow: secret-folders: edit; secrets: create, delete, read");
    expect(await approvals.delegated()).toMatchObject({
      status: DelegatedApprovalRequestStatus.Failed,
      details: { statusReason: result.error, provider: SERVICENOW_RECORD }
    });
    expect((await approvals.approval())?.status).toBe(ApprovalRequestStatus.Cancelled);
    expect(approvals.secretAccess.hooks("applyInTransaction")).toHaveLength(0);
    expect(approvals.delegatedPorts.notifications).toHaveLength(0);
    auditedWith(approvals, { outcome: DelegatedApprovalDecisionOutcome.Failed, reason: result.error });
  });

  test("fails for good when the record belongs to another request", async () => {
    // Setup
    const approvals = await setup();
    decideWith(approvals, DelegatedApprovalDecision.Approved, { approvalRequestId: randomUUID() });

    // Action
    const [result] = await approvals.consumer.handle([approvals.event()]);

    // Assert
    expect(result.status).toBe(EventResultStatus.Failed);
    expect((await approvals.delegated())?.status).toBe(DelegatedApprovalRequestStatus.Failed);
    expect((await approvals.approval())?.status).toBe(ApprovalRequestStatus.Cancelled);
  });

  test("cancels a request whose requester was deleted without reading the decision", async () => {
    // Setup
    const approvals = await setup();
    approvals.memory.state.rows.requests.get(approvals.approvalRequest.id)!.requesterId = null;

    // Action
    const [result] = await approvals.consumer.handle([approvals.event()]);

    // Assert
    expect(result.status).toBe(EventResultStatus.Failed);
    expect(result.error).toContain("was deleted");
    expect(approvals.serviceNow.reads).toHaveLength(0);
    expect(await approvals.delegated()).toMatchObject({
      status: DelegatedApprovalRequestStatus.Failed,
      details: { statusReason: result.error }
    });
    expect((await approvals.approval())?.status).toBe(ApprovalRequestStatus.Cancelled);
    auditedWith(approvals, { outcome: DelegatedApprovalDecisionOutcome.Failed, reason: result.error });
  });

  test("cancels a request whose requester left the project without reading the decision", async () => {
    // Setup
    const requesterId = randomUUID();
    const approvals = await setup({ requesterId });
    approvals.directory.projectNonMembers.add(requesterId);

    // Action
    const [result] = await approvals.consumer.handle([approvals.event()]);

    // Assert
    expect(result.status).toBe(EventResultStatus.Failed);
    expect(result.error).toContain("no longer a member of this project");
    expect(approvals.serviceNow.reads).toHaveLength(0);
    expect((await approvals.delegated())?.status).toBe(DelegatedApprovalRequestStatus.Failed);
    expect((await approvals.approval())?.status).toBe(ApprovalRequestStatus.Cancelled);
  });

  test("retries while the system has not recorded a decision, telling the user why", async () => {
    // Setup
    const approvals = await setup();
    approvals.serviceNow.onFetchDecision = async () => ({
      status: "pending",
      reason: "ServiceNow has not recorded a decision yet."
    });

    // Action
    const results = await approvals.consumer.handle([approvals.event()]);

    // Assert
    expect(results).toEqual([
      { id: "event-1", status: EventResultStatus.Retry, error: "ServiceNow has not recorded a decision yet." }
    ]);
    expect(await approvals.delegated()).toMatchObject({
      status: DelegatedApprovalRequestStatus.WaitingApproval,
      decisionReadRequestedAt: DECISION_READ_REQUESTED_AT,
      details: {
        statusReason: `ServiceNow has not recorded a decision yet. ${DELEGATED_APPROVAL_DECISION_RETRY_HINT}`,
        provider: SERVICENOW_RECORD
      }
    });
    expect((await approvals.approval())?.status).toBe(ApprovalRequestStatus.Pending);
    expect(approvals.delegatedPorts.auditLogs).toHaveLength(0);
  });

  test("retries a transient read failure without touching the request", async () => {
    // Setup
    const approvals = await setup();
    approvals.serviceNow.onFetchDecision = async () => {
      throw new Error("ServiceNow could not be reached.");
    };

    // Action
    const [result] = await approvals.consumer.handle([approvals.event()]);

    // Assert
    expect(result).toEqual({
      id: "event-1",
      status: EventResultStatus.Retry,
      error: "ServiceNow could not be reached."
    });
    const stored = await approvals.delegated();
    expect(stored?.status).toBe(DelegatedApprovalRequestStatus.WaitingApproval);
    expect(stored?.details.statusReason).toContain(DELEGATED_APPROVAL_DECISION_RETRY_HINT);
    expect((await approvals.approval())?.status).toBe(ApprovalRequestStatus.Pending);
  });

  test("fails for good on an unrecoverable read error", async () => {
    // Setup
    const approvals = await setup();
    approvals.serviceNow.onFetchDecision = async () => {
      throw new UnrecoverableError("ServiceNow rejected the credentials.");
    };

    // Action
    const [result] = await approvals.consumer.handle([approvals.event()]);

    // Assert
    expect(result).toEqual({
      id: "event-1",
      status: EventResultStatus.Failed,
      error: "ServiceNow rejected the credentials."
    });
    expect(await approvals.delegated()).toMatchObject({
      status: DelegatedApprovalRequestStatus.Failed,
      details: { statusReason: "ServiceNow rejected the credentials." }
    });
    expect((await approvals.approval())?.status).toBe(ApprovalRequestStatus.Cancelled);
  });

  test("fails for good without reading when the policy names an unsupported delegated approval system", async () => {
    // Setup
    const approvals = await setup();
    approvals.memory.state.rows.delegatedPolicies.forEach((row) => {
      Object.assign(row, { type: "jira" });
    });

    // Action
    const [result] = await approvals.consumer.handle([approvals.event()]);

    // Assert
    expect(result.status).toBe(EventResultStatus.Failed);
    expect(result.error).toBe("The delegated approval system 'jira' is not supported. Create the request again.");
    expect(approvals.serviceNow.reads).toHaveLength(0);
    expect(await approvals.delegated()).toMatchObject({
      status: DelegatedApprovalRequestStatus.Failed,
      details: { statusReason: result.error }
    });
    expect((await approvals.approval())?.status).toBe(ApprovalRequestStatus.Cancelled);
    auditedWith(approvals, {
      outcome: DelegatedApprovalDecisionOutcome.Failed,
      reason: result.error,
      delegatedApprovalType: "the delegated approval system"
    });
  });

  test.each([
    [
      "the delegated approver was removed from the policy",
      async (approvals: Awaited<ReturnType<typeof setup>>) => {
        await approvals.stores.delegatedApprovalPolicyStore.deleteByPolicyId(approvals.policy.id);
      }
    ],
    [
      "the connection is gone",
      async (approvals: Awaited<ReturnType<typeof setup>>) => {
        approvals.connections.connections.delete(approvals.connection.id);
      }
    ],
    [
      "the connection belongs to another org",
      async (approvals: Awaited<ReturnType<typeof setup>>) => {
        approvals.connections.add({ ...approvals.connection, orgId: randomUUID() });
      }
    ]
  ])("fails for good without reading when %s", async (_, arrange) => {
    // Setup
    const approvals = await setup();
    await arrange(approvals);

    // Action
    const [result] = await approvals.consumer.handle([approvals.event()]);

    // Assert
    expect(result.status).toBe(EventResultStatus.Failed);
    expect(approvals.serviceNow.reads).toHaveLength(0);
    expect((await approvals.delegated())?.status).toBe(DelegatedApprovalRequestStatus.Failed);
    expect((await approvals.approval())?.status).toBe(ApprovalRequestStatus.Cancelled);
  });

  test("records a decision that arrives after the request was cancelled, without granting", async () => {
    // Setup
    const approvals = await setup();
    decideWith(approvals, DelegatedApprovalDecision.Approved);
    await approvals.lifecycle.cancelPendingRequest(approvals.approvalRequest.id);

    // Action
    const results = await approvals.consumer.handle([approvals.event()]);

    // Assert
    expect(results).toEqual([{ id: "event-1", status: EventResultStatus.Delivered }]);
    const stored = await approvals.delegated();
    expect(stored?.status).toBe(DelegatedApprovalRequestStatus.Failed);
    expect(stored?.details.statusReason).toContain("after the request was cancelled");
    expect((await approvals.approval())?.status).toBe(ApprovalRequestStatus.Cancelled);
    expect(approvals.secretAccess.hooks("applyInTransaction")).toHaveLength(0);
    auditedWith(approvals, { outcome: DelegatedApprovalDecisionOutcome.Failed });
  });

  test("expires a request whose decision arrives after its deadline", async () => {
    // Setup
    const approvals = await setup({
      openedAt: new Date(Date.now() - 120_000),
      expiresAt: new Date(Date.now() - 60_000)
    });
    decideWith(approvals, DelegatedApprovalDecision.Approved);

    // Action
    await approvals.consumer.handle([approvals.event()]);

    // Assert
    const stored = await approvals.delegated();
    expect(stored?.status).toBe(DelegatedApprovalRequestStatus.Failed);
    expect(stored?.details.statusReason).toContain("expired");
    expect((await approvals.approval())?.status).toBe(ApprovalRequestStatus.Expired);
    expect(approvals.secretAccess.hooks("applyInTransaction")).toHaveLength(0);
  });

  test.each([
    ["was approved", [DelegatedRequestTransition.decide(true)]],
    ["was rejected", [DelegatedRequestTransition.decide(false)]],
    ["failed", [DelegatedRequestTransition.fail("Gone.")]]
  ])("marks the event delivered without reading when the request %s", async (_, transitions) => {
    // Setup
    const approvals = await setup();
    for (const transition of transitions) {
      // eslint-disable-next-line no-await-in-loop -- transitions apply in order
      await approvals.stores.delegatedApprovalRequestStore.apply(approvals.delegatedRequest.id, transition);
    }

    // Action
    const results = await approvals.consumer.handle([approvals.event()]);

    // Assert
    expect(results).toEqual([{ id: "event-1", status: EventResultStatus.Delivered }]);
    expect(approvals.serviceNow.reads).toHaveLength(0);
  });

  test("marks the event delivered without reading when the request is gone or was never sent", async () => {
    // Setup
    const approvals = await setup();
    const unsent = await approvals.seedScenario();

    // Action
    const results = await approvals.consumer.handle([
      approvals.event({ data: { ...(approvals.event().data as object), delegatedRequestId: randomUUID() } }),
      approvals.event({
        id: "event-2",
        data: { ...(approvals.event().data as object), delegatedRequestId: unsent.delegatedRequest.id }
      })
    ]);

    // Assert
    expect(results.map((result) => result.status)).toEqual([EventResultStatus.Delivered, EventResultStatus.Delivered]);
    expect(approvals.serviceNow.reads).toHaveLength(0);
  });

  test("audits without a record number when the provider never reported one", async () => {
    // Setup
    const approvals = await setup({}, { withRecordNumber: false });
    decideWith(approvals, DelegatedApprovalDecision.Approved);

    // Action
    await approvals.consumer.handle([approvals.event()]);

    // Assert
    expect(approvals.delegatedPorts.auditLogs).toHaveLength(1);
    expect(approvals.delegatedPorts.auditLogs[0].event.metadata).not.toHaveProperty("providerRecordNumber");
  });

  test("fails the event, not the request, when the callback names another record", async () => {
    // Setup
    const approvals = await setup();

    // Action
    const [result] = await approvals.consumer.handle([
      approvals.event({ data: { ...(approvals.event().data as object), externalId: "snow-2" } })
    ]);

    // Assert
    expect(result.status).toBe(EventResultStatus.Failed);
    expect(approvals.serviceNow.reads).toHaveLength(0);
    expect((await approvals.delegated())?.status).toBe(DelegatedApprovalRequestStatus.WaitingApproval);
  });

  test("stops checking on the last attempt without closing a request that has no decision yet", async () => {
    // Setup
    const approvals = await setup();
    approvals.serviceNow.onFetchDecision = async () => ({
      status: "pending",
      reason: "ServiceNow has not recorded a decision yet."
    });

    // Action
    const results = await approvals.consumer.handle([approvals.event({ isFinalAttempt: true })]);

    // Assert
    expect(results).toEqual([
      { id: "event-1", status: EventResultStatus.Failed, error: "ServiceNow has not recorded a decision yet." }
    ]);
    expect(await approvals.delegated()).toMatchObject({
      status: DelegatedApprovalRequestStatus.WaitingApproval,
      decisionReadRequestedAt: null,
      details: {
        statusReason: `ServiceNow has not recorded a decision yet. ${DELEGATED_APPROVAL_DECISION_STOPPED_HINT}`
      }
    });
    expect((await approvals.approval())?.status).toBe(ApprovalRequestStatus.Pending);
    expect(approvals.delegatedPorts.auditLogs).toHaveLength(0);
  });

  test("stops checking on the last attempt after a transient read failure, keeping the request open", async () => {
    // Setup
    const approvals = await setup();
    approvals.serviceNow.onFetchDecision = async () => {
      throw new Error("ServiceNow could not be reached.");
    };

    // Action
    const [result] = await approvals.consumer.handle([approvals.event({ isFinalAttempt: true })]);

    // Assert
    expect(result).toEqual({
      id: "event-1",
      status: EventResultStatus.Failed,
      error: "ServiceNow could not be reached."
    });
    expect(await approvals.delegated()).toMatchObject({
      status: DelegatedApprovalRequestStatus.WaitingApproval,
      decisionReadRequestedAt: null,
      details: { statusReason: `ServiceNow could not be reached. ${DELEGATED_APPROVAL_DECISION_STOPPED_HINT}` }
    });
    expect((await approvals.approval())?.status).toBe(ApprovalRequestStatus.Pending);
  });

  test.each([
    { isFinalAttempt: false, status: EventResultStatus.Retry, statusReason: null },
    {
      isFinalAttempt: true,
      status: EventResultStatus.Failed,
      statusReason: `The grant could not be written. ${DELEGATED_APPROVAL_DECISION_STOPPED_HINT}`
    }
  ])(
    "rolls back a decision that could not be applied, and explains it once attempts run out (final=$isFinalAttempt)",
    async ({ isFinalAttempt, status, statusReason }) => {
      // Setup
      const approvals = await setup();
      decideWith(approvals, DelegatedApprovalDecision.Approved);
      vi.spyOn(InMemoryApprovalGrantStore.prototype, "create").mockRejectedValueOnce(
        new Error("The grant could not be written.")
      );

      // Action
      const results = await approvals.consumer.handle([approvals.event({ isFinalAttempt })]);

      // Assert
      expect(results).toEqual([{ id: "event-1", status, error: "The grant could not be written." }]);
      expect(approvals.secretAccess.hooks("applyInTransaction")).toHaveLength(0);
      expect(await approvals.delegated()).toMatchObject({
        status: DelegatedApprovalRequestStatus.WaitingApproval,
        decisionReadRequestedAt: isFinalAttempt ? null : DECISION_READ_REQUESTED_AT,
        details: { statusReason }
      });
      expect((await approvals.approval())?.status).toBe(ApprovalRequestStatus.Pending);
      expect(approvals.delegatedPorts.auditLogs).toHaveLength(0);
    }
  );

  test("reads different requests together", async () => {
    // Setup
    const approvals = await setup();
    const other = await approvals.seedScenario();
    let releaseFirst: () => void = () => {};
    const firstHeld = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    approvals.serviceNow.onFetchDecision = async (input) => {
      if (input.delegatedRequestId === approvals.delegatedRequest.id) await firstHeld;
      return { status: "pending", reason: "Not yet." };
    };

    // Action
    const pending = approvals.consumer.handle([
      approvals.event(),
      approvals.event({
        id: "event-2",
        data: { ...(approvals.event().data as object), delegatedRequestId: other.delegatedRequest.id }
      })
    ]);

    // Assert
    try {
      await vi.waitFor(() => expect(approvals.serviceNow.reads).toHaveLength(1));
    } finally {
      releaseFirst();
    }
    expect((await pending).map((result) => result.id)).toEqual(["event-1", "event-2"]);
  });

  test("reads a second event for the same request only after the first settles", async () => {
    // Setup
    const approvals = await setup();
    let releaseFirst: () => void = () => {};
    const firstHeld = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    approvals.serviceNow.onFetchDecision = async () => {
      if (approvals.serviceNow.reads.length === 1) {
        await firstHeld;
        throw new Error("ServiceNow did not respond.");
      }
      return decided(approvals.approvalRequest.id, DelegatedApprovalDecision.Approved);
    };

    // Action
    const pending = approvals.consumer.handle([approvals.event(), approvals.event({ id: "event-2" })]);

    // Assert
    try {
      await vi.waitFor(() => expect(approvals.serviceNow.reads).toHaveLength(1));
      await new Promise((resolve) => {
        setTimeout(resolve, 30);
      });
      expect(approvals.serviceNow.reads).toHaveLength(1);
    } finally {
      releaseFirst();
    }
    const results = await pending;
    expect(approvals.serviceNow.reads).toHaveLength(2);
    expect(results.map((result) => result.status)).toEqual([EventResultStatus.Retry, EventResultStatus.Delivered]);
  });

  test("fails an unreadable payload terminally", async () => {
    // Setup
    const approvals = await setup();

    // Action
    const [result] = await approvals.consumer.handle([approvals.event({ data: { delegatedRequestId: "not-a-uuid" } })]);

    // Assert
    expect(result.status).toBe(EventResultStatus.Failed);
    expect(result.error).toContain("Unreadable delegated approval callback payload");
    expect(approvals.serviceNow.reads).toHaveLength(0);
  });
});

// Read-back goes through the outbox so a record with no decision yet gets retried instead of dropped.
describe("DelegatedApprovalDecisionConsumer through the outbox", () => {
  const setupOutbox = async () => {
    const approvals = await setup();
    const { eventEmitterService, eventDeliveryService, outboxEntryStore } = buildEvents({
      consumers: [approvals.consumer]
    });
    await eventEmitterService.emit([
      { id: randomUUID(), type: EVENT_TYPE, data: approvals.event().data as Record<string, unknown> }
    ]);
    return {
      ...approvals,
      drain: () => eventDeliveryService.drain(approvals.consumer.name),
      rows: () => outboxEntryStore.all(),
      elapseBackoff: () => outboxEntryStore.elapseBackoff()
    };
  };

  test("retries a record without a decision and applies it on a later flush", async () => {
    // Setup
    const approvals = await setupOutbox();
    approvals.serviceNow.onFetchDecision = async () =>
      approvals.serviceNow.reads.length === 1
        ? { status: "pending", reason: "Not yet." }
        : decided(approvals.approvalRequest.id, DelegatedApprovalDecision.Approved);

    // Action
    await approvals.drain();

    // Assert
    expect(approvals.rows()[0]).toMatchObject({ status: EventOutboxStatus.Retry, attempts: 1, lastError: "Not yet." });
    expect((await approvals.delegated())?.status).toBe(DelegatedApprovalRequestStatus.WaitingApproval);

    approvals.elapseBackoff();
    await approvals.drain();

    expect(approvals.rows()[0]).toMatchObject({ status: EventOutboxStatus.Delivered, attempts: 1 });
    expect((await approvals.delegated())?.status).toBe(DelegatedApprovalRequestStatus.Approved);
    expect(approvals.serviceNow.reads).toHaveLength(2);
  });

  test("leaves the request open and asks for the callback again once the outbox has used up its attempts", async () => {
    // Setup
    const approvals = await setupOutbox();
    approvals.serviceNow.onFetchDecision = async () => ({ status: "pending", reason: "Not yet." });

    // Action
    for (let attempt = 1; attempt < MAX_OUTBOX_ATTEMPTS; attempt += 1) {
      // eslint-disable-next-line no-await-in-loop -- one drain per attempt
      await approvals.drain();
      expect(approvals.rows()[0].status).toBe(EventOutboxStatus.Retry);
      // eslint-disable-next-line no-await-in-loop -- one read per attempt
      expect((await approvals.delegated())?.details.statusReason).toBe(
        `Not yet. ${DELEGATED_APPROVAL_DECISION_RETRY_HINT}`
      );
      approvals.elapseBackoff();
    }
    await approvals.drain();

    // Assert
    expect(approvals.serviceNow.reads).toHaveLength(MAX_OUTBOX_ATTEMPTS);
    expect(approvals.rows()[0]).toMatchObject({ status: EventOutboxStatus.Failed, attempts: MAX_OUTBOX_ATTEMPTS });
    expect(await approvals.delegated()).toMatchObject({
      status: DelegatedApprovalRequestStatus.WaitingApproval,
      details: { statusReason: `Not yet. ${DELEGATED_APPROVAL_DECISION_STOPPED_HINT}` }
    });
    expect((await approvals.approval())?.status).toBe(ApprovalRequestStatus.Pending);
  });
});
