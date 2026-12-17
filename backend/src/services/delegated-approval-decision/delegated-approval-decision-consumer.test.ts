import { UnrecoverableError } from "bullmq";
import { beforeEach, describe, expect, test, vi } from "vitest";

import {
  EventOutboxStatus,
  EventResultStatus,
  MAX_OUTBOX_ATTEMPTS,
  TEvent
} from "@app/domains/platform/events/ce/module";
import { buildEvents } from "@app/domains/platform/events/ce/testing/build-events";
import { ApprovalPolicyType, ApprovalRequestStatus } from "@app/services/approval-policy/approval-policy-enums";
import { DelegatedApprovalCallbackEvent } from "@app/services/delegated-approval-callback/delegated-approval-callback-enums";
import {
  DelegatedApprovalPolicyType,
  DelegatedApprovalRequestStatus
} from "@app/services/delegated-approval/delegated-approval-enums";
import { TDelegatedApprovalRequestDetails } from "@app/services/delegated-approval/delegated-approval-schemas";

import {
  DELEGATED_APPROVAL_DECISION_RETRY_HINT,
  DELEGATED_APPROVAL_DECISION_STOPPED_HINT
} from "./delegated-approval-decision-constants";
import { delegatedApprovalDecisionConsumerFactory } from "./delegated-approval-decision-consumer";
import { DelegatedApprovalDecision, DelegatedApprovalDecisionOutcome } from "./delegated-approval-decision-enums";
import { delegatedApprovalDecisionServiceFactory } from "./delegated-approval-decision-service";
import { TDelegatedApprovalDecisionReadResult } from "./delegated-approval-decision-types";

vi.mock("@app/lib/logger", () => ({
  logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  initLogger: () => {}
}));

const { fetchDecision, REQUESTED_PERMISSIONS } = vi.hoisted(() => ({
  fetchDecision: vi.fn(),
  REQUESTED_PERMISSIONS: ["secrets:        read, create", "secret-folders: edit"]
}));
vi.mock("@app/services/delegated-approval/dispatch/delegated-approval-dispatch-fns", () => ({
  getDelegatedApprovalProvider: () => ({ fetchDecision }),
  getDelegatedApprovalDispatchDetailsBuilder: () => () => ({
    policyType: "secret-access",
    environment: "dev",
    secretPath: "/",
    permissions: REQUESTED_PERMISSIONS,
    isTemporary: false,
    temporaryRange: null
  })
}));

const DELEGATED_REQUEST_ID = "11111111-1111-1111-1111-111111111111";
const APPROVAL_REQUEST_ID = "33333333-3333-3333-3333-333333333333";
const ORG_ID = "22222222-2222-2222-2222-222222222222";
const EXTERNAL_ID = "snow-1";
const EVENT_ID = "44444444-4444-4444-8444-444444444444";
const POLICY_NAME = "Production secrets";
const DECISION_READ_REQUESTED_AT = new Date("2026-10-27T15:00:00.000Z");
const TX = { executionPromise: Promise.resolve() } as never;
const GRANT_SPEC = { attributes: { permissions: [] }, expiresAt: null };
const GRANT = { id: "grant-1", requestId: APPROVAL_REQUEST_ID };
const PRIMARY = { primary: true } as never;
const SERVICENOW_RECORD = { type: DelegatedApprovalPolicyType.ServiceNow, recordNumber: "INFAR1000000" };
const waitingDelegatedRequest = {
  id: DELEGATED_REQUEST_ID,
  requestId: APPROVAL_REQUEST_ID,
  status: DelegatedApprovalRequestStatus.WaitingApproval,
  details: { statusReason: null, provider: SERVICENOW_RECORD } as TDelegatedApprovalRequestDetails,
  providerRequestId: EXTERNAL_ID as string | null,
  decisionReadRequestedAt: DECISION_READ_REQUESTED_AT as Date | null
};

type TDelegatedRow = typeof waitingDelegatedRequest;

const pendingApprovalRequest = {
  id: APPROVAL_REQUEST_ID,
  policyId: "policy-1",
  projectId: "project-1",
  organizationId: ORG_ID,
  requesterId: "user-1" as string | null,
  type: ApprovalPolicyType.SecretAccess,
  status: ApprovalRequestStatus.Pending as string,
  expiresAt: null as Date | null
};

