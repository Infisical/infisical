import { describe, expect, test, vi } from "vitest";

import { ApprovalPolicyType } from "@app/domains/platform/approvals/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";

import { buildDelegatedApprovalLegacyPorts } from "./delegated-approval-legacy-ports";

const buildPorts = () => {
  const createAuditLog = vi.fn().mockResolvedValue(undefined);
  const notifyDelegatedDecision = vi.fn().mockResolvedValue(undefined);
  const ports = buildDelegatedApprovalLegacyPorts({
    auditLogService: { createAuditLog },
    secretAccessApprovalRequestService: { notifyDelegatedDecision }
  });
  return { ports, createAuditLog, notifyDelegatedDecision };
};

describe("buildDelegatedApprovalLegacyPorts", () => {
  test("should send a secret access decision to the access request webhook", async () => {
    const { ports, notifyDelegatedDecision } = buildPorts();

    await ports.decisionNotifiers[ApprovalPolicyType.SecretAccess]({ approvalRequestId: "req-1" } as never);

    expect(notifyDelegatedDecision).toHaveBeenCalledWith({ requestId: "req-1" });
  });

  test("should audit a delegated decision as the platform, not a user", async () => {
    const { ports, createAuditLog } = buildPorts();
    const event = { type: "access-approval-request-delegated-decision", metadata: {} };

    await ports.recordPlatformAuditLog({ orgId: "org-1", projectId: "project-1", event } as never);

    expect(createAuditLog).toHaveBeenCalledWith({
      actor: { type: ActorType.PLATFORM, metadata: {} },
      orgId: "org-1",
      projectId: "project-1",
      event
    });
  });
});
