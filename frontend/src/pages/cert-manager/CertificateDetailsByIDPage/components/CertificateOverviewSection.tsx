/* eslint-disable no-nested-ternary */
import type { ReactNode } from "react";
import { Link, useParams } from "@tanstack/react-router";
import { ExternalLinkIcon, HardDriveIcon, InfoIcon, UserIcon } from "lucide-react";

import { getCertificateDisplayName } from "@app/components/utilities/certificateDisplayUtils";
import {
  Badge,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  CopyButton,
  Detail,
  DetailGroup,
  DetailLabel,
  DetailValue,
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from "@app/components/v3";
import { CertSource, CertStatus, useGetCertificateById } from "@app/hooks/api";
import { CaType } from "@app/hooks/api/ca/enums";
import { crlReasonCodeToNameMap } from "@app/hooks/api/certificates/constants";
import { TCertificateExternalMetadata } from "@app/hooks/api/certificates/types";
import {
  formatDateUTC,
  UtcDateWithLocalTooltip
} from "@app/pages/cert-manager/components/UtcDateWithLocalTooltip";

import {
  getCertificateChangeSummary,
  getCertificateDisplayStatus,
  getCertSourceLabel,
  getCertValidUntilBadgeDetails,
  getRevokedAtNote
} from "../../CertificatesPage/components/CertificatesTable.utils";
import { CertificateMetadataSection } from "./CertificateMetadataSection";

type Props = {
  certificateId: string;
  pendingActionBadges?: ReactNode;
};

const getProviderReference = (metadata?: TCertificateExternalMetadata | null) => {
  if (!metadata) return null;

  switch (metadata.type) {
    case CaType.DIGICERT:
      return {
        provider: "DigiCert CertCentral",
        references: [
          { label: "Order ID", value: String(metadata.orderId) },
          ...(metadata.certificateId !== undefined
            ? [{ label: "DigiCert Certificate ID", value: String(metadata.certificateId) }]
            : [])
        ]
      };
    case CaType.GODADDY:
      return {
        provider: "GoDaddy",
        references: [{ label: "Certificate ID", value: metadata.certificateId }]
      };
    case CaType.AWS_ACM_PUBLIC_CA:
      return {
        provider: "AWS ACM Public CA",
        references: [{ label: "Certificate ARN", value: metadata.arn }]
      };
    default:
      return null;
  }
};

const CertificateChangeValue = ({
  change
}: {
  change: Parameters<typeof getCertificateChangeSummary>[0];
}) => {
  const summary = getCertificateChangeSummary(change);
  if (!summary) return <span className="text-muted">Not recorded</span>;

  const ActorIcon = summary.actorKind === "machine-identity" ? HardDriveIcon : UserIcon;
  return (
    <div className="flex flex-col">
      <span className="flex items-center gap-1.5">
        {summary.actorKind && (
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                className="inline-flex shrink-0 rounded-sm text-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                aria-label={summary.actorKind === "machine-identity" ? "Machine identity" : "User"}
              >
                <ActorIcon className="size-3.5" />
              </button>
            </TooltipTrigger>
            <TooltipContent>
              <div className="flex flex-col">
                <span>
                  {summary.actorKind === "machine-identity" ? "Machine identity" : "User"}
                </span>
                {summary.actorId && <span className="font-mono text-xs">{summary.actorId}</span>}
              </div>
            </TooltipContent>
          </Tooltip>
        )}
        {summary.actor}
      </span>
      {summary.detail && <span className="text-xs text-muted">{summary.detail}</span>}
    </div>
  );
};

export const CertificateOverviewSection = ({ certificateId, pendingActionBadges }: Props) => {
  const { orgId } = useParams({
    from: "/_authenticate/_inject-org-details/_org-layout/organizations/$orgId/cert-manager/_cert-manager-layout/certificates/$certificateId"
  });
  const { data: certificateData, isLoading } = useGetCertificateById(certificateId);
  const certificate = certificateData?.certificate;

  if (isLoading) {
    return (
      <div className="flex w-full flex-col gap-5 lg:max-w-[24rem]">
        <Card>
          <CardContent className="flex items-center justify-center py-8">
            <p className="text-sm text-muted">Loading...</p>
          </CardContent>
        </Card>
      </div>
    );
  }

  if (!certificate) {
    return null;
  }

  const { variant: expiryVariant, label: expiryLabel } = getCertValidUntilBadgeDetails(
    certificate.notAfter
  );
  const displayStatus = getCertificateDisplayStatus(certificate);
  const revocationReasonName =
    certificate.revocationReason !== null && certificate.revocationReason !== undefined
      ? crlReasonCodeToNameMap[certificate.revocationReason]
      : undefined;
  const revokedAtNote = getRevokedAtNote(certificate.revokedVia);

  const showCaLink = certificate.caId && certificate.caName && certificate.caType === "internal";
  const providerReference = getProviderReference(certificate.externalMetadata);

  return (
    <div className="flex w-full flex-col gap-5 lg:max-w-[24rem]">
      <Card>
        <CardHeader className="border-b">
          <CardTitle>Overview</CardTitle>
          <CardDescription>Certificate overview</CardDescription>
        </CardHeader>
        <CardContent>
          <DetailGroup>
            <Detail>
              <DetailLabel>Common Name</DetailLabel>
              <DetailValue>
                {certificate.commonName || <span className="text-muted">—</span>}
              </DetailValue>
            </Detail>
            <Detail>
              <DetailLabel>Certificate ID</DetailLabel>
              <DetailValue className="flex items-center gap-2 font-mono text-xs">
                {certificate.id}
                <CopyButton value={certificate.id} ariaLabel="Copy certificate ID" />
              </DetailValue>
            </Detail>
            <Detail>
              <DetailLabel>Order ID</DetailLabel>
              <DetailValue className="flex items-center gap-2 font-mono text-xs">
                {certificate.orderId ? (
                  <>
                    {certificate.orderId}
                    <CopyButton value={certificate.orderId} ariaLabel="Copy order ID" />
                  </>
                ) : (
                  <span className="text-muted">—</span>
                )}
              </DetailValue>
            </Detail>
            <Detail>
              <DetailLabel>Status</DetailLabel>
              <DetailValue>
                <div className="flex items-center gap-1">
                  {displayStatus.status === CertStatus.ACTIVE ? (
                    <Badge variant={expiryVariant}>{expiryLabel}</Badge>
                  ) : (
                    <Badge variant={displayStatus.variant}>{displayStatus.label}</Badge>
                  )}
                  {certificate.deletedAt && certificate.status === CertStatus.REVOKED && (
                    <Badge variant="danger">Revoked</Badge>
                  )}
                  {pendingActionBadges}
                </div>
              </DetailValue>
            </Detail>
            {certificate.status === CertStatus.REVOKED && (
              <>
                <Detail>
                  <DetailLabel>Revoked By</DetailLabel>
                  <DetailValue>
                    <CertificateChangeValue
                      change={{
                        actorType: certificate.revokedByActorType,
                        actorId: certificate.revokedByActorId,
                        actorName: certificate.revokedByActorName,
                        via: certificate.revokedVia
                      }}
                    />
                  </DetailValue>
                </Detail>
                {certificate.revokedAt && (
                  <Detail>
                    <DetailLabel>Revoked At</DetailLabel>
                    <DetailValue>
                      <div className="flex items-center gap-1.5">
                        <UtcDateWithLocalTooltip date={certificate.revokedAt} />
                        {revokedAtNote && (
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <button
                                type="button"
                                className="inline-flex shrink-0 rounded-sm text-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                                aria-label={revokedAtNote}
                              >
                                <InfoIcon className="size-3.5" />
                              </button>
                            </TooltipTrigger>
                            <TooltipContent className="max-w-xs">{revokedAtNote}</TooltipContent>
                          </Tooltip>
                        )}
                      </div>
                    </DetailValue>
                  </Detail>
                )}
                {revocationReasonName && (
                  <Detail>
                    <DetailLabel>Revocation Reason</DetailLabel>
                    <DetailValue>{revocationReasonName}</DetailValue>
                  </Detail>
                )}
              </>
            )}
            {certificate.renewedByCertificateId && (
              <>
                <Detail>
                  <DetailLabel>Renewal Requested By</DetailLabel>
                  <DetailValue>
                    <CertificateChangeValue
                      change={{
                        actorType: certificate.renewedByActorType,
                        actorId: certificate.renewedByActorId,
                        actorName: certificate.renewedByActorName,
                        via: certificate.renewedVia
                      }}
                    />
                  </DetailValue>
                </Detail>
                {certificate.renewedAt && (
                  <Detail>
                    <DetailLabel>Renewed At</DetailLabel>
                    <DetailValue>
                      <UtcDateWithLocalTooltip date={certificate.renewedAt} />
                    </DetailValue>
                  </Detail>
                )}
              </>
            )}
            {certificate.deletedAt && (
              <>
                <Detail>
                  <DetailLabel>Deleted By</DetailLabel>
                  <DetailValue>
                    <CertificateChangeValue
                      change={{
                        actorType: certificate.deletedByActorType,
                        actorId: certificate.deletedByActorId,
                        actorName: certificate.deletedByActorName,
                        via: certificate.deletedVia
                      }}
                    />
                  </DetailValue>
                </Detail>
                <Detail>
                  <DetailLabel>Deleted At</DetailLabel>
                  <DetailValue>{formatDateUTC(certificate.deletedAt)}</DetailValue>
                </Detail>
              </>
            )}
            <Detail>
              <DetailLabel>Serial Number</DetailLabel>
              <DetailValue className="flex items-center gap-2 font-mono text-xs">
                {certificate.serialNumber.toUpperCase()}
                <CopyButton
                  value={certificate.serialNumber.toUpperCase()}
                  ariaLabel="Copy serial number"
                />
              </DetailValue>
            </Detail>
            <Detail>
              <DetailLabel>Not Before</DetailLabel>
              <DetailValue>
                {certificate.notBefore ? (
                  <UtcDateWithLocalTooltip date={certificate.notBefore} />
                ) : (
                  <span className="text-muted">—</span>
                )}
              </DetailValue>
            </Detail>
            <Detail>
              <DetailLabel>Not After</DetailLabel>
              <DetailValue>
                {certificate.notAfter ? (
                  <UtcDateWithLocalTooltip date={certificate.notAfter} />
                ) : (
                  <span className="text-muted">—</span>
                )}
              </DetailValue>
            </Detail>
          </DetailGroup>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="border-b">
          <CardTitle>Issuance</CardTitle>
          <CardDescription>Certificate authority and profile information</CardDescription>
        </CardHeader>
        <CardContent>
          <DetailGroup>
            <Detail>
              <DetailLabel>Certificate Authority</DetailLabel>
              <DetailValue>
                {showCaLink && (
                  <Link
                    to="/organizations/$orgId/cert-manager/ca/$caId"
                    params={{ orgId, caId: certificate.caId }}
                    className="inline-flex items-center gap-1 underline"
                  >
                    {certificate.caName}
                    <ExternalLinkIcon className="size-3.5 text-muted" />
                  </Link>
                )}
                {!showCaLink &&
                  (certificate.caName || certificate.discoveryMetadata?.issuerCommonName || (
                    <span className="text-muted">—</span>
                  ))}
              </DetailValue>
            </Detail>
            {!certificate.caId && certificate.discoveryMetadata?.issuerOrganization && (
              <Detail>
                <DetailLabel>Issuer Organization</DetailLabel>
                <DetailValue>{certificate.discoveryMetadata.issuerOrganization}</DetailValue>
              </Detail>
            )}
            {certificate.applicationId && certificate.applicationName && (
              <Detail>
                <DetailLabel>Application</DetailLabel>
                <DetailValue>
                  <Link
                    to="/organizations/$orgId/cert-manager/applications/$applicationName"
                    params={{
                      orgId,
                      applicationName: certificate.applicationName
                    }}
                    className="inline-flex items-center gap-1 underline"
                  >
                    {certificate.applicationName}
                    <ExternalLinkIcon className="size-3.5 text-muted" />
                  </Link>
                </DetailValue>
              </Detail>
            )}
            <Detail>
              <DetailLabel>Profile</DetailLabel>
              <DetailValue>
                {certificate.profileName || <span className="text-muted">—</span>}
              </DetailValue>
            </Detail>
            {providerReference && (
              <>
                <Detail>
                  <DetailLabel>Provider</DetailLabel>
                  <DetailValue>{providerReference.provider}</DetailValue>
                </Detail>
                {providerReference.references.map((reference) => (
                  <Detail key={reference.label}>
                    <DetailLabel>{reference.label}</DetailLabel>
                    <DetailValue className="font-mono">{reference.value}</DetailValue>
                  </Detail>
                ))}
              </>
            )}
            <Detail>
              <DetailLabel>Source</DetailLabel>
              <DetailValue>
                <Badge
                  variant={
                    certificate.source === CertSource.Discovered
                      ? "info"
                      : certificate.source === CertSource.Imported
                        ? "neutral"
                        : "project"
                  }
                >
                  {getCertSourceLabel(certificate.source ?? null)}
                </Badge>
              </DetailValue>
            </Detail>
            {certificate.renewedFromCertificateId && (
              <Detail>
                <DetailLabel>Renewed From</DetailLabel>
                <DetailValue>
                  <Link
                    to="/organizations/$orgId/cert-manager/certificates/$certificateId"
                    params={{
                      orgId,
                      certificateId: certificate.renewedFromCertificateId
                    }}
                    className="inline-flex items-center gap-1 underline"
                  >
                    {
                      getCertificateDisplayName(
                        certificate,
                        64,
                        certificate.renewedFromCertificateId
                      ).displayName
                    }
                    <ExternalLinkIcon className="size-3.5 text-muted" />
                  </Link>
                </DetailValue>
              </Detail>
            )}
            {certificate.renewedByCertificateId && (
              <Detail>
                <DetailLabel>Replaced By</DetailLabel>
                <DetailValue>
                  <Link
                    to="/organizations/$orgId/cert-manager/certificates/$certificateId"
                    params={{
                      orgId,
                      certificateId: certificate.renewedByCertificateId
                    }}
                    className="inline-flex items-center gap-1 underline"
                  >
                    {
                      getCertificateDisplayName(certificate, 64, certificate.renewedByCertificateId)
                        .displayName
                    }
                    <ExternalLinkIcon className="size-3.5 text-muted" />
                  </Link>
                </DetailValue>
              </Detail>
            )}
          </DetailGroup>
        </CardContent>
      </Card>

      <CertificateMetadataSection certificateId={certificateId} />
    </div>
  );
};
