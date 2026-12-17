import { ApprovalPolicyType, TApprovalPolicyView, TApprovalType } from "@app/domains/platform/approvals/ce/module";
import { BadRequestError, NotFoundError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";
import { TAdditionalPrivilegeDALFactory } from "@app/services/additional-privilege/additional-privilege-dal";
import { TMembershipDALFactory } from "@app/services/membership/membership-dal";

import { TApprovalPolicySecretEnvironmentDALFactory } from "../approval-policy-dal";
import {
  createSecretAccessPrivilege,
  getSecretAccessAllowedSelfApprovals,
  getSecretAccessGrantWindow,
  getSecretAccessRequestData,
  hasSameAccessCriteria,
  isSecretAccessBreakGlassEligible,
  resolveSecretAccessPolicyForPath,
  validateSecretAccessConstraints
} from "./secret-access-policy-fns";
import { SecretAccessPolicyRequestDataSchema } from "./secret-access-policy-schemas";
import {
  TSecretAccessPolicyConstraints,
  TSecretAccessPolicyInputs,
  TSecretAccessRequestData
} from "./secret-access-policy-types";

type TSecretAccessApprovalGlobalResourceDep = {
  approvalPolicySecretEnvironmentDAL: Pick<TApprovalPolicySecretEnvironmentDALFactory, "find">;
  additionalPrivilegeDAL: Pick<TAdditionalPrivilegeDALFactory, "create" | "findOne">;
  membershipDAL: Pick<TMembershipDALFactory, "isUserProjectMember" | "lockUserProjectMemberships" | "transaction">;
};

export type TSecretAccessApprovalGlobalResource = ReturnType<typeof secretAccessApprovalGlobalResourceFactory>;

export const secretAccessApprovalGlobalResourceFactory = ({
  approvalPolicySecretEnvironmentDAL,
  additionalPrivilegeDAL,
  membershipDAL
}: TSecretAccessApprovalGlobalResourceDep) =>
  ({
    type: ApprovalPolicyType.SecretAccess,

    cancelRefusedMessage: "This is a secret access request. Manage it from the access requests instead.",
    revokeRefusedMessage: "This grant is for a secret access request. Revoke it from the access request instead.",

    allowsSelfRejection: true,

    matchPolicy: async (reads, projectId, inputs) => {
      const { envId, secretPath } = inputs as TSecretAccessPolicyInputs;
      const policies = await reads.listPolicies({ type: ApprovalPolicyType.SecretAccess, projectId });
      if (!policies.length) return null;

      const policiesById = new Map(policies.map((policy) => [policy.id, policy]));
      const environments = await approvalPolicySecretEnvironmentDAL.find({
        envId,
        $in: { policyId: [...policiesById.keys()] }
      });
      const candidates = environments.flatMap((environment) => {
        const policy = policiesById.get(environment.policyId);
        return policy ? [{ ...policy, secretPath: environment.secretPath }] : [];
      });

      const match = resolveSecretAccessPolicyForPath(candidates, secretPath);
      return match ? (policiesById.get(match.id) as TApprovalPolicyView) : null;
    },

    canAccess: async (reads, projectId, actorId, inputs) => {
      const grants = await reads.listActiveGrants({
        type: ApprovalPolicyType.SecretAccess,
        projectId,
        grantee: { id: actorId, isMachineIdentity: false }
      });

      const now = new Date();

      return (
        grants.find(
          (grant) =>
            (!grant.expiresAt || new Date(grant.expiresAt) > now) &&
            hasSameAccessCriteria(
              SecretAccessPolicyRequestDataSchema.safeParse(grant.attributes).data ?? null,
              inputs as TSecretAccessPolicyInputs
            )
        ) ?? null
      );
    },

    validateConstraints: (policy, requestData) =>
      validateSecretAccessConstraints(
        (policy.constraints as { constraints: TSecretAccessPolicyConstraints }).constraints,
        requestData as TSecretAccessRequestData
      ),

    prepareGrant: async (request) => {
      const { requesterId } = request;
      if (!requesterId) {
        throw new NotFoundError({ message: "The user who created this access request no longer exists" });
      }

      if (!(await membershipDAL.isUserProjectMember({ projectId: request.projectId, userId: requesterId }))) {
        throw new BadRequestError({
          message:
            "The user who created this access request is no longer a member of this project, so access cannot be granted."
        });
      }

      const data = getSecretAccessRequestData(request);
      return { attributes: data, expiresAt: getSecretAccessGrantWindow(data)?.endTime ?? null };
    },

    afterGrantIssued: async ({ request, grant }) => {
      const { requesterId } = request;
      try {
        if (!requesterId) {
          logger.warn(
            { requestId: request.id, grantId: grant.id },
            "Secret access grant issued for a deleted requester; no privilege written"
          );
          return;
        }

        await membershipDAL.transaction(async (tx) => {
          // Same membership rows removal locks, held across the privilege insert, so a removal racing this
          // can't leave a privilege behind that takes effect if the user is added back.
          if (
            !(await membershipDAL.lockUserProjectMemberships({ projectId: request.projectId, userId: requesterId }, tx))
          ) {
            logger.warn(
              { requestId: request.id, grantId: grant.id, projectId: request.projectId, userId: requesterId },
              "Secret access requester is no longer a project member; no privilege written for the grant"
            );
            return;
          }

          if (await additionalPrivilegeDAL.findOne({ grantId: grant.id }, tx)) return;

          await createSecretAccessPrivilege(
            {
              projectId: request.projectId,
              granteeUserId: requesterId,
              grantId: grant.id,
              data: getSecretAccessRequestData(request),
              grantedAt: grant.createdAt ?? new Date(),
              expiresAt: grant.expiresAt
            },
            { additionalPrivilegeDAL },
            tx
          );
        });
      } catch (error) {
        logger.error(
          error,
          `Failed to write the privilege for secret access grant [grantId=${grant.id}] [requestId=${request.id}]`
        );
      }
    },

    isBreakGlassEligible: async ({ policy, bypassers, actor, userGroupIds }) =>
      isSecretAccessBreakGlassEligible({
        enforcementLevel: policy.enforcementLevel,
        allowedSelfApprovals: getSecretAccessAllowedSelfApprovals(policy),
        bypassers,
        actorUserId: actor.id,
        actorGroupIds: userGroupIds
      })
  }) satisfies TApprovalType;
