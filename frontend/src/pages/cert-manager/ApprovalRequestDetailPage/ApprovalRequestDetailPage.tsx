import { faBan, faChevronLeft } from "@fortawesome/free-solid-svg-icons";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { format } from "date-fns";
import { twMerge } from "tailwind-merge";

import { createNotification } from "@app/components/notifications";
import { PageTitle } from "@app/components/PageTitle";
import { getCertificateLabel } from "@app/components/utilities/certificateDisplayUtils";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  ConfirmationAlertDialog,
  Detail,
  DetailLabel,
  DetailValue,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  PageLoader
} from "@app/components/v3";
import { useOrganization, useProject, useUser } from "@app/context";
import { usePopUp } from "@app/hooks";
import {
  APPLICATION_POLICY_TYPE_LABELS,
  ApprovalPolicyScope,
  ApprovalPolicyType,
  isCertificateActionPolicyType,
  TCertificateActionPolicyType
} from "@app/hooks/api/approvalPolicies";
import {
  approvalRequestQuery,
  ApprovalRequestStatus,
  CertRequestRequestData,
  CodeSigningRequestData,
  getRenewedCertificateName,
  isCertRenewalRequest,
  TCertificateActionRequestData,
  useCancelApprovalRequest
} from "@app/hooks/api/approvalRequests";
import { crlReasonToNameMap } from "@app/hooks/api/certificates/constants";
import { useGetPkiApplicationById } from "@app/hooks/api/pkiApplications";
import { Project, ProjectType } from "@app/hooks/api/projects/types";
import {
  CodeSigningScopeField,
  codeSigningScopeFieldLabels,
  MONOSPACED_SCOPE_FIELDS
} from "@app/hooks/api/signers";
import { ApplicationTab } from "@app/pages/cert-manager/ApplicationDetailsByIDPage/application-tabs";
import { getCertManagerLink } from "@app/pages/cert-manager/cert-manager-link";

import {
  ApprovalStepsSection,
  CertificateDetailsSection,
  RequestActionsSection
} from "./components";

const ROUTE_ID =
  "/_authenticate/_inject-org-details/_org-layout/organizations/$orgId/cert-manager/_cert-manager-layout/approvals/$approvalRequestId" as const;

const CERTIFICATE_ACTION_PENDING_NOTES: Record<TCertificateActionPolicyType, string> = {
  [ApprovalPolicyType.CertRevocation]:
    "The certificate isn't revoked until this request is approved. Once approved, it is revoked with the reason above and added to its CA's revocation list.",
  [ApprovalPolicyType.CertDeletion]:
    "The certificate isn't deleted until this request is approved. Deleting doesn't revoke it, so if it's still active, it stays trusted until it expires."
};

