import { AccessScope, ProjectMembershipRole } from "@app/db/schemas";
import { ReadFrom } from "@app/domains/lib/data-access";
import type {
  TGroupService,
  TMembershipService,
  TPrivilegeService
} from "@app/domains/platform/access-control/ce/module";
import {
  ApprovalNotificationEvent,
  ApprovalPolicyScope,
  ApprovalPolicyType,
  optOut,
  TApprovalPolicyView,
  TApprovalRequestView,
  TApprovalType
} from "@app/domains/platform/approvals/ce/module";
import {
  buildSecretAccessRequestEvent,
  SecretAccessRequestEvent
} from "@app/ee/services/access-approval-request/access-approval-request-events";
import { BadRequestError, NotFoundError } from "@app/lib/errors";

import { approverAccessFilterFactory } from "../approver-access-filter";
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

const REQUESTER_LEFT_PROJECT_MESSAGE =
  "The user who created this access request is no longer a member of this project, so access cannot be granted.";

const requireRequesterId = ({ requesterId }: TApprovalRequestView) => {
  if (!requesterId) {
    throw new NotFoundError({ message: "The user who created this access request no longer exists" });
  }
  return requesterId;
};

type TSecretAccessApprovalGlobalResourceDep = {
  membershipService: Pick<TMembershipService, "getMembersByActors" | "within">;
  groupService: Pick<TGroupService, "findGroupIdsByUserInOrg">;
  privilegeService: Pick<TPrivilegeService, "findUserIdsWithActivePrivilege" | "within">;
};

export type TSecretAccessApprovalGlobalResource = ReturnType<typeof secretAccessApprovalGlobalResourceFactory>;

export const secretAccessApprovalGlobalResourceFactory = ({
  membershipService,
  groupService,
  privilegeService
}: TSecretAccessApprovalGlobalResourceDep) =>
  ({
    type: ApprovalPolicyType.SecretAccess,
    scopes: [ApprovalPolicyScope.Project],

    policy: {
      match: async (reads, projectId, inputs) => {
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

      validate: (policy, requestData) =>
        validateSecretAccessConstraints(
          (policy.constraints as { constraints: TSecretAccessPolicyConstraints }).constraints,
          requestData as TSecretAccessRequestData
        )
    },

    approvers: {
      // Group approvers were never checked for a project membership when the policy was saved.
      filterActiveApprovers: approverAccessFilterFactory(
        { membershipService, groupService },
        ({ orgId, projectId }) => ({
          scope: { scope: AccessScope.Project, orgId, projectId },
          isApprovingRole: (role) => role !== ProjectMembershipRole.NoAccess,
          groupsNeedNoMembership: true,
          findOtherApprovingUserIds: (userIds, tx) =>
            tx
              ? privilegeService.within(tx).findUserIdsWithActivePrivilege({ projectId, userIds })
              : privilegeService.findUserIdsWithActivePrivilege({ projectId, userIds }, { readFrom: ReadFrom.Primary })
        })
      ),
      refusals: { noAccess: "You can't review this request because you no longer have access to its project." },
      selfApproval: {
        policySetting: {
          allows: getSecretAccessAllowedSelfApprovals,
          refusal: "Failed to review access approval request. Users are not authorized to review their own request."
        }
      }
    },

    decision: {
      assertRequestValid: optOut(
        "applyInTransaction refuses a requester who left the project, the only thing that can change"
      )
    },

    outcome: {
      kind: "grant",

      prepare: async (request) => {
        const data = getSecretAccessRequestData(request);
        return { attributes: data, expiresAt: getSecretAccessGrantWindow(data)?.endTime ?? null };
      },

      matches: (payload, inputs) =>
        hasSameAccessCriteria(
          SecretAccessPolicyRequestDataSchema.safeParse(payload).data ?? null,
          inputs as TSecretAccessPolicyInputs
        ),

      applyInTransaction: async (tx, { request, grant }) => {
        const requesterId = requireRequesterId(request);
        // Held until commit, so a concurrent removal either lands first (and we refuse) or waits and deletes the
        // privilege written below.
        if (
          !(await membershipService
            .within(tx)
            .lockUserProjectMemberships({ projectId: request.projectId, userId: requesterId }))
        ) {
          throw new BadRequestError({ message: REQUESTER_LEFT_PROJECT_MESSAGE });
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

      revokeInTransaction: optOut(
        "The access request service revokes these grants and deletes their privilege with them"
      )
    },

    requests: {
      requesterCanReject: true,
      managedElsewhere: {
        cancelMessage: "This is a secret access request. Manage it from the access requests instead.",
        revokeMessage: "This grant is for a secret access request. Revoke it from the access request instead."
      }
    },

    messages: {
      announceEachStep: true,

      // Approvers' notice is skipped on create; the access request service emits Requested itself.
      event: ({ event, request }) => {
        const type = SECRET_ACCESS_EVENTS[event];
        return type && request.policyId
          ? buildSecretAccessRequestEvent(type, { ...request, policyId: request.policyId })
          : null;
      }
    },

    features: {
      externalReview: { buildDetails: buildSecretAccessDispatchDetails },
      breakGlass: {
        isEligible: async ({ policy, bypassers, actor, userGroupIds }) =>
          isSecretAccessBreakGlassEligible({
            enforcementLevel: policy.enforcementLevel,
            allowedSelfApprovals: getSecretAccessAllowedSelfApprovals(policy),
            bypassers,
            actorUserId: actor.id,
            actorGroupIds: userGroupIds
          })
      }
    }
  }) satisfies TApprovalType;
