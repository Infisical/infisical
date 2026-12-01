import { beforeEach, describe, expect, test, vi } from "vitest";

import { EventResultStatus, TEvent } from "@app/domains/platform/events/ce/module";
import { EventType } from "@app/ee/services/audit-log/audit-log-types";
import { ActorType } from "@app/lib/auth/actor-types";

import { secretChangeRequestAutoApprovalConsumerFactory } from "./secret-change-request-auto-approval-consumer";
import { SECRET_CHANGE_REQUEST_AUTO_APPROVAL_REQUESTED_EVENT } from "./secret-change-request-events";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));

const APPROVAL_REQUEST_ID = "33333333-3333-4333-8333-333333333333";
const AUDIT_METADATA = {
  secretApprovalRequestId: APPROVAL_REQUEST_ID,
  secretApprovalRequestSlug: "slug-1",
  isApproved: true,
  ruleId: "rule-1",
  ruleName: "Requester is Alice",
  linkedRecords: [],
  conditions: ["Requester is Alice"]
};
const RESULT = { projectId: "project-1", orgId: "org-1", isApproved: true, auditMetadata: AUDIT_METADATA };

const makeEvent = (overrides: Partial<TEvent> = {}): TEvent => ({
  specversion: "1.0",
  id: "event-1",
  source: "urn:infisical:secrets_management",
  type: SECRET_CHANGE_REQUEST_AUTO_APPROVAL_REQUESTED_EVENT,
  time: new Date().toISOString(),
  data: { approvalRequestId: APPROVAL_REQUEST_ID },
  isFinalAttempt: false,
  ...overrides
});

const buildConsumer = () => {
  const evaluateAutoApprovalInBackground = vi.fn().mockResolvedValue(RESULT);
  const createAuditLog = vi.fn().mockResolvedValue(undefined);
  const consumer = secretChangeRequestAutoApprovalConsumerFactory({
    secretChangeRequestService: { evaluateAutoApprovalInBackground },
    auditLogService: { createAuditLog }
  });
  return { consumer, evaluateAutoApprovalInBackground, createAuditLog };
};

describe("secretChangeRequestAutoApprovalConsumer", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test("subscribes only to the auto-approval request event", () => {
    const { consumer } = buildConsumer();
    expect(consumer.subscribesTo(SECRET_CHANGE_REQUEST_AUTO_APPROVAL_REQUESTED_EVENT)).toBe(true);
    expect(consumer.subscribesTo("secret-change.request.created")).toBe(false);
  });

  test("audits an approval as the platform and marks the event delivered", async () => {
    const { consumer, evaluateAutoApprovalInBackground, createAuditLog } = buildConsumer();

    await expect(consumer.handle([makeEvent()])).resolves.toEqual([
      { id: "event-1", status: EventResultStatus.Delivered }
    ]);

    expect(evaluateAutoApprovalInBackground).toHaveBeenCalledWith({ approvalRequestId: APPROVAL_REQUEST_ID });
    expect(createAuditLog).toHaveBeenCalledWith({
      actor: { type: ActorType.PLATFORM, metadata: {} },
      orgId: "org-1",
      projectId: "project-1",
      event: { type: EventType.SECRET_APPROVAL_REQUEST_AUTO_APPROVAL, metadata: AUDIT_METADATA }
    });
  });

  test("delivers without an audit log when no rule approved or there was nothing to check", async () => {
    const { consumer, evaluateAutoApprovalInBackground, createAuditLog } = buildConsumer();
    evaluateAutoApprovalInBackground
      .mockResolvedValueOnce({ ...RESULT, isApproved: false })
      .mockResolvedValueOnce(null);

    await expect(consumer.handle([makeEvent(), makeEvent({ id: "event-2" })])).resolves.toEqual([
      { id: "event-1", status: EventResultStatus.Delivered },
      { id: "event-2", status: EventResultStatus.Delivered }
    ]);
    expect(createAuditLog).not.toHaveBeenCalled();
  });

  test("retries an unexpected failure and gives up on the final attempt", async () => {
    const { consumer, evaluateAutoApprovalInBackground } = buildConsumer();
    evaluateAutoApprovalInBackground.mockRejectedValue(new Error("connection reset"));

    await expect(consumer.handle([makeEvent()])).resolves.toEqual([
      { id: "event-1", status: EventResultStatus.Retry, error: "connection reset" }
    ]);
    await expect(consumer.handle([makeEvent({ isFinalAttempt: true })])).resolves.toEqual([
      { id: "event-1", status: EventResultStatus.Failed, error: "connection reset" }
    ]);
  });

  test("keeps the approval when the audit log cannot be written", async () => {
    const { consumer, createAuditLog } = buildConsumer();
    createAuditLog.mockRejectedValue(new Error("clickhouse down"));

    await expect(consumer.handle([makeEvent()])).resolves.toEqual([
      { id: "event-1", status: EventResultStatus.Delivered }
    ]);
  });

  test("fails an event whose payload has no request id", async () => {
    const { consumer, evaluateAutoApprovalInBackground } = buildConsumer();

    const [result] = await consumer.handle([makeEvent({ data: {} })]);

    expect(result.status).toBe(EventResultStatus.Failed);
    expect(evaluateAutoApprovalInBackground).not.toHaveBeenCalled();
  });
});