type TApprovalRow = typeof pendingApprovalRequest;

const delegatedPolicy = {
  id: "delegated-policy-1",
  policyId: "policy-1",
  type: DelegatedApprovalPolicyType.ServiceNow,
  connectionId: "connection-1"
};

const decided = (
  decision: DelegatedApprovalDecision,
  overrides: Partial<Extract<TDelegatedApprovalDecisionReadResult, { status: "decided" }>> = {}
): TDelegatedApprovalDecisionReadResult => ({
  status: "decided",
  decision,
  approvalRequestId: APPROVAL_REQUEST_ID,
  permissions: ["secrets:        create, read", "secret-folders: edit"],
  approvedBy: ["Grace Hopper", "Ada Lovelace"],
  decidedAt: "2026-10-20 10:15:00",
  notes: null,
  ...overrides
});

const buildConsumer = ({
  delegatedRequest = waitingDelegatedRequest as TDelegatedRow | null,
  approvalRequest = pendingApprovalRequest as TApprovalRow | null,
  policy = delegatedPolicy as typeof delegatedPolicy | null,
  connection = { id: "connection-1", orgId: ORG_ID, app: "servicenow" } as { id: string; orgId: string } | null,
  isRequesterProjectMember = true
} = {}) => {
  let row: TDelegatedRow | null = delegatedRequest ? { ...delegatedRequest } : null;
  let approval: TApprovalRow | null = approvalRequest ? { ...approvalRequest } : null;

  // Merges details the way the DAL's jsonb concatenation does.
  const updateWithDetails = vi.fn(
    async (
      filter: Partial<TDelegatedRow>,
      { details, ...columns }: Partial<TDelegatedRow> & { details?: Partial<TDelegatedRow["details"]> }
    ) => {
      const current = row;
      if (!current) return [];
      const matches = Object.entries(filter).every(([key, value]) => current[key as keyof TDelegatedRow] === value);
      if (!matches) return [];
      row = { ...current, ...columns, details: { ...current.details, ...details } };
      return [row];
    }
  );

  const prepareGrant = vi.fn(async () => GRANT_SPEC);
  const issueGrant = vi.fn<(request: { id: string }, spec: unknown, breakGlass: null) => Promise<typeof GRANT>>(
    async () => GRANT
  );
  const afterGrantIssued = vi.fn(async () => {});
  const createAuditLog = vi.fn(async () => {});
  const notify = vi.fn(async () => {});

  const delegatedApprovalDecisionService = delegatedApprovalDecisionServiceFactory({
    delegatedApprovalRequestDAL: {
      findById: vi.fn(async () => row),
      primaryNode: () => PRIMARY,
      updateWithDetails,
      // Rolls back on a throw, as Postgres would, so a failed finalize leaves both rows as they were.
      transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
        const snapshot = { row, approval };
        try {
          return await fn(TX);
        } catch (error) {
          ({ row, approval } = snapshot);
          throw error;
        }
      })
    },
    delegatedApprovalPolicyDAL: { findOne: vi.fn().mockResolvedValue(policy) },
    approvalReads: {
      findPolicy: vi.fn().mockResolvedValue({ id: "policy-1", name: POLICY_NAME }),
      findRequest: vi.fn(async () => approval)
    },
    approvalLifecycleService: {
      within: () => ({
        lockRequest: vi.fn(async () => approval),
        closePendingRequest: vi.fn(async (_id: string, status: ApprovalRequestStatus) => {
          if (approval?.status !== ApprovalRequestStatus.Pending) return false;
          approval = { ...approval, status };
          return true;
        }),
        closeByDelegate: vi.fn(
          async (id: string, { decision, grant }: { decision: ApprovalRequestStatus; grant: unknown }) => {
            approval = approval ? { ...approval, status: decision } : approval;
            const issued = grant ? await issueGrant({ id }, grant, null) : null;
            return { request: approval, grant: issued };
          }
        )
      })
    },
    connectionAccessService: {
      revealMany: vi.fn(async (_ids: string[], filter?: { orgId?: string }) =>
        connection && (!filter?.orgId || connection.orgId === filter.orgId) ? [connection] : []
      )
    },
    membershipDAL: { isUserProjectMember: vi.fn().mockResolvedValue(isRequesterProjectMember) },
    auditLogService: { createAuditLog },
    approvalResources: { [ApprovalPolicyType.SecretAccess]: { prepareGrant, afterGrantIssued } },
    decisionNotifiers: { [ApprovalPolicyType.SecretAccess]: notify }
  } as never);
  const consumer = delegatedApprovalDecisionConsumerFactory({ delegatedApprovalDecisionService });

  return {
    consumer,
    row: () => row,
    approval: () => approval,
    prepareGrant,
    issueGrant,
    afterGrantIssued,
    createAuditLog,
    notify
  };
};

