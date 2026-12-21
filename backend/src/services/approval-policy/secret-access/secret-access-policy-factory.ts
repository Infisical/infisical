import type { TMembershipService, TPrivilegeService } from "@app/domains/platform/access-control/ce/module";
import {
  ApprovalNotificationEvent,
  ApprovalPolicyType,
  TApprovalPolicyView,
  TApprovalType
} from "@app/domains/platform/approvals/ce/module";
import {
  buildSecretAccessRequestEvent,
  SecretAccessRequestEvent
} from "@app/ee/services/access-approval-request/access-approval-request-events";
import { BadRequestError, NotFoundError } from "@app/lib/errors";
import { TMembershipDALFactory } from "@app/services/membership/membership-dal";

import { buildSecretAccessDispatchDetails } from "./secret-access-delegated-dispatch";
import {
  buildSecretAccessGrantPrivilege,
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

const SECRET_ACCESS_EVENTS: Partial<Record<string, SecretAccessRequestEvent>> = {
  [ApprovalNotificationEvent.Requested]: SecretAccessRequestEvent.Requested,
  [ApprovalNotificationEvent.Approved]: SecretAccessRequestEvent.Approved,
  [ApprovalNotificationEvent.Rejected]: SecretAccessRequestEvent.Denied,
  [ApprovalNotificationEvent.Bypassed]: SecretAccessRequestEvent.Bypassed
};

type TSecretAccessApprovalGlobalResourceDep = {
  membershipDAL: Pick<TMembershipDALFactory, "isUserProjectMember">;
  membershipService: Pick<TMembershipService, "within">;
  privilegeService: Pick<TPrivilegeService, "within">;
};

export type TSecretAccessApprovalGlobalResource = ReturnType<typeof secretAccessApprovalGlobalResourceFactory>;

export const secretAccessApprovalGlobalResourceFactory = ({
  membershipDAL,
  membershipService,
  privilegeService
}: TSecretAccessApprovalGlobalResourceDep) =>
  ({
    type: ApprovalPolicyType.SecretAccess,

    cancelRefusedMessage: "This is a secret access request. Manage it from the access requests instead.",
    revokeRefusedMessage: "This grant is for a secret access request. Revoke it from the access request instead.",

    announcesEachStep: true,

    // The request is created with its approvers' notice skipped, and the access request service emits Requested for it.
    buildEvent: ({ event, request }) => {
      const type = SECRET_ACCESS_EVENTS[event];
      return type && request.policyId
        ? buildSecretAccessRequestEvent(type, { ...request, policyId: request.policyId })
        : null;
    },

    allowsSelfRejection: true,

    matchPolicy: async (reads, projectId, inputs) => {
      const { envId, secretPath } = inputs as TSecretAccessPolicyInputs;
      const policies = await reads.listPolicies({ type: ApprovalPolicyType.SecretAccess, projectId });
      if (!policies.length) return null;

      const policiesById = new Map(policies.map((policy) => [policy.id, policy]));
      const environments = await reads.listSecretEnvironments({ envId, policyIds: [...policiesById.keys()] });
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

    buildDelegatedDispatchDetails: buildSecretAccessDispatchDetails,

    onGrantIssuedWithin: async (tx, { request, grant }) => {
      const { requesterId } = request;
      if (!requesterId) {
        throw new NotFoundError({ message: "The user who created this access request no longer exists" });
      }

      // The rows a removal locks, held until the approval commits: a removal running now either commits first and is
      // refused here, or waits and deletes the privilege written below.
      if (
        !(await membershipService
          .within(tx)
          .lockUserProjectMemberships({ projectId: request.projectId, userId: requesterId }))
      ) {
        throw new BadRequestError({
          message:
            "The user who created this access request is no longer a member of this project, so access cannot be granted."
        });
      }

      await privilegeService.within(tx).createGrantPrivilege(
        buildSecretAccessGrantPrivilege({
          projectId: request.projectId,
          granteeUserId: requesterId,
          grantId: grant.id,
          data: getSecretAccessRequestData(request),
          grantedAt: grant.createdAt ?? new Date(),
          expiresAt: grant.expiresAt
        })
      );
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
