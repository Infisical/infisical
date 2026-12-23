import { ResourceType } from "@app/db/schemas";
import { ResourceMembershipRole } from "@app/db/schemas/models";
import {
  ApprovalNotificationEvent,
  isApprovalDecisionEvent,
  ApprovalPolicyScope,
  ApprovalPolicyType,
  optOut,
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
  ApproverAccessFallback,
  approverAccessFilterFactory,
  resourceMembershipScope,
  TApproverAccessFilterDep
} from "../approver-access-filter";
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
import { signerApprovalScopeFactory } from "./signer-approval-scope";

type TCodeSigningApprovalResourceDep = TApproverAccessFilterDep & {
  projectPermissionService: Pick<TProjectPermissionService, "getProjectPermission">;
  licenseService: Pick<TLicenseService, "getPlan">;
  orgDAL: Pick<TOrgDALFactory, "primaryNode">;
};

export const codeSigningApprovalResourceFactory = ({
  projectPermissionService,
  membershipService,
  groupService,
  licenseService,
  orgDAL
}: TCodeSigningApprovalResourceDep): TApprovalType => ({
  type: ApprovalPolicyType.CertCodeSigning,
  scopes: [ApprovalPolicyScope.Project, signerApprovalScopeFactory({ projectPermissionService })],

  policy: {
    match: async (reads, projectId, rawInputs) => {
      const inputs = rawInputs as TCodeSigningPolicyInputs;
      const policies = await reads.listPolicies({ type: ApprovalPolicyType.CertCodeSigning, projectId });
      const policy = policies.find((p) => p.id === inputs.approvalPolicyId);

      return policy?.isActive ? policy : null;
    },

    validate: (policy, rawInputs) => {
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

    assertWithinLimit: buildPkiApprovalPolicyCap({ licenseService, orgDAL })
  },

  approvers: {
    // A signer's approvers are its members, Auditors excluded. A policy with no signer has only its saved approvers.
    filterActiveApprovers: approverAccessFilterFactory({ membershipService, groupService }, (target) =>
      target.scopeType === ApprovalPolicyScope.Signer && target.scopeId
        ? {
            scope: resourceMembershipScope(target, ResourceType.Signer, target.scopeId),
            isApprovingRole: (role) => role !== ResourceMembershipRole.Auditor
          }
        : ApproverAccessFallback.SavedApprovers
    ),
    refusals: {
      noAccess:
        "You can't review this request because you no longer have a role on its signer that can approve requests.",
      groupLostAccess:
        "You can't review this request because the group that names you as an approver no longer has a role on its signer that can approve requests."
    },
    selfApproval: { deny: "You cannot approve your own signing request" }
  },

  decision: {
    assertRequestValid: optOut("Nothing about a signer can make a request stale")
  },

  outcome: {
    kind: "grant",

    prepare: async (request) => {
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

    matches: (payload, inputs) =>
      (payload as TCodeSigningGrantAttributes | null)?.signerId === (inputs as TCodeSigningPolicyInputs).signerId,

    hasStarted: (attributes, now) => {
      const { windowStart } = attributes as TCodeSigningGrantAttributes;
      return !windowStart || new Date(windowStart) <= now;
    },

    applyInTransaction: optOut("The grant row is the access"),
    revokeInTransaction: optOut("Signing checks the grant on every call")
  },

  requests: {
    assertCanSubmit: async ({ projectId, actor }) => {
      const permission = await projectPermissionService.getProjectPermission({ actor, projectId });
      permission.assert({
        action: ProjectPermissionCodeSigningActions.Sign,
        subject: ProjectPermissionSub.CodeSigners
      });
    },

    assertCanWithdraw: ({ request, activeGrants, now }) => {
      if (!isSignerRequestRevocable(request, activeGrants, now)) {
        throw new BadRequestError({
          message: `Request '${request.id}' has no signing access left to revoke. Its access already expired, was revoked, or was never approved.`
        });
      }
    }
  },

  messages: {
    notification: async ({ event, request, decidedBy, comment }) => {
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

    telemetry: buildPkiReviewTelemetryEvent
  }
});