const makeEvent = (overrides?: Partial<TEvent>): TEvent => ({
  specversion: "1.0",
  id: "event-1",
  source: "urn:infisical:secrets_management",
  type: DelegatedApprovalCallbackEvent.SecretsManagementAccessRequest,
  time: new Date().toISOString(),
  data: {
    delegatedRequestId: DELEGATED_REQUEST_ID,
    approvalRequestId: APPROVAL_REQUEST_ID,
    orgId: ORG_ID,
    event: DelegatedApprovalCallbackEvent.SecretsManagementAccessRequest,
    externalId: EXTERNAL_ID
  },
  isFinalAttempt: false,
  ...overrides
});

const auditedWith = (createAuditLog: ReturnType<typeof vi.fn>, expected: Record<string, unknown>) => {
  expect(createAuditLog).toHaveBeenCalledTimes(1);
  expect(createAuditLog.mock.calls[0][0]).toMatchObject({
    orgId: ORG_ID,
    projectId: "project-1",
    event: {
      metadata: {
        requestId: APPROVAL_REQUEST_ID,
        policyName: POLICY_NAME,
        delegatedProviderRequestId: EXTERNAL_ID,
        permissions: REQUESTED_PERMISSIONS,
        ...expected
      }
    }
  });
};

beforeEach(() => {
  fetchDecision.mockReset();
});

