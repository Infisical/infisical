import type { TActorContext } from "@app/domains/lib/actor-context";
import { ApproverType, TApprovalPolicyView } from "@app/domains/platform/approvals/ce/module";
import { NotFoundError } from "@app/lib/errors";

import { TSignerPolicyStepInput } from "./signer-types";

// Another org's signer answers the same 404 as a missing one, so a caller can't learn which IDs exist.
export const assertSignerInActorOrg = <T extends { ownerOrgId: string }>(
  signer: T | undefined,
  signerId: string,
  actor: TActorContext
): T => {
  if (!signer || signer.ownerOrgId !== actor.org.id) {
    throw new NotFoundError({ message: `Signer with ID '${signerId}' not found` });
  }
  return signer;
};

// notifyApprovers stays false, the column default every existing signer policy step has.
export const toSignerPolicySteps = (steps: TSignerPolicyStepInput[]): TApprovalPolicyView["steps"] =>
  [...steps]
    .sort((a, b) => a.stepNumber - b.stepNumber)
    .map((step) => ({
      name: step.name?.trim() || null,
      requiredApprovals: step.requiredApprovals,
      notifyApprovers: false,
      approvers: [
        ...step.approverUserIds.map((id) => ({ type: ApproverType.User, id })),
        ...(step.approverGroupIds ?? []).map((id) => ({ type: ApproverType.Group, id }))
      ]
    }));
