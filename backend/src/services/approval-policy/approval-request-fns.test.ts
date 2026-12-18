import { Knex } from "knex";
import { describe, expect, it, test, vi } from "vitest";

import { ApprovalPolicyType, ApprovalRequestApprovalDecision, ApproverType } from "./approval-policy-enums";
import {
  getApprovalRequestAuditLabel,
  getApprovalRequestSubjectMetadata,
  isActiveOrgMember,
  isEligibleStepApprover,
  upsertApprovalRequestStepDecision
} from "./approval-request-fns";

const TX = { isTx: true } as unknown as Knex;

describe("isEligibleStepApprover", () => {
  const step = {
    approvers: [
      { type: ApproverType.User, id: "user-1" },
      { type: ApproverType.Group, id: "group-1" }
    ]
  };

  test("matches a user listed directly on the step", () => {
    expect(isEligibleStepApprover(step, "user-1", new Set())).toBe(true);
  });

  test("matches a member of a group listed on the step", () => {
    expect(isEligibleStepApprover(step, "user-2", new Set(["group-1"]))).toBe(true);
  });

  test("rejects a user who is neither listed nor in a listed group", () => {
    expect(isEligibleStepApprover(step, "user-2", new Set(["group-2"]))).toBe(false);
    expect(isEligibleStepApprover({ approvers: [] }, "user-1", new Set(["group-1"]))).toBe(false);
  });
});

describe("upsertApprovalRequestStepDecision", () => {
  const buildDeps = (existing: { id: string } | null) => ({
    approvalRequestApprovalsDAL: {
      findOne: vi.fn().mockResolvedValue(existing),
      create: vi.fn((row: Record<string, unknown>) => Promise.resolve({ id: "approval-1", ...row })),
      updateById: vi.fn((id: string, row: Record<string, unknown>) => Promise.resolve({ id, ...row }))
    }
  });

  test("creates a decision row for a first review and threads the transaction", async () => {
    const deps = buildDeps(null);

    const result = await upsertApprovalRequestStepDecision(
      { stepId: "step-1", approverUserId: "user-1", decision: ApprovalRequestApprovalDecision.Approved, comment: "ok" },
      deps as unknown as Parameters<typeof upsertApprovalRequestStepDecision>[1],
      TX
    );

    expect(deps.approvalRequestApprovalsDAL.findOne).toHaveBeenCalledWith(
      { stepId: "step-1", approverUserId: "user-1" },
      TX
    );
    expect(deps.approvalRequestApprovalsDAL.create).toHaveBeenCalledWith(
      { stepId: "step-1", approverUserId: "user-1", decision: ApprovalRequestApprovalDecision.Approved, comment: "ok" },
      TX
    );
    expect(deps.approvalRequestApprovalsDAL.updateById).not.toHaveBeenCalled();
    expect(result).toMatchObject({ id: "approval-1", decision: ApprovalRequestApprovalDecision.Approved });
  });

  test("updates the existing row when the same user reviews the same step again", async () => {
    const deps = buildDeps({ id: "approval-7" });

    const result = await upsertApprovalRequestStepDecision(
      { stepId: "step-1", approverUserId: "user-1", decision: ApprovalRequestApprovalDecision.Rejected },
      deps as unknown as Parameters<typeof upsertApprovalRequestStepDecision>[1],
      TX
    );

    expect(deps.approvalRequestApprovalsDAL.create).not.toHaveBeenCalled();
    expect(deps.approvalRequestApprovalsDAL.updateById).toHaveBeenCalledWith(
      "approval-7",
      { decision: ApprovalRequestApprovalDecision.Rejected, comment: null },
      TX
    );
    expect(result).toMatchObject({ id: "approval-7", decision: ApprovalRequestApprovalDecision.Rejected });
  });
});

describe("getApprovalRequestSubjectMetadata", () => {
  test.each([ApprovalPolicyType.CertRevocation, ApprovalPolicyType.CertDeletion])(
    "names the certificate a %s request is about",
    (type) => {
      const metadata = getApprovalRequestSubjectMetadata({
        type,
        requestData: {
          version: 1,
          requestData: {
            certificateId: "cert-1",
            serialNumber: "4f1a9c2be07d",
            commonName: "web.example.com",
            profileId: "profile-1",
            profileName: "web-servers",
            applicationId: "app-1"
          }
        }
      });

      expect(metadata).toEqual({
        certificateId: "cert-1",
        certificateName: "web.example.com",
        commonName: "web.example.com",
        profileName: "web-servers"
      });
    }
  );

  test.each([
    ["its friendly name", { friendlyName: "payments api" }, "payments api"],
    ["its serial number when it has no friendly name", {}, "4f1a9c2be07d"]
  ])("names a deletion request's certificate with only SANs by %s", (_label, extra, certificateName) => {
    const metadata = getApprovalRequestSubjectMetadata({
      type: ApprovalPolicyType.CertDeletion,
      requestData: {
        version: 1,
        requestData: {
          certificateId: "cert-1",
          serialNumber: "4f1a9c2be07d",
          commonName: "",
          altNames: "api.example.com",
          profileId: "profile-1",
          profileName: "web-servers",
          applicationId: "app-1",
          ...extra
        }
      }
    });

    expect(metadata).toMatchObject({ certificateName, commonName: "" });
  });
});

