import { AccessScope, ResourceType } from "@app/db/schemas";
import { ProjectMembershipRole, RESOURCE_SCOPE } from "@app/db/schemas/models";
import {
  ApprovalNotificationEvent,
  isApprovalDecisionEvent,
  ApprovalPolicyScope,
  ApprovalPolicyType,
  ApprovalRequestStatus,
  CertRequestPolicyOperation,
  TApprovalType
} from "@app/domains/platform/approvals/ce/module";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
import { EventType, TAuditLogServiceFactory } from "@app/ee/services/audit-log/audit-log-types";
import { TUserGroupMembershipDALFactory } from "@app/ee/services/group/user-group-membership-dal";
import { ActorType } from "@app/lib/auth/actor-types";
import { BadRequestError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";
import { attributeChangeToApprovalRequester } from "@app/services/certificate-common/certificate-change-attribution";
import {
  CaOperationFailureStage,
  CertificateIssuanceOperation
} from "@app/services/certificate-common/certificate-constants";
import { describeCaOperationFailure } from "@app/services/certificate-common/certificate-failure-fns";
import { TCertificateRequestDALFactory } from "@app/services/certificate-request/certificate-request-dal";
import { TCertificateRequestServiceFactory } from "@app/services/certificate-request/certificate-request-service";
import { CertificateRequestStatus } from "@app/services/certificate-request/certificate-request-types";
import { TCertificateApprovalService } from "@app/services/certificate-v3/certificate-approval-fns";
import { TCertificateRenewalServiceFactory } from "@app/services/certificate-v3/certificate-renewal-service";
import { TMembershipDALFactory } from "@app/services/membership/membership-dal";
import { TMembershipRoleDALFactory } from "@app/services/membership/membership-role-dal";
import { TOrgDALFactory } from "@app/services/org/org-dal";
import { TTelemetryServiceFactory } from "@app/services/telemetry/telemetry-service";
import { PostHogEventTypes } from "@app/services/telemetry/telemetry-types";

import { getApprovalRequestAuditLabel } from "../approval-request-fns";
import { findLiveApproverEntries, PKI_APPROVER_RULES } from "../pki-approvers/application-approver-checks";
import {
  approverMembershipCheckFactory,
  TApproverMembershipCheckDep
} from "../pki-approvers/approver-membership-check";
import {
  buildCertificateApprovalPlanGate,
  buildPkiApprovalPolicyCap
} from "../pki-approvers/certificate-action-policy-fns";
import {
  buildPkiActionFailedNotification,
  buildPkiDecisionNotification,
  buildPkiReviewRequestedNotification,
  buildPkiReviewTelemetryEvent
} from "../pki-approvers/pki-decision-notification";
import {
  getRenewedCertificateId,
  getRenewedCertificateNameOfRequest,
  parseCertRequestPolicyOperation
} from "./cert-request-policy-schemas";
import {
  TCertRequestPolicy,
  TCertRequestPolicyConstraints,
  TCertRequestPolicyInputs,
  TCertRequestRequestData
} from "./cert-request-policy-types";

type TCertRequestApprovalResourceDep = TApproverMembershipCheckDep & {
  auditLogService: Pick<TAuditLogServiceFactory, "createAuditLog">;
  certificateApprovalService: TCertificateApprovalService;
  certificateRequestDAL: Pick<TCertificateRequestDALFactory, "updateById" | "findById" | "transitionFromPending">;
  certificateRequestService: Pick<TCertificateRequestServiceFactory, "recordIssuanceFailure">;
  certificateRenewalService: Pick<
    TCertificateRenewalServiceFactory,
    "renewApprovedCertificate" | "recordRejectedRenewal"
  >;
  telemetryService: Pick<TTelemetryServiceFactory, "sendPostHogEvents">;
  membershipDAL: Pick<TMembershipDALFactory, "find">;
  membershipRoleDAL: Pick<TMembershipRoleDALFactory, "find">;
  userGroupMembershipDAL: Pick<TUserGroupMembershipDALFactory, "find">;
  orgDAL: Pick<TOrgDALFactory, "primaryNode">;
  licenseService: Pick<TLicenseService, "getPlan">;
};

export const certRequestApprovalResourceFactory = ({
  auditLogService,
  certificateApprovalService,
  certificateRequestDAL,
  certificateRequestService,
  certificateRenewalService,
  telemetryService,
  membershipService,
  membershipDAL,
  membershipRoleDAL,
  userGroupMembershipDAL,
  orgDAL,
  licenseService
}: TCertRequestApprovalResourceDep): TApprovalType => ({
  type: ApprovalPolicyType.CertRequest,

  matchPolicy: async (reads, projectId, rawInputs) => {
    const inputs = rawInputs as TCertRequestPolicyInputs;
    const policies = await reads.listPolicies({ type: ApprovalPolicyType.CertRequest, projectId });

    const inputAppId = inputs.applicationId ?? null;
    const expectedScopeType = inputAppId ? ApprovalPolicyScope.PkiApplication : null;
    // An Issuance policy also holds renewals that change the certificate, so a renewal can match either kind.
    const isRenewal = inputs.operation === CertRequestPolicyOperation.Renewal;
    const candidates = policies.filter(
      (p) =>
        p.isActive &&
        (p.scopeType ?? null) === expectedScopeType &&
        (p.scopeId ?? null) === inputAppId &&
        (isRenewal || parseCertRequestPolicyOperation(p) === CertRequestPolicyOperation.Issuance)
    );

    const covering = candidates.filter((p) =>
      (p.conditions.conditions as TCertRequestPolicy["conditions"]["conditions"]).some((c) =>
        c.profileNames.includes(inputs.profileName)
      )
    );

    // A Renewal policy holds every renewal, which includes everything an Issuance policy would hold of it.
    return (
      covering.find((p) => parseCertRequestPolicyOperation(p) === CertRequestPolicyOperation.Renewal) ??
      covering[0] ??
      null
    );
  },

  validateConstraints: () => ({ valid: true }),

  // An update names only the settings it changes, so the stored ones survive it. A policy's operation is fixed
  // when it's created, and the edit form sends it back unchanged.
  updateConstraints: (stored, update) => {
    const { operation } = update as TCertRequestPolicyConstraints;
    const storedOperation = parseCertRequestPolicyOperation({ constraints: { constraints: stored } });
    if (operation && operation !== storedOperation) {
      throw new BadRequestError({
        message: `This is ${storedOperation === CertRequestPolicyOperation.Issuance ? "an issuance" : "a renewal"} policy, and constraints.operation can't be changed after a policy is created. Leave constraints.operation out of the update, or create a new ${operation} policy.`
      });
    }
    return { ...(stored as TCertRequestPolicyConstraints | undefined), ...(update as TCertRequestPolicyConstraints) };
  },

  // Any Application role can approve issuance. A request from before Applications is judged against Certificate
  // Manager members, and its group approvers were never checked for membership when the policy was saved.
  ...approverMembershipCheckFactory(
    { membershipService },
    ({ organizationId: orgId, projectId, scopeType, scopeId }) =>
      scopeType === ApprovalPolicyScope.PkiApplication && scopeId
        ? {
            scope: {
              scope: RESOURCE_SCOPE,
              orgId,
              projectId,
              resourceType: ResourceType.CertificateApplication,
              resourceId: scopeId
            },
            refusals: {
              noAccess: "You can't review this request because you're no longer a member of its Application.",
              groupLostAccess:
                "You can't review this request because the group that names you as an approver is no longer in its Application."
            }
          }
        : {
            scope: { scope: AccessScope.Project, orgId, projectId },
            isApprovingRole: (role) => role !== ProjectMembershipRole.NoAccess,
            groupsNeedNoMembership: true,
            refusals: {
              noAccess: "You can't review this request because you no longer have access to Certificate Manager.",
              groupLostAccess: "You can't review this request because you're no longer one of its approvers."
            }
          }
  ),

  // A request saves its approvers when it is raised, so someone removed from the Application since then (or, for a
  // policy without one, from Certificate Management) would still get its notices, including a failure's reason.
  filterActiveApprovers: async (request, approvers) =>
    findLiveApproverEntries(
      { membershipDAL, membershipRoleDAL, userGroupMembershipDAL },
      PKI_APPROVER_RULES[ApprovalPolicyType.CertRequest],
      {
        projectId: request.projectId,
        applicationId: request.scopeType === ApprovalPolicyScope.PkiApplication ? (request.scopeId ?? null) : null
      },
      approvers,
      orgDAL.primaryNode()
    ),

  // Cert approvals notify approvers when raised, the requester when decided, and everyone when the approved action
  // then fails.
  buildNotification: async ({ event, request, decidedBy, comment, failureReason }) => {
    const { requestData } = request.requestData as { requestData: TCertRequestRequestData };
    const { certificateRequest } = requestData;
    const isRenewal = Boolean(getRenewedCertificateId(requestData));
    const certificateName =
      getRenewedCertificateNameOfRequest(requestData) ||
      certificateRequest?.commonName ||
      certificateRequest?.altNames?.[0]?.value;

    if (event === ApprovalNotificationEvent.ApprovedActionFailed) {
      const action = isRenewal ? "renewal" : "issuance";
      const certificate = certificateName ? ` of the certificate '${certificateName}'` : "";
      return buildPkiActionFailedNotification({
        request,
        title: isRenewal ? "Certificate Renewal Failed" : "Certificate Issuance Failed",
        body: `The approved ${action}${certificate} didn't complete. Reason: ${failureReason}`
      });
    }

    if (isApprovalDecisionEvent(event)) {
      return buildPkiDecisionNotification({
        event,
        request,
        decidedBy,
        comment,
        title: isRenewal ? "Certificate Renewal" : "Certificate Request",
        requestType: isRenewal ? "certificate renewal request" : "certificate request",
        describeRequest: (quote) => {
          const noun = isRenewal ? "renewal request" : "request";
          return certificateName ? `${noun} for the certificate ${quote(certificateName)}` : `certificate ${noun}`;
        }
      });
    }

    if (event !== ApprovalNotificationEvent.Requested) return null;

    let body = `You have a new approval request for ${request.type} from ${request.requesterName}.`;
    if (isRenewal) {
      body = certificateName
        ? `${request.requesterName} asked to renew the certificate '${certificateName}'.`
        : `${request.requesterName} asked to renew a certificate.`;
    }

    return buildPkiReviewRequestedNotification({
      request,
      body,
      title: isRenewal ? "Certificate Renewal Approval Request" : "Certificate Approval Request",
      requestType: isRenewal ? "certificate renewal request" : "certificate request"
    });
  },

  buildTelemetryEvent: buildPkiReviewTelemetryEvent,

  postApprovalRoutine: async (request, _actor, reads, reportFailure) => {
    const requestData = request.requestData.requestData as TCertRequestRequestData;
    const {
      certificateRequestId: certReqId,
      renewal,
      renewalOfCertificateId,
      certificateRequest: reviewedCertificateRequest
    } = requestData;
    const renewedCertificateId = getRenewedCertificateId(requestData);

    await certificateRequestDAL.updateById(certReqId, {
      status: CertificateRequestStatus.PENDING,
      approvalRequestId: request.id
    });

    let renewed: Awaited<ReturnType<typeof certificateRenewalService.renewApprovedCertificate>> | undefined;
    try {
      if (renewal) {
        renewed = await certificateRenewalService.renewApprovedCertificate({
          certificateRequestId: certReqId,
          organizationId: request.organizationId,
          renewal,
          reviewedCertificateRequest,
          requestedBy: attributeChangeToApprovalRequester(request)
        });
      } else {
        await certificateApprovalService.issueCertificate(certReqId, renewalOfCertificateId);
      }
      logger.info(
        { certificateRequestId: certReqId, approvalRequestId: request.id },
        `Certificate issued after approval [certificateRequestId=${certReqId}]`
      );
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      // Issuance and renewal mark their own request failed before rethrowing, so a failed request is still this
      // failure to report. Any other state (issued, because something threw after the renewal committed, or gone)
      // means there's no failure to report. It's read from the primary, since a replica may not show that write yet.
      const failedRequest =
        (await certificateRequestDAL.transitionFromPending(certReqId, CertificateRequestStatus.FAILED, errorMessage)) ??
        (await certificateRequestDAL.findById(certReqId, orgDAL.primaryNode()));
      if (failedRequest?.status !== CertificateRequestStatus.FAILED) {
        logger.error(
          { error, certificateRequestId: certReqId, approvalRequestId: request.id },
          `Approved certificate request threw but isn't failed [certificateRequestId=${certReqId}] [status=${failedRequest?.status ?? "missing"}]`
        );
        return;
      }
      await certificateRequestService.recordIssuanceFailure(failedRequest, {
        error,
        ...(renewedCertificateId && {
          operation: CertificateIssuanceOperation.RENEW,
          originalCertificateId: renewedCertificateId
        })
      });
      // External CAs are only reached from a background job, and internal-CA signing is Infisical's own, so a
      // failure here never names a CA.
      await reportFailure(
        describeCaOperationFailure({
          action: renewedCertificateId ? "Renewing the certificate" : "Issuing the certificate",
          stage: CaOperationFailureStage.Infisical,
          error,
          fallback: `An unexpected error stopped the certificate from being ${renewedCertificateId ? "renewed" : "issued"}.`
        })
      );
      logger.error(
        { error, certificateRequestId: certReqId, approvalRequestId: request.id },
        `Failed to issue certificate after approval [certificateRequestId=${certReqId}]`
      );
      return;
    }

    if (renewal && renewed) {
      // The approval has already committed, so a failed audit write must not surface to the approver.
      try {
        // An external-CA renewal still pending returns its order id in certificateId, not a certificate.
        const isIssued = renewed.status === CertificateRequestStatus.ISSUED;
        // The policy only labels the event, so failing to read it mustn't lose the event.
        const policy = request.policyId ? await reads.findPolicy(request.policyId).catch(() => undefined) : undefined;
        await auditLogService.createAuditLog({
          projectId: request.projectId,
          actor: { type: ActorType.PLATFORM, metadata: {} },
          event: {
            type: EventType.RENEW_CERTIFICATE,
            metadata: {
              originalCertificateId: renewed.originalCertificateId,
              newCertificateId: (isIssued && renewed.certificateId) || "",
              ...(isIssued && { serialNumber: renewed.serialNumber }),
              certificateRequestId: renewed.certificateRequestId,
              profileName: renewed.profileName,
              commonName: renewed.commonName || "",
              applicationId: renewed.applicationId,
              applicationName: renewed.applicationName,
              renewalKeySource: renewal.renewalKeySource,
              externalConfiguration: renewal.externalConfiguration,
              changedAttributes: renewed.changedAttributes ?? [],
              status: renewed.status,
              ...getApprovalRequestAuditLabel(request, policy)
            }
          }
        });
      } catch (error) {
        logger.error(
          error,
          `Failed to record an approved certificate renewal [certificateRequestId=${certReqId}] [approvalRequestId=${request.id}]`
        );
      }
    }

    const requesterDistinctId = request.machineIdentityId
      ? `identity-${request.machineIdentityId}`
      : request.requesterId && request.requesterEmail;
    if (renewal && requesterDistinctId) {
      await telemetryService.sendPostHogEvents({
        event: PostHogEventTypes.CertificateRenewed,
        distinctId: requesterDistinctId,
        organizationId: request.organizationId,
        properties: { orgId: request.organizationId, projectId: request.projectId }
      });
    }
  },

  beforeCreatePolicy: buildCertificateApprovalPlanGate(licenseService),
  assertWithinPolicyLimit: buildPkiApprovalPolicyCap({ licenseService, orgDAL }),

  postRejectionRoutine: async (request) => {
    const { certificateRequestId: certReqId, renewal } = request.requestData.requestData as TCertRequestRequestData;
    await certificateRequestDAL.updateById(certReqId, {
      status: CertificateRequestStatus.REJECTED,
      approvalRequestId: request.id
    });
    if (renewal && request.status === ApprovalRequestStatus.Rejected) {
      // A rejected request the daily job raised would otherwise be raised again the next day. A request raised
      // before the flag existed counts as manual: an empty requester can also be a deleted user, and stopping
      // auto-renewal for them could let the certificate expire. Imported and discovered certificates stop either way.
      await certificateRenewalService.recordRejectedRenewal(renewal.certificateId, {
        raisedByAutoRenewal: renewal.raisedByAutoRenewal ?? false
      });
    }
  }
});
