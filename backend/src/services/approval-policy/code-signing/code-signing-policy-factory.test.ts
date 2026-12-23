import { describe, expect, it, vi } from "vitest";

import { ApprovalNotificationEvent, PolicyManagementAction } from "@app/domains/platform/approvals/ce/module";
import { ProjectPermissionCodeSigningActions, ProjectPermissionSub } from "@app/domains/platform/projects/ce/module";
import { SmtpTemplates } from "@app/services/smtp/smtp-service";

import { codeSigningApprovalResourceFactory } from "./code-signing-policy-factory";

vi.mock("@app/lib/config/env", () => ({
  getConfig: () => ({ SITE_URL: "https://app.example.com" })
}));

describe("codeSigningApprovalResourceFactory.buildNotification", () => {
  const resource = codeSigningApprovalResourceFactory({
    projectPermissionService: { getProjectPermission: vi.fn() },
    licenseService: { getPlan: vi.fn() },
    orgDAL: { primaryNode: vi.fn() }
  } as never);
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
    projectPermissionService: { getProjectPermission: vi.fn() },
    licenseService: { getPlan: vi.fn() },
    orgDAL: { primaryNode: vi.fn() }
  } as never);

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
    projectPermissionService: { getProjectPermission: vi.fn() },
    licenseService: { getPlan: vi.fn() },
    orgDAL: { primaryNode: vi.fn() }
  } as never);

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
    projectPermissionService: { getProjectPermission: vi.fn() },
    licenseService: { getPlan: vi.fn() },
    orgDAL: { primaryNode: vi.fn() }
  } as never);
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

describe("codeSigningApprovalResourceFactory.assertCanManagePolicy", () => {
  const actor = { id: "user-1" } as never;
  const build = (isAdmin: boolean) =>
    codeSigningApprovalResourceFactory({
      projectPermissionService: {
        getProjectPermission: vi.fn().mockResolvedValue({ hasRole: () => isAdmin })
      } as never,
      licenseService: {} as never,
      membershipService: {} as never,
      orgDAL: {} as never
    });

  it("refuses deleting a signer's own policy and points to the signer", async () => {
    const managing = build(true).assertCanManagePolicy!({
      projectId: "project-1",
      scopeId: "signer-1",
      actor,
      action: PolicyManagementAction.Delete
    });

    await expect(managing).rejects.toThrow(
      "This approval policy belongs to a code signing signer and is removed with it. Delete the signer instead, or change its approvals from the signer."
    );
  });

  it.each([PolicyManagementAction.Read, PolicyManagementAction.Edit])(
    "lets a project admin %s a signer's own policy",
    async (action) => {
      await expect(
        build(true).assertCanManagePolicy!({ projectId: "project-1", scopeId: "signer-1", actor, action })
      ).resolves.toBeUndefined();
    }
  );

  it("lets a project admin delete a policy on the project", async () => {
    await expect(
      build(true).assertCanManagePolicy!({
        projectId: "project-1",
        scopeId: null,
        actor,
        action: PolicyManagementAction.Delete
      })
    ).resolves.toBeUndefined();
  });

  it("refuses a project member who is not an admin", async () => {
    await expect(
      build(false).assertCanManagePolicy!({
        projectId: "project-1",
        scopeId: null,
        actor,
        action: PolicyManagementAction.Read
      })
    ).rejects.toThrow("User has insufficient privileges");
  });
});

describe("codeSigningApprovalResourceFactory request rules", () => {
  const build = (permission: unknown = {}) =>
    codeSigningApprovalResourceFactory({
      projectPermissionService: { getProjectPermission: vi.fn().mockResolvedValue(permission) } as never,
      licenseService: {} as never,
      membershipService: {} as never,
      orgDAL: {} as never
    });
  const policy = (constraints: { maxWindowDuration?: string | null; maxSignings?: number | null }) =>
    ({ constraints: { version: 1, constraints } }) as never;

  it("refuses the requester approving their own signing request", () => {
    expect(build().selfApprovalMessage).toBe("You cannot approve your own signing request");
  });

  it("asks for permission to sign with code signers before a request is opened", async () => {
    const assert = vi.fn(() => {
      throw new Error("User has insufficient privileges");
    });

    const submitting = build({ assert }).assertCanSubmit!({ projectId: "project-1", actor: { id: "user-1" } as never });

    await expect(submitting).rejects.toThrow("User has insufficient privileges");
    expect(assert).toHaveBeenCalledWith({
      action: ProjectPermissionCodeSigningActions.Sign,
      subject: ProjectPermissionSub.CodeSigners
    });
  });

  it("matches only the active policy the request names", async () => {
    const reads = {
      listPolicies: vi.fn().mockResolvedValue([
        { id: "policy-1", isActive: false },
        { id: "policy-2", isActive: true }
      ])
    } as never;

    const [inactive, active, missing] = await Promise.all(
      ["policy-1", "policy-2", "policy-3"].map((approvalPolicyId) =>
        build().matchPolicy(reads, "project-1", { approvalPolicyId })
      )
    );

    expect([inactive, active?.id, missing]).toEqual([null, "policy-2", null]);
  });

  it("accepts a request inside the policy's window and signing caps", () => {
    expect(
      build().validateConstraints(policy({ maxWindowDuration: "2h", maxSignings: 5 }), {
        requestedWindowDuration: "1h",
        requestedSignings: 5
      })
    ).toEqual({ valid: true, errors: undefined });
  });

  it("refuses a request that asks for no window or count when the policy caps them", () => {
    expect(build().validateConstraints(policy({ maxWindowDuration: "2h", maxSignings: 5 }), {})).toEqual({
      valid: false,
      errors: [
        "This policy caps the signing window at 2h, so a request must ask for one",
        "This policy caps signatures per approval at 5, so a request must ask for a count"
      ]
    });
  });

  it("refuses a request over the policy's window and signing caps, naming each", () => {
    expect(
      build().validateConstraints(policy({ maxWindowDuration: "2h", maxSignings: 5 }), {
        requestedWindowDuration: "3h",
        requestedSignings: 6
      })
    ).toEqual({
      valid: false,
      errors: ["Requested window duration exceeds maximum of 2h", "Requested signings (6) exceeds maximum of 5"]
    });
  });

  it("accepts any window and count when the policy caps neither", () => {
    expect(
      build().validateConstraints(policy({ maxWindowDuration: null, maxSignings: null }), {
        requestedWindowDuration: "30d",
        requestedSignings: 1000
      }).valid
    ).toBe(true);
  });
});