describe("getApprovalRequestSubjectMetadata for a certificate request", () => {
  const certRequest = (requestData: object) => ({
    type: ApprovalPolicyType.CertRequest,
    requestData: {
      version: 1,
      requestData: {
        certificateRequestId: "cert-req-1",
        profileName: "web-servers",
        certificateRequest: { commonName: "a.example.com" },
        ...requestData
      }
    }
  });

  test("names the certificate whose renewal is being decided", () => {
    expect(getApprovalRequestSubjectMetadata(certRequest({ renewal: { certificateId: "cert-1" } }))).toEqual({
      certificateRequestId: "cert-req-1",
      certificateId: "cert-1",
      commonName: "a.example.com",
      profileName: "web-servers"
    });
  });

  test("names the certificate an EST or SCEP re-enrollment replaces", () => {
    expect(getApprovalRequestSubjectMetadata(certRequest({ renewalOfCertificateId: "cert-2" }))).toEqual({
      certificateRequestId: "cert-req-1",
      certificateId: "cert-2",
      commonName: "a.example.com",
      profileName: "web-servers"
    });
  });

  test("labels the certificate an EST or SCEP re-enrollment replaces", () => {
    expect(
      getApprovalRequestSubjectMetadata(
        certRequest({ renewalOfCertificateId: "cert-2", renewalOfCertificateName: "device.example.com" })
      )
    ).toEqual({
      certificateRequestId: "cert-req-1",
      certificateId: "cert-2",
      certificateName: "device.example.com",
      commonName: "a.example.com",
      profileName: "web-servers"
    });
  });

  test("labels the renewed certificate apart from the name the renewal requests", () => {
    expect(
      getApprovalRequestSubjectMetadata(
        certRequest({ renewal: { certificateId: "cert-1", certificateName: "old.example.com" } })
      )
    ).toEqual({
      certificateRequestId: "cert-req-1",
      certificateId: "cert-1",
      certificateName: "old.example.com",
      commonName: "a.example.com",
      profileName: "web-servers"
    });
  });

  test("names no certificate for a new issuance", () => {
    expect(getApprovalRequestSubjectMetadata(certRequest({}))).toEqual({
      certificateRequestId: "cert-req-1",
      commonName: "a.example.com",
      profileName: "web-servers"
    });
  });
});

describe("getApprovalRequestAuditLabel", () => {
  test("names the requester's email when the requester has one", () => {
    expect(
      getApprovalRequestAuditLabel(
        { id: "approval-1", requesterName: "Dana", requesterEmail: "dana@example.com" },
        { name: "renewals" }
      )
    ).toEqual({
      approvalRequestId: "approval-1",
      approvalPolicyName: "renewals",
      requesterName: "Dana",
      requesterEmail: "dana@example.com"
    });
  });

  test("leaves the email out for an automatic renewal and the policy name out once the policy is deleted", () => {
    const label = getApprovalRequestAuditLabel(
      { id: "approval-1", requesterName: "Automatic Renewal", requesterEmail: "" },
      null
    );
    expect(JSON.parse(JSON.stringify(label))).toEqual({
      approvalRequestId: "approval-1",
      requesterName: "Automatic Renewal"
    });
  });
});

describe("isActiveOrgMember", () => {
  const orgDALWith = ({ subOrgActive, rootActive }: { subOrgActive: boolean; rootActive: boolean | null }) =>
    ({
      findEffectiveOrgMembership: vi.fn(async ({ orgId }: { orgId: string }) => {
        if (orgId === "sub-org") return { isActive: subOrgActive };
        return rootActive === null ? null : { isActive: rootActive };
      }),
      findById: vi.fn(async (id: string) => (id === "sub-org" ? { id, rootOrgId: "root-org" } : { id, rootOrgId: id }))
    }) as unknown as Parameters<typeof isActiveOrgMember>[0];

  it("should accept an active member of a sub-org whose root membership is active", async () => {
    // Action
    const isActive = await isActiveOrgMember(orgDALWith({ subOrgActive: true, rootActive: true }), "user-1", "sub-org");

    // Assert
    expect(isActive).toBe(true);
  });

  it.each([
    ["a deactivated root membership", { subOrgActive: true, rootActive: false }],
    ["no root membership", { subOrgActive: true, rootActive: null }],
    ["a deactivated sub-org membership", { subOrgActive: false, rootActive: true }]
  ])("should refuse a sub-org member with %s", async (_, memberships) => {
    // Action
    const isActive = await isActiveOrgMember(orgDALWith(memberships), "user-1", "sub-org");

    // Assert
    expect(isActive).toBe(false);
  });
});
