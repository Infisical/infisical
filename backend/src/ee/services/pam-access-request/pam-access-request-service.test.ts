import { describe, expect, test, vi } from "vitest";

import { PermissionDeniedError } from "@app/domains/lib/errors";
import { ApprovalPolicyScope, ApprovalPolicyType } from "@app/domains/platform/approvals/ce/module";
import {
  actorContext,
  actorOrg,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { NotFoundError } from "@app/lib/errors";

import { pamAccessRequestServiceFactory } from "./pam-access-request-service";

vi.mock("../pam/pam-permission", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../pam/pam-permission")>()),
  verifyProductMembership: vi.fn(async () => undefined)
}));

const PROJECT_ID = "project-1";
const TX = { executionPromise: Promise.resolve() } as never;

const arrange = ({ getRequestById = vi.fn() } = {}) => {
  const reapScope = vi.fn(async () => undefined);
  const followUp = vi.fn(async () => undefined);
  const reapSubject = vi.fn(async () => followUp);
  const within = vi.fn(() => ({ reapScope, reapSubject }));
  const approveRequest = vi.fn();
  const service = pamAccessRequestServiceFactory({
    approvalLifecycleService: { within },
    approvalRequestService: { getRequestById },
    approvalDecisionService: { approveRequest }
  } as unknown as Parameters<typeof pamAccessRequestServiceFactory>[0]);
  const actor = actorContext({ principal: userPrincipal({ id: "user-1" }), org: actorOrg({ id: "org-1" }) });
  return { service, actor, within, reapScope, reapSubject, followUp, approveRequest };
};

describe("pamAccessRequestService cleanup", () => {
  test("should reap the folder's policy and requests in the caller's transaction", async () => {
    // Setup
    const { service, within, reapScope } = arrange();

    // Action
    await service.cleanupFolderResources("folder-1", TX);

    // Assert
    expect(within).toHaveBeenCalledTimes(1);
    expect(reapScope).toHaveBeenCalledWith(ApprovalPolicyType.PamAccess, ApprovalPolicyScope.PamFolder, "folder-1");
  });

  test("should hand back the grant revocation follow-up for the caller to run after it commits", async () => {
    // Setup
    const { service, reapSubject, followUp } = arrange();

    // Action
    const sendGrantCancellations = await service.cleanupAccountResources(
      { accountId: "account-1", projectId: PROJECT_ID, actorId: "user-1" },
      TX
    );

    // Assert
    expect(reapSubject).toHaveBeenCalledWith(ApprovalPolicyType.PamAccess, {
      projectId: PROJECT_ID,
      inputs: { accountId: "account-1" },
      actorId: "user-1",
      reason: "Account deleted"
    });
    expect(followUp).not.toHaveBeenCalled();
    await sendGrantCancellations();
    expect(followUp).toHaveBeenCalledTimes(1);
  });
});

describe("pamAccessRequestService.breakGlassRequest", () => {
  test("should answer a request Approvals won't show the actor as not found", async () => {
    // Setup
    const getRequestById = vi.fn().mockRejectedValue(new PermissionDeniedError({ message: "Request not found" }));
    const { service, actor, approveRequest } = arrange({ getRequestById });

    // Action
    const result = service.breakGlassRequest({
      requestId: "request-1",
      projectId: PROJECT_ID,
      bypassReason: "Production is down",
      actor
    });

    // Assert
    await expect(result).rejects.toBeInstanceOf(NotFoundError);
    await expect(result).rejects.toThrow("Request not found");
    expect(approveRequest).not.toHaveBeenCalled();
  });

  test("should refuse break-glass on someone else's request", async () => {
    // Setup
    const getRequestById = vi.fn().mockResolvedValue({
      request: { id: "request-1", projectId: PROJECT_ID, type: ApprovalPolicyType.PamAccess, requesterId: "user-2" }
    });
    const { service, actor, approveRequest } = arrange({ getRequestById });

    // Action
    const result = service.breakGlassRequest({
      requestId: "request-1",
      projectId: PROJECT_ID,
      bypassReason: "Production is down",
      actor
    });

    // Assert
    await expect(result).rejects.toThrow("You can only break glass on your own access request");
    expect(approveRequest).not.toHaveBeenCalled();
  });
});
