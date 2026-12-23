import { ResourceType } from "@app/db/schemas";
import { ProjectMembershipRole, RESOURCE_SCOPE, ResourceMembershipRole } from "@app/db/schemas/models";
import { PermissionDeniedError } from "@app/domains/lib/errors";
import {
  ApprovalNotificationEvent,
  isApprovalDecisionEvent,
  ApprovalPolicyScope,
  ApprovalPolicyType,
  PolicyManagementAction,
  TApprovalType
} from "@app/domains/platform/approvals/ce/module";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  ProjectPermissionCodeSigningActions,
  ProjectPermissionSub,
  TProjectPermissionService
} from "@app/domains/platform/projects/ce/module";
import { BadRequestError } from "@app/lib/errors";
import { ms } from "@app/lib/ms";
import { TOrgDALFactory } from "@app/services/org/org-dal";
import { isSignerRequestRevocable } from "@app/services/signer/signer-request-fns";

import {
  approverMembershipCheckFactory,
  TApproverMembershipCheckDep
} from "../pki-approvers/approver-membership-check";
import { buildPkiApprovalPolicyCap } from "../pki-approvers/certificate-action-policy-fns";
import {
  buildPkiDecisionNotification,
  buildPkiReviewRequestedNotification,
  buildPkiReviewTelemetryEvent
} from "../pki-approvers/pki-decision-notification";
import { normalizeCodeSigningScope } from "./code-signing-policy-fns";
import {
  TCodeSigningGrantAttributes,
  TCodeSigningPolicy,
  TCodeSigningPolicyInputs,
  TCodeSigningRequestData
} from "./code-signing-policy-types";

type TCodeSigningApprovalResourceDep = TApproverMembershipCheckDep & {
  projectPermissionService: Pick<TProjectPermissionService, "getProjectPermission">;
  licenseService: Pick<TLicenseService, "getPlan">;
  orgDAL: Pick<TOrgDALFactory, "primaryNode">;
};

