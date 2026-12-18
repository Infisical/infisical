import { ProjectMembershipRole } from "@app/db/schemas/models";
import { PermissionDeniedError } from "@app/domains/lib/errors";
import {
  ApprovalAuditAction,
  ApprovalNotificationEvent,
  isApprovalDecisionEvent,
  ApprovalPolicyType,
  PolicyManagementAction,
  TApprovalType
} from "@app/domains/platform/approvals/ce/module";
import { NotificationType } from "@app/domains/platform/in-app-notifications/ce/module";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  ProjectPermissionCodeSigningActions,
  ProjectPermissionSub,
  TProjectPermissionService
} from "@app/domains/platform/projects/ce/module";
import { getConfig } from "@app/lib/config/env";
import { BadRequestError } from "@app/lib/errors";
import { ms } from "@app/lib/ms";
import { TOrgDALFactory } from "@app/services/org/org-dal";
import { isSignerRequestRevocable } from "@app/services/signer/signer-request-fns";
import { SmtpTemplates } from "@app/services/smtp/smtp-service";
import { PostHogEventTypes } from "@app/services/telemetry/telemetry-types";

import { buildCertManagerApprovalUrl } from "../pki-approvers/cert-manager-approval-url";
import { buildPkiApprovalPolicyCap } from "../pki-approvers/certificate-action-policy-fns";
import { buildPkiDecisionNotification } from "../pki-approvers/pki-decision-notification";
import { normalizeCodeSigningScope } from "./code-signing-policy-fns";
import {
  TCodeSigningGrantAttributes,
  TCodeSigningPolicy,
  TCodeSigningPolicyInputs,
  TCodeSigningRequestData
} from "./code-signing-policy-types";

type TCodeSigningApprovalResourceDep = {
  projectPermissionService: Pick<TProjectPermissionService, "getProjectPermission">;
  licenseService: Pick<TLicenseService, "getPlan">;
  orgDAL: Pick<TOrgDALFactory, "primaryNode">;
};

export const codeSigningApprovalResourceFactory = ({
  projectPermissionService,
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

    const cfg = getConfig();
    const approvalUrl = buildCertManagerApprovalUrl(request);

    return {
      inApp: {
        type: NotificationType.APPROVAL_REQUIRED,
        title: "Approval Required",
        body: `You have a new approval request for ${request.type} from ${request.requesterName}.`,
        link: approvalUrl
      },
      email: cfg.SITE_URL
        ? {
            subjectLine: "Code Signing Approval Request",
            template: SmtpTemplates.PkiApprovalRequestNeedsReview,
            substitutions: {
              requesterName: request.requesterName,
              requesterEmail: request.requesterEmail || undefined,
              title: "Code Signing Approval Request",
              requestType: "code signing request",
              justification: request.justification || undefined,
              approvalUrl
            }
          }
        : undefined
    };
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

  buildTelemetryEvent: async ({ action, request, decision }) =>
    action === ApprovalAuditAction.RequestReviewed
      ? {
          event: PostHogEventTypes.PkiApprovalRequestReviewed,
          organizationId: request.organizationId,
          properties: { decision: decision ?? "", orgId: request.organizationId, projectId: request.projectId }
        }
      : null,

  assertCanSubmit: async ({ projectId, actor }) => {
    const permission = await projectPermissionService.getProjectPermission({ actor, projectId });
    permission.assert({
      action: ProjectPermissionCodeSigningActions.Sign,
      subject: ProjectPermissionSub.CodeSigners
    });
  },

  // A signer's own policy has the signer's id as its scope and is what the signer reads to gate signing, so deleting
  // it here would leave the signer without one.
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
