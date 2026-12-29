import { describe, expect, it, vi } from "vitest";

import { ApprovalPolicyScope, ApprovalPolicyType } from "@app/domains/platform/approvals/ce/module";
import {
  actorContext,
  actorOrg,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { NotFoundError } from "@app/lib/errors";

import { signerPolicyServiceFactory } from "./signer-policy-service";

const SIGNER = { id: "signer-1", name: "release-signer", projectId: "project-1", ownerOrgId: "org-1" };
const actor = actorContext({ principal: userPrincipal({ id: "user-1" }), org: actorOrg({ id: "org-1" }) });

const pendingRequest = (overrides: Record<string, unknown> = {}, requestData: Record<string, unknown> = {}) => ({
  id: "pending-1",
  policyId: "policy-1",
  scopeType: ApprovalPolicyScope.Signer,
  scopeId: SIGNER.id,
  requestData: {
    version: 1,
    requestData: { requestedSignings: 2, scope: { hostname: "build-01" }, ...requestData }
  },
  ...overrides
});

const build = ({ pending = [] as unknown[], storedRequest = null as unknown } = {}) => {
  const createRequestFromPolicy = vi.fn<(input: Record<string, unknown>) => Promise<unknown>>(async () => ({
    request: { id: "opened" },
    notifyApprovers: vi.fn()
  }));
  const withdrawRequest = vi.fn(async () => ({}));
  const listPendingRequests = vi.fn(async () => pending);
  const service = signerPolicyServiceFactory({
    signerDAL: { findByIdWithOwnerOrgId: vi.fn(async () => ({ ...SIGNER, approvalPolicyId: "policy-1" })) },
    signerPermissionService: {
      getSignerPermission: vi.fn(async () => ({ assert: () => undefined }))
    },
    approvalReads: {
      findPolicy: vi.fn(async () => ({
        id: "policy-1",
        constraints: { version: 1, constraints: { maxSignings: 5, maxWindowDuration: null } },
        steps: [{ name: null, requiredApprovals: 1, notifyApprovers: false, approvers: [] }]
      })),
      findRequest: vi.fn(async () => storedRequest),
      listPendingRequests
    },
    approvalRequestService: { createRequestFromPolicy },
    approvalGrantService: { withdrawRequest },
    userDAL: { findById: vi.fn(async () => ({ firstName: "Rae", lastName: "", email: "rae@example.com" })) }
  } as never);
  return { service, createRequestFromPolicy, withdrawRequest, listPendingRequests };
};

const requestToSign = (service: ReturnType<typeof build>["service"], hostname = "build-01") =>
  service.requestToSign({
    signerId: SIGNER.id,
    justification: "release",
    requestedSignings: 2,
    scope: { hostname },
    actor
  });

describe("signerPolicyService.requestToSign", () => {
  it("returns the requester's pending request for the same signer, scope and limits instead of opening another", async () => {
    const ctx = build({ pending: [pendingRequest()] });

    const request = await requestToSign(ctx.service);

    expect(request).toEqual(expect.objectContaining({ id: "pending-1" }));
    expect(ctx.createRequestFromPolicy).not.toHaveBeenCalled();
    expect(ctx.listPendingRequests).toHaveBeenCalledWith({
      type: ApprovalPolicyType.CertCodeSigning,
      projectId: SIGNER.projectId,
      requester: { id: "user-1", isMachineIdentity: false }
    });
  });

  it.each([
    ["for another scope", pendingRequest(), "build-02"],
    ["for another signing count", pendingRequest({}, { requestedSignings: 3 }), "build-01"],
    ["on another signer", pendingRequest({ scopeId: "signer-2" }), "build-01"],
    ["under another policy", pendingRequest({ policyId: "policy-2" }), "build-01"]
  ] as const)("opens a new request when the pending one is %s", async (_label, pending, hostname) => {
    const ctx = build({ pending: [pending] });

    const request = await requestToSign(ctx.service, hostname);

    expect(request).toEqual({ id: "opened" });
    const [[input]] = ctx.createRequestFromPolicy.mock.calls;
    expect([input.policy, input.requesterUserId, input.machineIdentityId]).toEqual([
      {
        id: "policy-1",
        type: ApprovalPolicyType.CertCodeSigning,
        scopeType: ApprovalPolicyScope.Signer,
        scopeId: SIGNER.id,
        steps: [{ name: null, requiredApprovals: 1, notifyApprovers: false, approvers: [] }]
      },
      "user-1",
      null
    ]);
  });

  it("refuses more signings than the policy allows before opening anything", async () => {
    const ctx = build();

    await expect(
      ctx.service.requestToSign({ signerId: SIGNER.id, justification: "release", requestedSignings: 6, actor })
    ).rejects.toThrow("Requested signatures (6) exceed the policy limit of 5.");
    expect(ctx.createRequestFromPolicy).not.toHaveBeenCalled();
  });
});

describe("signerPolicyService.revokeRequest", () => {
  it("answers not found for a request on another signer and withdraws nothing", async () => {
    const ctx = build({ storedRequest: { id: "request-1", scopeId: "signer-2" } });

    await expect(ctx.service.revokeRequest({ signerId: SIGNER.id, requestId: "request-1", actor })).rejects.toThrow(
      new NotFoundError({ message: "Request 'request-1' not found on this signer." })
    );
    expect(ctx.withdrawRequest).not.toHaveBeenCalled();
  });

  it("withdraws the signer's request as the user who revoked it", async () => {
    const ctx = build({ storedRequest: { id: "request-1", scopeId: SIGNER.id } });

    await ctx.service.revokeRequest({ signerId: SIGNER.id, requestId: "request-1", actor });

    expect(ctx.withdrawRequest).toHaveBeenCalledWith("request-1", {
      policyType: ApprovalPolicyType.CertCodeSigning,
      actorId: "user-1",
      revokedByUserId: "user-1"
    });
  });
});
