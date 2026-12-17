import { Knex } from "knex";

import { BadRequestError } from "@app/lib/errors";
import { groupBy } from "@app/lib/fn";
import { TApprovalPolicySecretEnvironmentDALFactory } from "@app/services/approval-policy/approval-policy-dal";
import { ApproverType } from "@app/services/approval-policy/approval-policy-enums";
import { approverKey, assertStepsCanComplete } from "@app/services/approval-policy/approval-policy-fns";
import { TProjectDALFactory } from "@app/services/project/project-dal";

type TApprovalPolicyMembershipVerifierFactoryDep = {
  projectDAL: Pick<TProjectDALFactory, "findEffectiveProjectSubjectsMembership">;
};

// Shared between access-approval-policy and secret-approval-policy services to verify that the users/groups
// referenced by a policy (approvers, bypassers) are actually members of the project the policy belongs to.
export const approvalPolicyMembershipVerifierFactory = ({
  projectDAL
}: TApprovalPolicyMembershipVerifierFactoryDep) => {
  const verifyProjectSubjectsMembership = async ({
    userIds,
    groupIds,
    orgId,
    projectId,
    tx
  }: {
    userIds: string[];
    groupIds: string[];
    orgId: string;
    projectId: string;
    tx?: Knex;
  }) => {
    const uniqueUserIds = [...new Set(userIds)];
    const uniqueGroupIds = [...new Set(groupIds)];
    if (uniqueUserIds.length === 0 && uniqueGroupIds.length === 0) {
      throw new BadRequestError({
        message: "At least one user or group must be provided for approval policy"
      });
    }
    const { effectiveUserIds, effectiveGroupIds } = await projectDAL.findEffectiveProjectSubjectsMembership({
      orgId,
      projectId,
      userIds: uniqueUserIds,
      groupIds: uniqueGroupIds,
      ...(tx ? { tx } : {})
    });
    const projectMemberUserIds = new Set(effectiveUserIds);
    const userIdsWithoutAccess = uniqueUserIds.filter((id) => !projectMemberUserIds.has(id));
    const projectGroupIds = new Set(effectiveGroupIds);
    const groupIdsNotInProject = uniqueGroupIds.filter((id) => !projectGroupIds.has(id));

    if (userIdsWithoutAccess.length) {
      throw new BadRequestError({
        message: `Some users are not members of the project: ${userIdsWithoutAccess.join(", ")}`
      });
    }

    if (groupIdsNotInProject.length) {
      throw new BadRequestError({
        message: `Some groups are not members of the project: ${groupIdsNotInProject.join(", ")}`
      });
    }
  };

  return { verifyProjectSubjectsMembership };
};

type TSecretAccessApprovalGlobalPolicyExistsDep = {
  approvalPolicySecretEnvironmentDAL: Pick<
    TApprovalPolicySecretEnvironmentDALFactory,
    "findPolicyByEnvIdsAndSecretPath"
  >;
};

export const secretAccessApprovalGlobalPolicyExists = async (
  { envIds, secretPath, excludePolicyId }: { envIds: string[]; secretPath: string; excludePolicyId?: string },
  { approvalPolicySecretEnvironmentDAL }: TSecretAccessApprovalGlobalPolicyExistsDep,
  tx?: Knex
) => {
  const policy = await approvalPolicySecretEnvironmentDAL.findPolicyByEnvIdsAndSecretPath(
    {
      envIds,
      secretPath,
      excludePolicyId
    },
    tx
  );
  return policy?.envId;
};

// Reads report `approvals` as the first step's requirement, so that step falls back to it when it has no
// approvalsRequired entry; otherwise a caller that only sets `approvals` would read back a different value.
export const buildSecretAccessPolicySteps = <T extends { type: ApproverType; id: string; sequence: number }>(
  approvers: T[],
  approvalsRequired?: { numberOfApprovals: number; stepNumber: number }[],
  approvals?: number
) => {
  const approvalsRequiredByStepNumber = groupBy(approvalsRequired || [], (i) => i.stepNumber);
  const approversBySequence = groupBy(approvers, (el) => el.sequence);
  const steps = Object.keys(approversBySequence)
    .map(Number)
    .sort((a, b) => a - b)
    .map((sequence, index) => {
      const seen = new Set<string>();
      const stepApprovers = approversBySequence[sequence].filter((approver) => {
        const key = approverKey(approver);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      const requiredApprovals =
        approvalsRequiredByStepNumber[sequence]?.[0]?.numberOfApprovals || (index === 0 ? approvals : undefined) || 1;

      return { requiredApprovals, approvers: stepApprovers };
    });
  assertStepsCanComplete(steps);
  return steps;
};