const CertificateActionDetailsSection = ({
  policyType,
  requestProject,
  requestData,
  applicationName,
  isPending,
  requesterName,
  requesterEmail
}: {
  policyType: TCertificateActionPolicyType;
  requestProject: Pick<Project, "id" | "type" | "orgId">;
  requestData: TCertificateActionRequestData;
  applicationName?: string;
  isPending: boolean;
  requesterName?: string;
  requesterEmail?: string;
}) => (
  <div className="flex flex-col gap-4">
    <Card>
      <CardHeader>
        <CardTitle role="heading" aria-level={2}>
          Requested by
        </CardTitle>
      </CardHeader>
      <CardContent>
        <p className="text-sm font-medium text-foreground">{requesterName || "Unknown"}</p>
        {requesterEmail && <p className="text-sm text-muted">{requesterEmail}</p>}
      </CardContent>
    </Card>
    <Card>
      <CardHeader>
        <CardTitle role="heading" aria-level={3}>
          {APPLICATION_POLICY_TYPE_LABELS[policyType]} Details
        </CardTitle>
      </CardHeader>
      <CardContent>
        <div className="grid grid-cols-2 gap-4">
          <div>
            <span className="text-xs text-muted">Certificate</span>
            <p className="text-sm text-foreground">
              <Link
                {...getCertManagerLink(requestProject, `certificates/${requestData.certificateId}`)}
                className="font-mono underline hover:text-foreground-secondary"
              >
                {getCertificateLabel(requestData, requestData.serialNumber.toUpperCase())}
              </Link>
            </p>
          </div>
          {"revocationReason" in requestData && (
            <div>
              <span className="text-xs text-muted">Revocation Reason</span>
              <p className="text-sm text-foreground">
                {crlReasonToNameMap[requestData.revocationReason] ?? requestData.revocationReason}
              </p>
            </div>
          )}
          <div>
            <span className="text-xs text-muted">Serial Number</span>
            <p className="font-mono text-xs break-all text-foreground">
              {requestData.serialNumber.toUpperCase()}
            </p>
          </div>
          <div>
            <span className="text-xs text-muted">Profile</span>
            <p className="font-mono text-xs text-foreground">{requestData.profileName}</p>
          </div>
          {applicationName && (
            <div>
              <span className="text-xs text-muted">Application</span>
              <p className="font-mono text-xs text-foreground">{applicationName}</p>
            </div>
          )}
        </div>
        {isPending && (
          <p className="mt-4 border-t border-border-control pt-4 text-xs text-muted">
            {CERTIFICATE_ACTION_PENDING_NOTES[policyType]}
          </p>
        )}
      </CardContent>
    </Card>
  </div>
);