export const codeSigningApprovalResourceFactory = ({
  projectPermissionService,
  membershipService,
  licenseService,
  orgDAL
}: TCodeSigningApprovalResourceDep): TApprovalType => ({
  type: ApprovalPolicyType.CertCodeSigning,

  assertWithinPolicyLimit: buildPkiApprovalPolicyCap({ licenseService, orgDAL }),

  matchPolicy: async (reads, projectId, rawInputs) => {
    const inputs = rawInputs as TCodeSigningPolicyInputs;
    const policies = await reads.listPolicies({ type: ApprovalPolicyType.CertCodeSigning, projectId });
    const policy = policies.find((p) => p.id === inputs.approvalPolicyId);

    return policy?.isActive ? policy : null;
  },

  canAccess: async (reads, projectId, actorId, rawInputs) => {
    const inputs = rawInputs as TCodeSigningPolicyInputs;
    const [userGrants, identityGrants] = await Promise.all([
      reads.listActiveGrants({
        type: ApprovalPolicyType.CertCodeSigning,
        projectId,
        grantee: { id: actorId, isMachineIdentity: false }
      }),
      reads.listActiveGrants({
        type: ApprovalPolicyType.CertCodeSigning,
        projectId,
        grantee: { id: actorId, isMachineIdentity: true }
      })
    ]);

    const now = new Date();

    return (
      [...userGrants, ...identityGrants].find((grant) => {
        const attributes = grant.attributes as TCodeSigningGrantAttributes | null;
        if (!attributes || attributes.signerId !== inputs.signerId) return false;
        if (attributes.windowStart && new Date(attributes.windowStart) > now) return false;
        if (grant.expiresAt && new Date(grant.expiresAt) < now) return false;
        return true;
      }) ?? null
    );
  },

  buildNotification: async ({ event, request, decidedBy, comment }) => {
    if (isApprovalDecisionEvent(event)) {
      const { signerName } = (request.requestData as { requestData: TCodeSigningRequestData }).requestData;
      return buildPkiDecisionNotification({
        event,
        request,
        decidedBy,
        comment,
        title: "Code Signing Request",
        requestType: "code signing request",
        describeRequest: (quote) => `request to sign with ${quote(signerName)}`
      });
    }

    if (event !== ApprovalNotificationEvent.Requested) return null;

    return buildPkiReviewRequestedNotification({
      request,
      body: `You have a new approval request for ${request.type} from ${request.requesterName}.`,
      title: "Code Signing Approval Request",
      requestType: "code signing request"
    });
  },

  validateConstraints: (policy, rawInputs) => {
    const inputs = rawInputs as TCodeSigningRequestData;
    const errors: string[] = [];
    const { maxWindowDuration, maxSignings } = (policy as unknown as TCodeSigningPolicy).constraints.constraints;

    if (maxWindowDuration && !inputs.requestedWindowDuration) {
      errors.push(`This policy caps the signing window at ${maxWindowDuration}, so a request must ask for one`);
    } else if (
      maxWindowDuration &&
      inputs.requestedWindowDuration &&
      ms(inputs.requestedWindowDuration) > ms(maxWindowDuration)
    ) {
      errors.push(`Requested window duration exceeds maximum of ${maxWindowDuration}`);
    }

    if (maxSignings && !inputs.requestedSignings) {
      errors.push(`This policy caps signatures per approval at ${maxSignings}, so a request must ask for a count`);
    } else if (maxSignings && inputs.requestedSignings && inputs.requestedSignings > maxSignings) {
      errors.push(`Requested signings (${inputs.requestedSignings}) exceeds maximum of ${maxSignings}`);
    }

    return { valid: errors.length === 0, errors: errors.length > 0 ? errors : undefined };
  },

  buildTelemetryEvent: buildPkiReviewTelemetryEvent,

  assertCanSubmit: async ({ projectId, actor }) => {
    const permission = await projectPermissionService.getProjectPermission({ actor, projectId });
    permission.assert({
      action: ProjectPermissionCodeSigningActions.Sign,
      subject: ProjectPermissionSub.CodeSigners
    });
  },

  // A policy scoped to a signer is what gates its signing, so deleting it here would leave the signer without one.
  assertCanManagePolicy: async ({ projectId, scopeId, actor, action }) => {
    const permission = await projectPermissionService.getProjectPermission({ actor, projectId });
    if (!permission.hasRole({ slug: ProjectMembershipRole.Admin })) {
      throw new PermissionDeniedError({ message: "User has insufficient privileges" });
    }
    if (scopeId && action === PolicyManagementAction.Delete) {
      throw new BadRequestError({
        message:
          "This approval policy belongs to a code signing signer and is removed with it. Delete the signer instead, or change its approvals from the signer."
      });
    }
  },

  // A signer's approvers are its members, Auditors excluded. A policy with no signer has only its saved approvers.
  ...approverMembershipCheckFactory({ membershipService }, ({ organizationId, projectId, scopeType, scopeId }) =>
    scopeType === ApprovalPolicyScope.Signer && scopeId
      ? {
          scope: {
            scope: RESOURCE_SCOPE,
            orgId: organizationId,
            projectId,
            resourceType: ResourceType.Signer,
            resourceId: scopeId
          },
          isApprovingRole: (role) => role !== ResourceMembershipRole.Auditor,
          refusals: {
            noAccess:
              "You can't review this request because you no longer have a role on its signer that can approve requests.",
            groupLostAccess:
              "You can't review this request because the group that names you as an approver no longer has a role on its signer that can approve requests."
          }
        }
      : null
  ),

  selfApprovalMessage: "You cannot approve your own signing request",

  prepareGrant: async (request) => {
    const requestData = request.requestData.requestData as TCodeSigningRequestData & {
      requestedWindowStart?: string;
      requestedWindowEnd?: string;
    };

    const grantAttributes: TCodeSigningGrantAttributes = {
      signerId: requestData.signerId,
      signerName: requestData.signerName
    };

    let expiresAt: Date | undefined;

    if (requestData.requestedSignings) {
      grantAttributes.maxSignings = requestData.requestedSignings;
    }

    if (requestData.requestedWindowDuration) {
      const windowStart = new Date();
      grantAttributes.windowStart = windowStart.toISOString();
      expiresAt = new Date(windowStart.getTime() + ms(requestData.requestedWindowDuration));
    } else if (requestData.requestedWindowEnd) {
      grantAttributes.windowStart = requestData.requestedWindowStart ?? new Date().toISOString();
      expiresAt = new Date(requestData.requestedWindowEnd);
    }

    const scope = normalizeCodeSigningScope(requestData.scope);
    if (scope) {
      grantAttributes.scope = scope;
    }

    return { attributes: grantAttributes, expiresAt: expiresAt ?? null };
  },

  assertCanWithdraw: ({ request, activeGrants, now }) => {
    if (!isSignerRequestRevocable(request, activeGrants, now)) {
      throw new BadRequestError({
        message: `Request '${request.id}' has no signing access left to revoke. Its access already expired, was revoked, or was never approved.`
      });
    }
  }
});
