import { describe, expect, it, vi } from "vitest";

import { SmtpTemplates } from "@app/services/smtp/smtp-service";

import { ApprovalNotificationEvent } from "../approval-policy-enums";
import { codeSigningApprovalResourceFactory } from "./code-signing-policy-factory";

vi.mock("@app/lib/config/env", () => ({
  getConfig: () => ({ SITE_URL: "https://app.example.com" })
}));

describe("codeSigningApprovalResourceFactory.buildNotification", () => {
  const resource = codeSigningApprovalResourceFactory({
    approvalPolicyDAL: { findByProjectId: vi.fn() },
    approvalRequestGrantsDAL: { find: vi.fn(), create: vi.fn() }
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