describe("delegatedApprovalDecisionConsumer", () => {
  test("applies an approval: both rows move, the grant is written in the same transaction", async () => {
    fetchDecision.mockResolvedValueOnce(decided(DelegatedApprovalDecision.Approved));
    const { consumer, row, approval, prepareGrant, issueGrant, afterGrantIssued, createAuditLog, notify } =
      buildConsumer();

    const results = await consumer.handle([makeEvent()]);

    expect(results).toEqual([{ id: "event-1", status: EventResultStatus.Delivered }]);
    expect(fetchDecision.mock.calls[0][0]).toEqual({
      delegatedRequestId: DELEGATED_REQUEST_ID,
      approvalRequestId: APPROVAL_REQUEST_ID,
      providerRequestId: EXTERNAL_ID
    });
    expect(row()).toEqual({
      ...waitingDelegatedRequest,
      status: DelegatedApprovalRequestStatus.Approved,
      details: { statusReason: null, provider: SERVICENOW_RECORD }
    });
    expect(approval()?.status).toBe(ApprovalRequestStatus.Approved);
    expect(prepareGrant).toHaveBeenCalledWith(expect.objectContaining({ id: APPROVAL_REQUEST_ID }), null);
    expect(issueGrant).toHaveBeenCalledWith({ id: APPROVAL_REQUEST_ID }, GRANT_SPEC, null);
    const [{ request: issuedFor, grant }] = afterGrantIssued.mock.calls[0] as unknown as [
      { request: { id: string }; grant: unknown }
    ];
    expect(issuedFor.id).toBe(APPROVAL_REQUEST_ID);
    expect(grant).toBe(GRANT);
    auditedWith(createAuditLog, {
      outcome: DelegatedApprovalDecisionOutcome.Applied,
      decision: DelegatedApprovalDecision.Approved,
      approvedBy: ["Grace Hopper", "Ada Lovelace"],
      decidedAt: "2026-10-20 10:15:00",
      providerRecordNumber: "INFAR1000000"
    });
    expect(notify).toHaveBeenCalledWith({
      approvalRequestId: APPROVAL_REQUEST_ID,
      decision: DelegatedApprovalDecision.Approved
    });
  });

  test("applies a rejection without granting anything", async () => {
    fetchDecision.mockResolvedValueOnce(decided(DelegatedApprovalDecision.Rejected, { notes: "Not now." }));
    const { consumer, row, approval, issueGrant, createAuditLog } = buildConsumer();

    const results = await consumer.handle([makeEvent()]);

    expect(results).toEqual([{ id: "event-1", status: EventResultStatus.Delivered }]);
    expect(row()?.status).toBe(DelegatedApprovalRequestStatus.Rejected);
    expect(approval()?.status).toBe(ApprovalRequestStatus.Rejected);
    expect(issueGrant).not.toHaveBeenCalled();
    auditedWith(createAuditLog, { decision: DelegatedApprovalDecision.Rejected, decisionNotes: "Not now." });
  });

  test("accepts the record's permissions in whatever order and padding the system stores them", async () => {
    fetchDecision.mockResolvedValueOnce(
      decided(DelegatedApprovalDecision.Approved, { permissions: ["secret-folders:edit", "secrets:read,create"] })
    );
    const { consumer, row } = buildConsumer();

    await consumer.handle([makeEvent()]);

    expect(row()?.status).toBe(DelegatedApprovalRequestStatus.Approved);
  });

  test("fails for good when the approved permissions differ from the request, and closes the request", async () => {
    fetchDecision.mockResolvedValueOnce(
      decided(DelegatedApprovalDecision.Approved, {
        permissions: ["secrets: read, create, delete", "secret-folders: edit"]
      })
    );
    const { consumer, row, approval, issueGrant, createAuditLog, notify } = buildConsumer();

    const [result] = await consumer.handle([makeEvent()]);

    expect(result.status).toBe(EventResultStatus.Failed);
    expect(result.error).toContain("approved different permissions");
    expect(result.error).toContain("Requested: secret-folders: edit; secrets: create, read");
    expect(result.error).toContain("Approved in ServiceNow: secret-folders: edit; secrets: create, delete, read");
    expect(row()).toMatchObject({
      status: DelegatedApprovalRequestStatus.Failed,
      details: { statusReason: result.error, provider: SERVICENOW_RECORD }
    });
    expect(approval()?.status).toBe(ApprovalRequestStatus.Cancelled);
    expect(issueGrant).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    auditedWith(createAuditLog, { outcome: DelegatedApprovalDecisionOutcome.Failed, reason: result.error });
  });

  test("fails for good when the record belongs to another request", async () => {
    fetchDecision.mockResolvedValueOnce(decided(DelegatedApprovalDecision.Approved, { approvalRequestId: "other" }));
    const { consumer, row, approval } = buildConsumer();

    const [result] = await consumer.handle([makeEvent()]);

    expect(result.status).toBe(EventResultStatus.Failed);
    expect(row()?.status).toBe(DelegatedApprovalRequestStatus.Failed);
    expect(approval()?.status).toBe(ApprovalRequestStatus.Cancelled);
  });

  test("cancels a request whose requester was deleted without reading the decision", async () => {
    const { consumer, row, approval, issueGrant, createAuditLog } = buildConsumer({
      approvalRequest: { ...pendingApprovalRequest, requesterId: null }
    });

    const [result] = await consumer.handle([makeEvent()]);

    expect(result.status).toBe(EventResultStatus.Failed);
    expect(result.error).toContain("was deleted");
    expect(fetchDecision).not.toHaveBeenCalled();
    expect(row()).toMatchObject({
      status: DelegatedApprovalRequestStatus.Failed,
      details: { statusReason: result.error }
    });
    expect(approval()?.status).toBe(ApprovalRequestStatus.Cancelled);
    expect(issueGrant).not.toHaveBeenCalled();
    auditedWith(createAuditLog, { outcome: DelegatedApprovalDecisionOutcome.Failed, reason: result.error });
  });

  test("cancels a request whose requester left the project without reading the decision", async () => {
    const { consumer, row, approval, issueGrant } = buildConsumer({ isRequesterProjectMember: false });

    const [result] = await consumer.handle([makeEvent()]);

    expect(result.status).toBe(EventResultStatus.Failed);
    expect(result.error).toContain("no longer a member of this project");
    expect(fetchDecision).not.toHaveBeenCalled();
    expect(row()?.status).toBe(DelegatedApprovalRequestStatus.Failed);
    expect(approval()?.status).toBe(ApprovalRequestStatus.Cancelled);
    expect(issueGrant).not.toHaveBeenCalled();
  });

  test("retries while the system has not recorded a decision, telling the user why", async () => {
    fetchDecision.mockResolvedValueOnce({ status: "pending", reason: "ServiceNow has not recorded a decision yet." });
    const { consumer, row, approval, createAuditLog } = buildConsumer();

    const results = await consumer.handle([makeEvent()]);

    expect(results).toEqual([
      { id: "event-1", status: EventResultStatus.Retry, error: "ServiceNow has not recorded a decision yet." }
    ]);
    expect(row()).toMatchObject({
      status: DelegatedApprovalRequestStatus.WaitingApproval,
      details: {
        statusReason: `ServiceNow has not recorded a decision yet. ${DELEGATED_APPROVAL_DECISION_RETRY_HINT}`,
        provider: SERVICENOW_RECORD
      }
    });
    expect(approval()?.status).toBe(ApprovalRequestStatus.Pending);
    expect(row()?.decisionReadRequestedAt).toEqual(DECISION_READ_REQUESTED_AT);
    expect(createAuditLog).not.toHaveBeenCalled();
  });

  test("retries a transient read failure without touching the request", async () => {
    fetchDecision.mockRejectedValueOnce(new Error("ServiceNow could not be reached."));
    const { consumer, row, approval } = buildConsumer();

    const [result] = await consumer.handle([makeEvent()]);

    expect(result).toEqual({
      id: "event-1",
      status: EventResultStatus.Retry,
      error: "ServiceNow could not be reached."
    });
    expect(row()).toMatchObject({ status: DelegatedApprovalRequestStatus.WaitingApproval });
    expect(row()?.details.statusReason).toContain(DELEGATED_APPROVAL_DECISION_RETRY_HINT);
    expect(approval()?.status).toBe(ApprovalRequestStatus.Pending);
  });

  test("fails for good on an unrecoverable read error", async () => {
    fetchDecision.mockRejectedValueOnce(new UnrecoverableError("ServiceNow rejected the credentials."));
    const { consumer, row, approval } = buildConsumer();

    const [result] = await consumer.handle([makeEvent()]);

    expect(result).toEqual({
      id: "event-1",
      status: EventResultStatus.Failed,
      error: "ServiceNow rejected the credentials."
    });
    expect(row()).toMatchObject({
      status: DelegatedApprovalRequestStatus.Failed,
      details: { statusReason: "ServiceNow rejected the credentials." }
    });
    expect(approval()?.status).toBe(ApprovalRequestStatus.Cancelled);
  });

  test("fails for good without reading when the policy names an unsupported delegated approval system", async () => {
    const { consumer, row, approval, createAuditLog } = buildConsumer({
      policy: { ...delegatedPolicy, type: "jira" as DelegatedApprovalPolicyType }
    });

    const [result] = await consumer.handle([makeEvent()]);

    expect(result.status).toBe(EventResultStatus.Failed);
    expect(result.error).toBe("The delegated approval system 'jira' is not supported. Create the request again.");
    expect(fetchDecision).not.toHaveBeenCalled();
    expect(row()).toMatchObject({
      status: DelegatedApprovalRequestStatus.Failed,
      details: { statusReason: result.error }
    });
    expect(approval()?.status).toBe(ApprovalRequestStatus.Cancelled);
    auditedWith(createAuditLog, {
      outcome: DelegatedApprovalDecisionOutcome.Failed,
      reason: result.error,
      delegatedApprovalType: "the delegated approval system"
    });
  });

  test.each([
    ["the delegated approver was removed from the policy", { policy: null }],
    ["the connection is gone", { connection: null }],
    ["the connection belongs to another org", { connection: { id: "connection-1", orgId: "other-org" } }]
  ])("fails for good without reading when %s", async (_, overrides) => {
    const { consumer, row, approval } = buildConsumer(overrides);

    const [result] = await consumer.handle([makeEvent()]);

    expect(result.status).toBe(EventResultStatus.Failed);
    expect(fetchDecision).not.toHaveBeenCalled();
    expect(row()?.status).toBe(DelegatedApprovalRequestStatus.Failed);
    expect(approval()?.status).toBe(ApprovalRequestStatus.Cancelled);
  });

  test("records a decision that arrives after the request was cancelled, without granting", async () => {
    fetchDecision.mockResolvedValueOnce(decided(DelegatedApprovalDecision.Approved));
    const { consumer, row, approval, issueGrant, createAuditLog } = buildConsumer({
      approvalRequest: { ...pendingApprovalRequest, status: ApprovalRequestStatus.Cancelled }
    });

    const results = await consumer.handle([makeEvent()]);

    expect(results).toEqual([{ id: "event-1", status: EventResultStatus.Delivered }]);
    expect(row()?.status).toBe(DelegatedApprovalRequestStatus.Failed);
    expect(row()?.details.statusReason).toContain("after the request was cancelled");
    expect(approval()?.status).toBe(ApprovalRequestStatus.Cancelled);
    expect(issueGrant).not.toHaveBeenCalled();
    auditedWith(createAuditLog, { outcome: DelegatedApprovalDecisionOutcome.Failed });
  });

  test("expires a request whose decision arrives after its deadline", async () => {
    fetchDecision.mockResolvedValueOnce(decided(DelegatedApprovalDecision.Approved));
    const { consumer, row, approval, issueGrant } = buildConsumer({
      approvalRequest: { ...pendingApprovalRequest, expiresAt: new Date(Date.now() - 60_000) }
    });

    await consumer.handle([makeEvent()]);

    expect(row()?.status).toBe(DelegatedApprovalRequestStatus.Failed);
    expect(row()?.details.statusReason).toContain("expired");
    expect(approval()?.status).toBe(ApprovalRequestStatus.Expired);
    expect(issueGrant).not.toHaveBeenCalled();
  });

  test.each([
    ["is gone", null],
    ["was approved", { ...waitingDelegatedRequest, status: DelegatedApprovalRequestStatus.Approved }],
    ["was rejected", { ...waitingDelegatedRequest, status: DelegatedApprovalRequestStatus.Rejected }],
    ["failed", { ...waitingDelegatedRequest, status: DelegatedApprovalRequestStatus.Failed }],
    ["was never sent", { ...waitingDelegatedRequest, status: DelegatedApprovalRequestStatus.PendingDispatch }]
  ])("marks the event delivered without reading when the request %s", async (_, delegatedRequest) => {
    const { consumer } = buildConsumer({ delegatedRequest });

    const results = await consumer.handle([makeEvent()]);

    expect(results).toEqual([{ id: "event-1", status: EventResultStatus.Delivered }]);
    expect(fetchDecision).not.toHaveBeenCalled();
  });

  test("audits without a record number when the provider never reported one", async () => {
    fetchDecision.mockResolvedValueOnce(decided(DelegatedApprovalDecision.Approved));
    const { consumer, createAuditLog } = buildConsumer({
      delegatedRequest: { ...waitingDelegatedRequest, details: { statusReason: null } }
    });

    await consumer.handle([makeEvent()]);

    expect(createAuditLog).toHaveBeenCalledTimes(1);
    const [entry] = createAuditLog.mock.calls[0] as unknown as [{ event: { metadata: Record<string, unknown> } }];
    expect(entry.event.metadata).not.toHaveProperty("providerRecordNumber");
  });

  test("fails the event, not the request, when the callback names another record", async () => {
    const { consumer, row } = buildConsumer({
      delegatedRequest: { ...waitingDelegatedRequest, providerRequestId: "snow-2" }
    });

    const [result] = await consumer.handle([makeEvent()]);

    expect(result.status).toBe(EventResultStatus.Failed);
    expect(fetchDecision).not.toHaveBeenCalled();
    expect(row()?.status).toBe(DelegatedApprovalRequestStatus.WaitingApproval);
  });

  test("stops checking on the last attempt without closing a request that has no decision yet", async () => {
    fetchDecision.mockResolvedValueOnce({ status: "pending", reason: "ServiceNow has not recorded a decision yet." });
    const { consumer, row, approval, createAuditLog } = buildConsumer();

    const results = await consumer.handle([makeEvent({ isFinalAttempt: true })]);

    expect(results).toEqual([
      { id: "event-1", status: EventResultStatus.Failed, error: "ServiceNow has not recorded a decision yet." }
    ]);
    expect(row()).toMatchObject({
      status: DelegatedApprovalRequestStatus.WaitingApproval,
      details: {
        statusReason: `ServiceNow has not recorded a decision yet. ${DELEGATED_APPROVAL_DECISION_STOPPED_HINT}`
      }
    });
    expect(approval()?.status).toBe(ApprovalRequestStatus.Pending);
    expect(row()?.decisionReadRequestedAt).toBeNull();
    expect(createAuditLog).not.toHaveBeenCalled();
  });

  test("stops checking on the last attempt after a transient read failure, keeping the request open", async () => {
    fetchDecision.mockRejectedValueOnce(new Error("ServiceNow could not be reached."));
    const { consumer, row, approval } = buildConsumer();

    const [result] = await consumer.handle([makeEvent({ isFinalAttempt: true })]);

    expect(result).toEqual({
      id: "event-1",
      status: EventResultStatus.Failed,
      error: "ServiceNow could not be reached."
    });
    expect(row()?.status).toBe(DelegatedApprovalRequestStatus.WaitingApproval);
    expect(row()?.details.statusReason).toBe(
      `ServiceNow could not be reached. ${DELEGATED_APPROVAL_DECISION_STOPPED_HINT}`
    );
    expect(row()?.decisionReadRequestedAt).toBeNull();
    expect(approval()?.status).toBe(ApprovalRequestStatus.Pending);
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
      fetchDecision.mockResolvedValueOnce(decided(DelegatedApprovalDecision.Approved));
      const { consumer, row, approval, issueGrant, afterGrantIssued, createAuditLog } = buildConsumer();
      issueGrant.mockRejectedValueOnce(new Error("The grant could not be written."));

      const [result] = await consumer.handle([makeEvent({ isFinalAttempt })]);

      expect(result).toEqual({ id: "event-1", status, error: "The grant could not be written." });
      expect(afterGrantIssued).not.toHaveBeenCalled();
      expect(row()?.status).toBe(DelegatedApprovalRequestStatus.WaitingApproval);
      expect(row()?.details.statusReason).toBe(statusReason);
      expect(row()?.decisionReadRequestedAt).toEqual(isFinalAttempt ? null : DECISION_READ_REQUESTED_AT);
      expect(approval()?.status).toBe(ApprovalRequestStatus.Pending);
      expect(createAuditLog).not.toHaveBeenCalled();
    }
  );

  test("reads different requests together", async () => {
    const otherRequestId = "44444444-4444-4444-4444-444444444444";
    let releaseFirst: () => void = () => {};
    const firstHeld = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    fetchDecision.mockImplementation(async (input: { delegatedRequestId: string }) => {
      if (input.delegatedRequestId === DELEGATED_REQUEST_ID) await firstHeld;
      return { status: "pending", reason: "Not yet." };
    });

    const { consumer } = buildConsumer();
    const { data } = makeEvent();
    const pending = consumer.handle([
      makeEvent({ id: "event-1" }),
      makeEvent({ id: "event-2", data: { ...(data as Record<string, unknown>), delegatedRequestId: otherRequestId } })
    ]);

    try {
      await vi.waitFor(() => expect(fetchDecision).toHaveBeenCalledTimes(2));
    } finally {
      releaseFirst();
    }

    await expect(pending).resolves.toEqual([
      { id: "event-1", status: EventResultStatus.Retry, error: "Not yet." },
      { id: "event-2", status: EventResultStatus.Retry, error: "Not yet." }
    ]);
  });

  test("reads a second event for the same request only after the first settles", async () => {
    let releaseFirst: () => void = () => {};
    const firstHeld = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let firstSettledAt = 0;
    let secondStartedAt = 0;

    fetchDecision.mockImplementation(async () => {
      if (fetchDecision.mock.calls.length === 1) {
        await firstHeld;
        firstSettledAt = Date.now();
        throw new Error("ServiceNow did not respond.");
      }
      secondStartedAt = Date.now();
      return decided(DelegatedApprovalDecision.Approved);
    });

    const { consumer } = buildConsumer();
    const pending = consumer.handle([makeEvent({ id: "event-1" }), makeEvent({ id: "event-2" })]);

    try {
      await vi.waitFor(() => expect(fetchDecision).toHaveBeenCalledTimes(1));
      await new Promise((resolve) => {
        setTimeout(resolve, 30);
      });
      expect(fetchDecision).toHaveBeenCalledTimes(1);
    } finally {
      releaseFirst();
    }

    const results = await pending;

    expect(fetchDecision).toHaveBeenCalledTimes(2);
    expect(firstSettledAt).toBeGreaterThan(0);
    expect(secondStartedAt).toBeGreaterThanOrEqual(firstSettledAt);
    expect(results.map((result) => result.status)).toEqual([EventResultStatus.Retry, EventResultStatus.Delivered]);
  });

  test("fails an unreadable payload terminally", async () => {
    const { consumer } = buildConsumer();

    const [result] = await consumer.handle([makeEvent({ data: { delegatedRequestId: "not-a-uuid" } })]);

    expect(result.status).toBe(EventResultStatus.Failed);
    expect(result.error).toContain("Unreadable delegated approval callback payload");
    expect(fetchDecision).not.toHaveBeenCalled();
  });
});