const CodeSigningDetailsSection = ({
  requestData,
  justification,
  requesterName,
  requesterEmail
}: {
  requestData: CodeSigningRequestData;
  justification?: string | null;
  requesterName?: string;
  requesterEmail?: string;
}) => {
  return (
    <div className="flex flex-col gap-4">
      <Card>
        <CardHeader>
          <CardTitle role="heading" aria-level={2}>
            Signing access for {requestData.signerName}
          </CardTitle>
        </CardHeader>
        <CardContent>
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-full bg-surface-hover text-sm font-medium text-foreground-secondary">
              {(requesterName || "U")
                .split(" ")
                .map((n) => n[0])
                .join("")
                .slice(0, 2)
                .toUpperCase()}
            </div>
            <div>
              <p className="text-sm font-medium text-foreground">{requesterName || "Unknown"}</p>
              {requesterEmail && <p className="text-sm text-muted">{requesterEmail}</p>}
            </div>
          </div>
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle role="heading" aria-level={3}>
            Signing Access Details
          </CardTitle>
        </CardHeader>
        <CardContent>
          <div className="grid grid-cols-2 gap-4">
            <div>
              <span className="text-xs text-muted">Signer</span>
              <p className="text-sm text-foreground">{requestData.signerName}</p>
            </div>
            {requestData.requestedWindowDuration && (
              <div>
                <span className="text-xs text-muted">Access Duration</span>
                <p className="text-sm text-foreground">
                  {requestData.requestedWindowDuration} from approval
                </p>
              </div>
            )}
            {requestData.requestedSignings && (
              <div>
                <span className="text-xs text-muted">Allowed Sign Operations</span>
                <p className="text-sm text-foreground">{requestData.requestedSignings}</p>
              </div>
            )}
            {justification && (
              <Detail className="col-span-2">
                <DetailLabel>Reason</DetailLabel>
                <DetailValue className="max-h-72 thin-scrollbar overflow-y-auto whitespace-pre-wrap">
                  {justification}
                </DetailValue>
              </Detail>
            )}
          </div>
          {requestData.scope && Object.values(requestData.scope).some(Boolean) && (
            <div className="mt-4 border-t border-border-control pt-4">
              <h4 className="mb-1 text-sm font-normal text-foreground">Request Scope</h4>
              <p className="mb-3 text-xs text-muted">
                Signing is only allowed when every parameter below matches exactly.
              </p>
              <div className="flex flex-col gap-4">
                {Object.values(CodeSigningScopeField)
                  .filter((field) => requestData.scope?.[field])
                  .map((field) => (
                    <div key={field}>
                      <span className="text-xs text-muted">
                        {codeSigningScopeFieldLabels[field]}
                      </span>
                      <p
                        className={twMerge(
                          "text-sm break-all text-foreground",
                          MONOSPACED_SCOPE_FIELDS.includes(field) && "font-mono text-xs"
                        )}
                      >
                        {requestData.scope?.[field]}
                      </p>
                    </div>
                  ))}
              </div>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
};

const PageContent = () => {
  const { approvalRequestId } = useParams({ from: ROUTE_ID });
  const { policyType, applicationName, signerId, from } = useSearch({ from: ROUTE_ID });
  const { currentOrg } = useOrganization();
  const { currentProject } = useProject();
  const { user: currentUser } = useUser();
  const cancelApprovalRequest = useCancelApprovalRequest();
  const navigate = useNavigate();
  const { handlePopUpOpen, handlePopUpToggle, popUp } = usePopUp(["cancelRequest"]);

  const resolvedPolicyType = policyType || ApprovalPolicyType.CertRequest;
  const isCodeSigning = resolvedPolicyType === ApprovalPolicyType.CertCodeSigning;
  const certificateActionType = isCertificateActionPolicyType(resolvedPolicyType)
    ? resolvedPolicyType
    : undefined;
  const returnsToRequests = from === "root-requests" || Boolean(certificateActionType);

  const { data: request, isPending } = useQuery(
    approvalRequestQuery.getById({
      policyType: resolvedPolicyType,
      requestId: approvalRequestId
    })
  );

  const requestApplicationId =
    request?.scopeType === ApprovalPolicyScope.PkiApplication ? (request.scopeId ?? "") : "";
  const { data: requestApplication } = useGetPkiApplicationById(requestApplicationId);

  const handleRequestCancel = async () => {
    if (cancelApprovalRequest.isPending || !request) return;

    await cancelApprovalRequest.mutateAsync(
      {
        requestId: request.id,
        policyType: resolvedPolicyType
      },
      {
        onSuccess: () => {
          createNotification({
            text: "Successfully cancelled request",
            type: "success"
          });
          if (applicationName) {
            navigate({
              to: "/organizations/$orgId/cert-manager/applications/$applicationName",
              params: {
                orgId: currentProject.orgId,
                applicationName
              },
              search: { selectedTab: ApplicationTab.Requests }
            });
            return;
          }
          if (returnsToRequests) {
            navigate({
              to: "/organizations/$orgId/cert-manager/requests",
              params: { orgId: currentProject.orgId }
            });
            return;
          }
          if (signerId) {
            navigate({
              to: "/organizations/$orgId/cert-manager/code-signing/$signerId",
              params: {
                orgId: currentOrg.id,
                signerId
              },
              search: { selectedTab: "approvals" }
            });
            return;
          }
          navigate({
            to: isCodeSigning
              ? "/organizations/$orgId/cert-manager/code-signing"
              : "/organizations/$orgId/cert-manager/approvals",
            params: {
              orgId: currentProject.orgId
            },
            search: undefined
          });
        }
      }
    );
  };

  if (isPending) {
    return (
      <div className="flex h-full w-full items-center justify-center">
        <PageLoader />
      </div>
    );
  }

  if (!request) {
    return (
      <div className="flex h-full w-full items-center justify-center px-20">
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <FontAwesomeIcon icon={faBan} />
            </EmptyMedia>
            <EmptyTitle>Approval Request Not Found</EmptyTitle>
            <EmptyDescription>
              Could not find approval request with ID {approvalRequestId}.
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      </div>
    );
  }

  const requestProject = {
    id: request.projectId,
    orgId: currentOrg.id,
    type: ProjectType.CertificateManager
  };

  const getStatusBadgeVariant = (status: ApprovalRequestStatus) => {
    switch (status) {
      case ApprovalRequestStatus.Pending:
        return "warning";
      case ApprovalRequestStatus.Approved:
        return "success";
      case ApprovalRequestStatus.Rejected:
        return "danger";
      default:
        return "neutral";
    }
  };

  const getStatusLabel = (status: ApprovalRequestStatus) => {
    switch (status) {
      case ApprovalRequestStatus.Pending:
        return "Pending Review";
      default:
        return status.charAt(0).toUpperCase() + status.slice(1);
    }
  };

  const renderTitle = () => {
    if (isCodeSigning) {
      const reqData = request.requestData.requestData as CodeSigningRequestData;
      return (
        <>
          <div className="flex items-center gap-3">
            <h1 className="text-2xl font-normal text-foreground">Signing Request</h1>
            <Badge variant={getStatusBadgeVariant(request.status)}>
              {getStatusLabel(request.status)}
            </Badge>
          </div>
          <p className="mt-1 text-sm text-muted">
            Signing request for signer{" "}
            <span className="font-medium text-foreground-secondary">{reqData.signerName}</span> by{" "}
            {request.requesterName || "Unknown"}
          </p>
        </>
      );
    }

    const applicationLink = requestApplication && (
      <>
        {" "}
        on application{" "}
        <Link
          {...getCertManagerLink(requestProject, `applications/${requestApplication.name}`)}
          className="font-medium text-foreground-secondary underline hover:text-foreground"
        >
          {requestApplication.name}
        </Link>
      </>
    );

    if (certificateActionType) {
      const actionData = request.requestData.requestData as TCertificateActionRequestData;
      const actionLabel = APPLICATION_POLICY_TYPE_LABELS[certificateActionType];
      return (
        <>
          <div className="flex items-center gap-3">
            <h1 className="text-2xl font-normal text-foreground">
              Certificate {actionLabel} Request
            </h1>
            <Badge variant={getStatusBadgeVariant(request.status)}>
              {getStatusLabel(request.status)}
            </Badge>
          </div>
          <p className="mt-1 text-sm text-muted">
            {actionLabel} request for{" "}
            <span className="font-medium text-foreground-secondary">
              {getCertificateLabel(actionData, actionData.serialNumber.toUpperCase())}
            </span>{" "}
            by {request.requesterName || "Unknown"}
            {applicationLink}
          </p>
          {request.approversCanNoLongerApprove && (
            <p className="mt-1 text-sm text-warning">
              Not enough of this request&apos;s approvers can still approve it.
            </p>
          )}
        </>
      );
    }

    const reqData = request.requestData.requestData as CertRequestRequestData;
    return (
      <>
        <div className="flex items-center gap-3">
          <h1 className="text-2xl font-normal text-foreground">
            {isCertRenewalRequest(reqData)
              ? "Certificate Renewal Approval Request"
              : "Certificate Approval Request"}
          </h1>
          <Badge variant={getStatusBadgeVariant(request.status)}>
            {getStatusLabel(request.status)}
          </Badge>
        </div>
        <p className="mt-1 text-sm text-muted">
          Certificate {isCertRenewalRequest(reqData) ? "renewal" : "issuance"} request for{" "}
          <span className="font-medium text-foreground-secondary">
            {getRenewedCertificateName(reqData) ||
              reqData.certificateRequest?.commonName ||
              reqData.profileName}
          </span>{" "}
          by {request.requesterName || "Unknown"}
          {applicationLink}
        </p>
      </>
    );
  };

  const renderDetailsSection = () => {
    if (isCodeSigning) {
      const reqData = request.requestData.requestData as CodeSigningRequestData;
      return (
        <CodeSigningDetailsSection
          requestData={reqData}
          justification={request.justification || reqData.justification}
          requesterName={request.requesterName}
          requesterEmail={request.requesterEmail}
        />
      );
    }
    if (certificateActionType) {
      return (
        <CertificateActionDetailsSection
          policyType={certificateActionType}
          requestProject={requestProject}
          requestData={request.requestData.requestData as TCertificateActionRequestData}
          applicationName={requestApplication?.name}
          isPending={request.status === ApprovalRequestStatus.Pending}
          requesterName={request.requesterName}
          requesterEmail={request.requesterEmail}
        />
      );
    }
    return <CertificateDetailsSection request={request} />;
  };

  const renderBackLink = () => {
    const linkClass =
      "mb-4 flex items-center gap-x-2 text-sm text-muted hover:text-foreground-secondary";

    if (applicationName) {
      return (
        <Link
          to="/organizations/$orgId/cert-manager/applications/$applicationName"
          params={{
            orgId: currentOrg.id,
            applicationName
          }}
          search={{ selectedTab: ApplicationTab.Requests }}
          className={linkClass}
        >
          <FontAwesomeIcon icon={faChevronLeft} />
          Go back to Application
        </Link>
      );
    }

    if (returnsToRequests) {
      return (
        <Link
          to="/organizations/$orgId/cert-manager/requests"
          params={{ orgId: currentOrg.id }}
          className={linkClass}
        >
          <FontAwesomeIcon icon={faChevronLeft} />
          Requests
        </Link>
      );
    }

    if (signerId) {
      return (
        <Link
          to="/organizations/$orgId/cert-manager/code-signing/$signerId"
          params={{
            orgId: currentOrg.id,
            signerId
          }}
          search={{ selectedTab: "approvals" }}
          className={linkClass}
        >
          <FontAwesomeIcon icon={faChevronLeft} />
          Back to Signer
        </Link>
      );
    }

    return (
      <Link
        to={
          isCodeSigning
            ? "/organizations/$orgId/cert-manager/code-signing"
            : "/organizations/$orgId/cert-manager/approvals"
        }
        params={{ orgId: currentOrg.id }}
        search={isCodeSigning ? undefined : { section: "certificates" }}
        className={linkClass}
      >
        <FontAwesomeIcon icon={faChevronLeft} />
        {isCodeSigning ? "Signing Requests" : "Approvals List"}
      </Link>
    );
  };

  return (
    <div className="container mx-auto flex flex-col justify-between bg-page font-sans text-foreground-inverse">
      <div className="mx-auto mb-6 w-full max-w-8xl">
        {renderBackLink()}

        <div className="mb-6 flex items-start justify-between">
          <div>{renderTitle()}</div>
          <div className="flex items-center gap-4">
            <p className="text-sm text-muted">
              Requested {format(new Date(request.createdAt), "yyyy-MM-dd, hh:mm aaa")}
            </p>
            {request.requesterId === currentUser.id &&
              request.status === ApprovalRequestStatus.Pending && (
                <Button
                  onClick={() => handlePopUpOpen("cancelRequest")}
                  variant="outline"
                  size="xs"
                  isPending={cancelApprovalRequest.isPending}
                >
                  Cancel Request
                </Button>
              )}
          </div>
        </div>
        <div className="flex flex-col justify-center gap-4 lg:flex-row">
          <div className="flex min-w-0 flex-1 flex-col gap-4">{renderDetailsSection()}</div>
          <div className="flex flex-col gap-4 lg:w-96 lg:flex-shrink-0">
            <RequestActionsSection request={request} canReview={request.canReview} />
            <ApprovalStepsSection request={request} />
          </div>
        </div>
      </div>
      <ConfirmationAlertDialog
        isOpen={popUp.cancelRequest.isOpen}
        confirmVariant="project"
        description="This action is irreversible."
        confirmKey="cancel"
        title="Do you want to cancel this approval request?"
        onOpenChange={(isOpen) => handlePopUpToggle("cancelRequest", isOpen)}
        onConfirm={handleRequestCancel}
        isPending={cancelApprovalRequest.isPending}
        confirmLabel="Confirm"
      />
    </div>
  );
};

export const ApprovalRequestDetailPage = () => {
  return (
    <>
      <PageTitle title="Approval Request" />
      <link rel="icon" href="/infisical.ico" />
      <PageContent />
    </>
  );
};
