import { ReadFrom } from "@app/domains/lib/data-access";
import { RuleViolationError } from "@app/domains/lib/errors";
import { ApprovalPolicyScope, ApprovalPolicyType, TApprovalType } from "@app/domains/platform/approvals/ce/module";
import { PlanFeature, TLicenseService } from "@app/domains/platform/license/ce/module";
import { getResourceLimits, ResourceLimit } from "@app/lib/resource-limits";
import { certManagerProjectIdsInOrgTree } from "@app/services/cert-manager-instance/cert-manager-resource-limit-fns";
import { TOrgDALFactory } from "@app/services/org/org-dal";

import { PKI_APPROVAL_POLICY_TYPES } from "../approval-policy-enums";
import { approverKey, TApproverEntry } from "../approval-policy-fns";
import { TApprovingPeople } from "./application-approver-checks";

export type TCertificateActionPolicyType = ApprovalPolicyType.CertRevocation | ApprovalPolicyType.CertDeletion;

export const isCertificateActionPolicyType = (type: string): type is TCertificateActionPolicyType =>
  type === ApprovalPolicyType.CertRevocation || type === ApprovalPolicyType.CertDeletion;

export const CERTIFICATE_ACTIONS: Record<
  TCertificateActionPolicyType,
  { label: string; noun: string; verb: string; gerund: string }
> = {
  [ApprovalPolicyType.CertRevocation]: { label: "Revocation", noun: "revocation", verb: "revoke", gerund: "revoking" },
  [ApprovalPolicyType.CertDeletion]: { label: "Deletion", noun: "deletion", verb: "delete", gerund: "deleting" }
};

export const findPeopleWhoCanApprove = (approvers: TApproverEntry[], people: TApprovingPeople) =>
  new Set(approvers.flatMap((approver) => [...(people.get(approverKey(approver)) ?? [])]));

export type TCertificateActionRequestStep = {
  stepNumber: number;
  requiredApprovals: number;
  approvers: TApproverEntry[];
  approvals: { approverUserId: string }[];
};

// A rejection ends a request, so every vote on the step in progress is an approval, and each person votes once. The
// step can still pass while the people who can approve and haven't voted cover the approvals it still needs, and a
// later step while it has as many people who can approve as it requires.
export const isCertificateActionRequestUndecidable = (
  { currentStep, steps }: { currentStep: number; steps: TCertificateActionRequestStep[] },
  people: TApprovingPeople
) =>
  steps.some((step) => {
    if (step.stepNumber < currentStep) return false;
    const canApprove = findPeopleWhoCanApprove(step.approvers, people);
    if (step.stepNumber > currentStep) return canApprove.size < step.requiredApprovals;

    const voted = new Set(step.approvals.map((approval) => approval.approverUserId));
    const yetToVote = [...canApprove].filter((userId) => !voted.has(userId)).length;
    return yetToVote < step.requiredApprovals - voted.size;
  });

// Certificate issuance, revocation and deletion only: code signing follows pkiCodeSigning and PAM has its own product
// entitlement.
export const buildCertificateApprovalPlanGate =
  (licenseService: Pick<TLicenseService, "getPlan">): NonNullable<TApprovalType["beforeCreatePolicy"]> =>
  async ({ actor }) => {
    const plan = await licenseService.getPlan(actor.orgId);
    if (!plan.has(PlanFeature.PkiApprovals)) {
      throw new RuleViolationError({
        message:
          "Failed to create certificate approval policy due to plan restriction. Upgrade plan to use certificate approvals."
      });
    }
  };

type TPkiPolicyCapDeps = {
  licenseService: Pick<TLicenseService, "getPlan">;
  orgDAL: Pick<TOrgDALFactory, "primaryNode">;
};

export const buildPkiApprovalPolicyCap =
  ({ licenseService, orgDAL }: TPkiPolicyCapDeps): NonNullable<TApprovalType["assertWithinPolicyLimit"]> =>
  async ({ actor, reads }) => {
    const resourceLimits = await getResourceLimits(licenseService, actor.orgId);
    if (resourceLimits.max(ResourceLimit.PkiApprovalPoliciesPerOrg) === null) return;

    const projects = (await certManagerProjectIdsInOrgTree(orgDAL.primaryNode(), actor.orgId)) as { id: string }[];
    const used = await reads.countPolicies(
      {
        types: PKI_APPROVAL_POLICY_TYPES,
        projectIds: projects.map((project) => project.id),
        excludeScopeType: ApprovalPolicyScope.Signer
      },
      { readFrom: ReadFrom.Primary }
    );
    resourceLimits.assertWithin({
      limit: ResourceLimit.PkiApprovalPoliciesPerOrg,
      used,
      describe: (max) =>
        `Your organization already has the maximum of ${max} certificate approval policies. Delete policies you no longer use before creating another.`
    });
  };