// Why the read-back is an outbox consumer: a record whose decision is not stored yet is tried again
// later, instead of being dropped by a callback that answered 200 before anything was read.
describe("delegatedApprovalDecisionConsumer through the outbox", () => {
  const buildOutbox = (consumer: ReturnType<typeof buildConsumer>["consumer"]) => {
    const { eventEmitterService, eventDeliveryService, outboxEntryStore } = buildEvents({ consumers: [consumer] });
    return {
      service: {
        emit: eventEmitterService.emit.bind(eventEmitterService),
        drain: eventDeliveryService.drain.bind(eventDeliveryService)
      },
      rows: () => outboxEntryStore.all(),
      elapseBackoff: () => outboxEntryStore.elapseBackoff()
    };
  };

  test("retries a record without a decision and applies it on a later flush", async () => {
    fetchDecision
      .mockResolvedValueOnce({ status: "pending", reason: "Not yet." })
      .mockResolvedValueOnce(decided(DelegatedApprovalDecision.Approved));
    const built = buildConsumer();
    const { service, rows, elapseBackoff } = buildOutbox(built.consumer);
    const { data } = makeEvent();

    await service.emit([
      {
        id: EVENT_ID,
        type: DelegatedApprovalCallbackEvent.SecretsManagementAccessRequest,
        data: data as Record<string, unknown>
      }
    ]);
    await service.drain(built.consumer.name);

    expect(rows()[0]).toMatchObject({ status: EventOutboxStatus.Retry, attempts: 1, lastError: "Not yet." });
    expect(built.row()?.status).toBe(DelegatedApprovalRequestStatus.WaitingApproval);

    elapseBackoff();
    await service.drain(built.consumer.name);

    expect(rows()[0]).toMatchObject({ status: EventOutboxStatus.Delivered, attempts: 1 });
    expect(built.row()?.status).toBe(DelegatedApprovalRequestStatus.Approved);
    expect(fetchDecision).toHaveBeenCalledTimes(2);
  });

  test("leaves the request open and asks for the callback again once the outbox has used up its attempts", async () => {
    fetchDecision.mockResolvedValue({ status: "pending", reason: "Not yet." });
    const built = buildConsumer();
    const { service, rows, elapseBackoff } = buildOutbox(built.consumer);
    const { data } = makeEvent();

    await service.emit([
      {
        id: EVENT_ID,
        type: DelegatedApprovalCallbackEvent.SecretsManagementAccessRequest,
        data: data as Record<string, unknown>
      }
    ]);

    for (let attempt = 1; attempt < MAX_OUTBOX_ATTEMPTS; attempt += 1) {
      // eslint-disable-next-line no-await-in-loop -- one drain per attempt
      await service.drain(built.consumer.name);
      expect(rows()[0].status).toBe(EventOutboxStatus.Retry);
      expect(built.row()?.details.statusReason).toBe(`Not yet. ${DELEGATED_APPROVAL_DECISION_RETRY_HINT}`);
      elapseBackoff();
    }

    await service.drain(built.consumer.name);

    expect(fetchDecision).toHaveBeenCalledTimes(MAX_OUTBOX_ATTEMPTS);
    expect(rows()[0]).toMatchObject({ status: EventOutboxStatus.Failed, attempts: MAX_OUTBOX_ATTEMPTS });
    expect(built.row()).toMatchObject({
      status: DelegatedApprovalRequestStatus.WaitingApproval,
      details: { statusReason: `Not yet. ${DELEGATED_APPROVAL_DECISION_STOPPED_HINT}` }
    });
    expect(built.approval()?.status).toBe(ApprovalRequestStatus.Pending);
  });
});
