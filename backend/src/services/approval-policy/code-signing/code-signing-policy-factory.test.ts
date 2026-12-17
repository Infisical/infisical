import { describe, expect, it, vi } from "vitest";

import { SmtpTemplates } from "@app/services/smtp/smtp-service";

import { ApprovalNotificationEvent } from "../approval-policy-enums";
import { codeSigningApprovalResourceFactory } from "./code-signing-policy-factory";

vi.mock("@app/lib/config/env", () => ({
  getConfig: () => ({ SITE_URL: "https://app.example.com" })
}));

describe("codeSigningApprovalResourceFactory.buildNotification", () => {
  const resource = codeSigningApprovalResourceFactory({
    projectPermissionService: { getProjectPermission: vi.fn() }
  });
  const request = {
    id: "approval-1",
    type: "cert-code-signing",
    organizationId: "org-1",
    requestData: { requestData: { signerName: "release-signer" } }
  } as never;

  it("tells the requester who approved their signing request, naming the signer", async () => {
    const notification = await resource.buildNotification!({
      event: ApprovalNotificationEvent.Approved,
      request,
      decidedBy: "Alice Approver",
      comment: "Go ahead"
    });

    expect(notification?.inApp).toMatchObject({
      title: "Code Signing Request Approved",
      body: "**Alice Approver** approved your request to sign with 'release\\-signer'. Comment: \"Go ahead\"",
      link: "https://app.example.com/organizations/org-1/cert-manager/approvals/approval-1?policyType=cert-code-signing&from=root-requests"
    });
    expect(notification?.email).toMatchObject({
      subjectLine: "Code Signing Request Approved",
      template: SmtpTemplates.PkiApprovalRequestDecided,
      substitutions: {
        requestType: "code signing request",
        requestDescription: "request to sign with 'release-signer'"
      }
    });
  });

  it("tells the requester their signing request was rejected", async () => {
    const notification = await resource.buildNotification!({ event: ApprovalNotificationEvent.Rejected, request });

    expect(notification?.inApp?.body).toBe("Your request to sign with 'release\\-signer' was rejected.");
  });
});

describe("codeSigningApprovalResourceFactory.prepareGrant", () => {
  const resource = codeSigningApprovalResourceFactory({
    projectPermissionService: { getProjectPermission: vi.fn() }
  });

  it("grants the requested signer for the requested window and signing count", async () => {
    const before = Date.now();
    const spec = await resource.prepareGrant!(
      {
        id: "approval-1",
        requestData: {
          version: 1,
          requestData: {
            signerId: "signer-1",
            signerName: "release-signer",
            requestedWindowDuration: "1h",
            requestedSignings: 3
          }
        }
      } as never,
      null
    );

    expect(spec?.attributes).toMatchObject({ signerId: "signer-1", signerName: "release-signer", maxSignings: 3 });
    expect(spec?.expiresAt?.getTime()).toBeGreaterThanOrEqual(before + 60 * 60 * 1000);
  });
});

describe("codeSigningApprovalResourceFactory.canAccess", () => {
  const resource = codeSigningApprovalResourceFactory({
    projectPermissionService: { getProjectPermission: vi.fn() }
  });

  it("finds an active grant for the signer among the actor's user and machine identity grants", async () => {
    const grant = { id: "grant-1", attributes: { signerId: "signer-1" }, expiresAt: null };
    const reads = {
      listPolicies: vi.fn(),
      findPolicy: vi.fn(),
      listPendingRequests: vi.fn(),
      listActiveGrants: vi.fn(async ({ grantee }: { grantee: { isMachineIdentity: boolean } }) =>
        grantee.isMachineIdentity ? [grant] : [{ id: "grant-2", attributes: { signerId: "other" }, expiresAt: null }]
      )
    };

    await expect(
      resource.canAccess!(reads as never, "project-1", "actor-1", { signerId: "signer-1", approvalPolicyId: "p" })
    ).resolves.toBe(grant);
    expect(reads.listActiveGrants).toHaveBeenCalledWith({
      type: "cert-code-signing",
      projectId: "project-1",
      grantee: { id: "actor-1", isMachineIdentity: false }
    });
  });
});

describe("codeSigningApprovalResourceFactory.assertCanWithdraw", () => {
  const resource = codeSigningApprovalResourceFactory({
    projectPermissionService: { getProjectPermission: vi.fn() }
  });
  const now = new Date("2026-06-01T00:00:00Z");

  it("allows withdrawing a pending request or an approved one with access left", () => {
    expect(() =>
      resource.assertCanWithdraw!({ request: { id: "r", status: "pending" } as never, activeGrants: [], now })
    ).not.toThrow();
    expect(() =>
      resource.assertCanWithdraw!({
        request: { id: "r", status: "approved" } as never,
        activeGrants: [{ status: "active", expiresAt: new Date("2026-06-02T00:00:00Z") }] as never,
        now
      })
    ).not.toThrow();
  });

  it("refuses an approved request whose access already ended", () => {
    expect(() =>
      resource.assertCanWithdraw!({
        request: { id: "r-1", status: "approved" } as never,
        activeGrants: [{ status: "active", expiresAt: new Date("2026-05-01T00:00:00Z") }] as never,
        now
      })
    ).toThrow(
      "Request 'r-1' has no signing access left to revoke. Its access already expired, was revoked, or was never approved."
    );
  });
});
