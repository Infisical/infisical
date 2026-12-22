import { useState } from "react";
import { Alert } from "@infisical/cipher/ui/alert";
import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import { Card } from "@infisical/cipher/ui/card";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from "@infisical/cipher/ui/dropdown-menu";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Icon } from "@infisical/cipher/ui/icon";
import { DetailLayout, Grid, Inline, Stack } from "@infisical/cipher/ui/layout";
import { Link } from "@infisical/cipher/ui/link";
import { DataList, type DataListItem, List, ListRow } from "@infisical/cipher/ui/list";
import { Loader } from "@infisical/cipher/ui/loader";
import { PageHeader } from "@infisical/cipher/ui/page-header";
import { SmallText } from "@infisical/cipher/ui/text";
import { TooltipProvider, TooltipText } from "@infisical/cipher/ui/tooltip";
import { useParams, useSearch } from "@tanstack/react-router";
import { formatDistanceToNow } from "date-fns";

import { PageTitle } from "@app/components/PageTitle";
import { customExtensionLabelFor } from "@app/helpers/certificateConstants";
import { COMPOSITE_PKCS12_BLOCK, isCompositeCertificate } from "@app/helpers/certificatePem";
import {
  getCertificateChangeSummary,
  getCertSourceLabel,
  getProviderReference,
  getRevokedAtNote
} from "@app/helpers/certificateTable";
import { CaType, InternalCaType } from "@app/hooks/api/ca/enums";
import type { TUnifiedCertificateAuthority } from "@app/hooks/api/ca/types";
import {
  certKeyAlgorithmToNameMap,
  certSignatureAlgorithmToNameMap,
  crlReasonCodeToNameMap,
  EXTENDED_KEY_USAGES_OPTIONS,
  KEY_USAGES_OPTIONS
} from "@app/hooks/api/certificates/constants";
import { type CertKeyAlgorithm, CertStatus } from "@app/hooks/api/certificates/enums";
import type { TCertificate } from "@app/hooks/api/certificates/types";
import { PkiDiscoveryType, type TPkiInstallation } from "@app/hooks/api/pkiDiscovery/types";
import { camelCaseToSpaces, toTitleCase } from "@app/lib/fn/string";

import { failed, saved } from "../../access/toast";
import { isMissingResource, listState, LoadFailed } from "../../components/load-failed";
import { ProviderLabel } from "../../components/provider-label";
import { useV4Adapter } from "../../data/adapters";
import type { V4RefetchableQuery } from "../../data/contract";
import { certificateHref, orgHref, useGo } from "../../links";
import { TruncatedValue } from "../../networking/truncated-value";
import { PROVIDER_CONNECTION } from "../CertificateAuthoritiesPage/external-ca-sheet";
import {
  altNamesOf,
  approvalRequestHref,
  certificateBlocks,
  certificateName,
  CertificateStatusBadge,
  DeleteCertificateDialog,
  ExpiryBadge,
  RevokeCertificateDialog,
  shortDate,
  type CertificateApprovals,
  useCertificateApprovals,
  useCertificateReasons,
  useCertManagerProjectId
} from "../components/certificate";
import {
  ExportCertificateDialog,
  useExportCertificate,
  usePkcs12Block
} from "../components/certificate-export";
import { exportFormatLabel } from "../components/certificate-export-format";
import { CertificatePartsDialog } from "../components/certificate-parts-dialog";
import { AutoRenewalDialog } from "../components/certificate-requests/auto-renewal-dialog";
import { RenewCertificateSheet } from "../components/certificate-requests/renew-sheet";
import {
  DiscoveryTypeIcon,
  endpointOf as discoveryEndpointOf,
  installationTypeLabel,
  isCloudInstallation,
  UnattachedBadge
} from "../DiscoveryPage/discovery-shared";
import { CertificateMetadataCard } from "./certificate-metadata";
import { CertificateSyncsDialog } from "./certificate-syncs";

const usageKey = (usage: string) => usage.replace(/_/g, "").toLowerCase();

const usageLabels: Record<string, string> = Object.fromEntries(
  [...KEY_USAGES_OPTIONS, ...EXTENDED_KEY_USAGES_OPTIONS].map(({ value, label }) => [
    usageKey(value),
    label
  ])
);

const usagesOf = (usages?: string[]) =>
  usages?.length
    ? usages
        .map(
          (usage) =>
            usageLabels[usageKey(usage)] ?? toTitleCase(camelCaseToSpaces(usage).replace(/_/g, " "))
        )
        .join(", ")
    : "None";

const algorithmLabel = (algorithm?: string | null) =>
  (algorithm && certKeyAlgorithmToNameMap[algorithm as CertKeyAlgorithm]) || algorithm || "None";

const chainOf = (cert: TCertificate, authorities: TUnifiedCertificateAuthority[]) => {
  const byId = new Map(authorities.map((ca) => [ca.id, ca]));
  const chain: TUnifiedCertificateAuthority[] = [];
  const seen = new Set<string>();
  let next = byId.get(cert.caId);
  while (next && !seen.has(next.id)) {
    chain.push(next);
    seen.add(next.id);
    const parentId = next.type === CaType.INTERNAL ? next.configuration.parentCaId : undefined;
    next = parentId ? byId.get(parentId) : undefined;
  }
  return chain;
};

const caMeta = (ca: TUnifiedCertificateAuthority) => {
  if (ca.type !== CaType.INTERNAL) return "External certificate authority";
  const role = ca.configuration.type === InternalCaType.ROOT ? "Root" : "Intermediate";
  return ca.configuration.notAfter
    ? `${role}, expires ${shortDate(ca.configuration.notAfter)}`
    : role;
};

export const CertificateChain = ({
  cert,
  orgId,
  authoritiesQuery
}: {
  cert: TCertificate;
  orgId: string;
  authoritiesQuery: V4RefetchableQuery<TUnifiedCertificateAuthority[]>;
}) => {
  const name = certificateName(cert);
  const org = orgHref(orgId, "/cert-manager");
  return (
    <List
      label="Certificate chain"
      title="Certificate chain"
      size="sm"
      {...listState(authoritiesQuery, {
        failedTitle: "Couldn't load the certificate chain",
        media: "bare",
        empty: null
      })}
      loadingRows={1}
    >
      {authoritiesQuery.data && (
        <>
          <ListRow
            value="leaf"
            label={name}
            media={<Icon name="cert" />}
            title={name}
            meta="This certificate"
          />
          {chainOf(cert, authoritiesQuery.data).map((ca) => (
            <ListRow
              key={ca.id}
              value={ca.id}
              label={ca.name}
              media={<Icon name="building" />}
              title={ca.name}
              meta={caMeta(ca)}
              href={`${org}/ca/${ca.id}`}
            />
          ))}
        </>
      )}
    </List>
  );
};

const endpointOf = (installation: TPkiInstallation) => {
  if (isCloudInstallation(installation)) return discoveryEndpointOf(installation);
  const details = installation.locationDetails;
  if (details.secretName) return `${details.namespace}/${details.secretName}`;
  const host = details.fqdn ?? details.ipAddress ?? details.hostname ?? details.filePath ?? "";
  return details.port ? `${host}:${details.port}` : host;
};

export const CertificateInstallations = ({
  orgId,
  projectId,
  certificateId
}: {
  orgId: string;
  projectId: string;
  certificateId: string;
}) => {
  const installations = useV4Adapter("certificates").useInstallations({
    projectId,
    certificateId
  });
  const org = orgHref(orgId, "/cert-manager");
  return (
    <List
      label="Installations"
      title="Installations"
      size="sm"
      {...listState(installations, {
        failedTitle: "Couldn't load installations",
        media: "bare",
        empty: (
          <EmptyState
            size="sm"
            media="bare"
            icon="search"
            title="Not found on any host yet"
            description="Discovery scans list the hosts that serve this certificate."
          />
        )
      })}
      loadingRows={2}
    >
      {(installations.data?.installations ?? []).map((host) => (
        <ListRow
          key={host.id}
          value={host.id}
          label={host.name ?? endpointOf(host)}
          media={
            isCloudInstallation(host) ? (
              <DiscoveryTypeIcon type={PkiDiscoveryType.AwsAcm} />
            ) : (
              <Icon name="server" />
            )
          }
          title={host.name ?? endpointOf(host)}
          badge={<UnattachedBadge installation={host} />}
          description={[
            installationTypeLabel(host),
            host.locationDetails.arn ?? endpointOf(host),
            host.locationDetails.gatewayName
          ]
            .filter(Boolean)
            .join(", ")}
          meta={`Seen ${formatDistanceToNow(new Date(host.lastSeenAt), { addSuffix: true })}`}
          href={`${org}/discovery/installations/${host.id}`}
        />
      ))}
    </List>
  );
};

const LinkedCertificate = ({
  orgId,
  certificateId,
  applicationName
}: {
  orgId: string;
  certificateId: string;
  applicationName?: string;
}) => {
  // Without the name the link shows the certificate's ID, which still names and opens the same certificate.
  // query-error-handled: the ID fallback is accurate, and the linked page shows its own load failure or not found.
  const { data } = useV4Adapter("certificates").useCertificate(certificateId);
  return (
    <Link underline="always" href={certificateHref(orgId, certificateId, { applicationName })}>
      {data?.certificate ? certificateName(data.certificate) : certificateId}
    </Link>
  );
};

const DownloadMenu = ({
  cert,
  projectId,
  block
}: {
  cert: TCertificate;
  projectId: string;
  block?: string;
}) => {
  const [exportingPkcs12, setExportingPkcs12] = useState(false);
  const exporter = useExportCertificate();
  const keyBlock = usePkcs12Block(cert, projectId);
  const pkcs12Block =
    keyBlock ?? (isCompositeCertificate(cert) ? COMPOSITE_PKCS12_BLOCK : undefined);
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            layout="trigger"
            variant="primary"
            icon="download"
            loading={exporter.isPending}
            disabledReason={block}
          >
            Download
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onSelect={() => exporter.download(cert, "pem")}>
            {exportFormatLabel.pem}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => exporter.download(cert, "chain")}>
            {exportFormatLabel.chain}
          </DropdownMenuItem>
          <DropdownMenuItem
            disabledReason={keyBlock}
            onSelect={() => exporter.download(cert, "key")}
          >
            {exportFormatLabel.key}
          </DropdownMenuItem>
          <DropdownMenuItem disabledReason={pkcs12Block} onSelect={() => setExportingPkcs12(true)}>
            {exportFormatLabel.pkcs12}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <ExportCertificateDialog
        cert={exportingPkcs12 ? cert : undefined}
        projectId={projectId}
        initialFormat="pkcs12"
        onClose={() => setExportingPkcs12(false)}
      />
    </>
  );
};

const applicationHref = (orgId: string, applicationName: string) =>
  orgHref(
    orgId,
    `/cert-manager/applications/${encodeURIComponent(applicationName)}?selectedTab=certificates`
  );

const backCrumbOf = (orgId: string, applicationName?: string, fromHsmConnector?: string) => {
  const org = orgHref(orgId, "/cert-manager");
  if (applicationName)
    return { label: applicationName, href: applicationHref(orgId, applicationName) };
  if (fromHsmConnector)
    return { label: "HSM connector", href: `${org}/hsm-connectors/${fromHsmConnector}` };
  return { label: "Inventory", href: `${org}/inventory` };
};

const when = (condition: unknown, item: DataListItem): DataListItem[] => (condition ? [item] : []);

// In UTC, like the certificate's validity dates, so the day shown doesn't depend on the viewer's time zone.
const dateTime = (value?: string | null) => {
  if (!value) return "None";
  const iso = new Date(value).toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
};

const ChangeValue = ({ change }: { change: Parameters<typeof getCertificateChangeSummary>[0] }) => {
  const summary = getCertificateChangeSummary(change);
  if (!summary) return <SmallText muted>Not recorded</SmallText>;
  const kindLabel = summary.actorKind === "machine-identity" ? "Machine identity" : "User";
  return (
    <Stack gap={2}>
      <Inline gap={6} align="center">
        {summary.actorKind && (
          <TooltipProvider>
            <TooltipText
              className="inline-flex"
              content={
                <Stack gap={0}>
                  <span>{kindLabel}</span>
                  {summary.actorId && <code>{summary.actorId}</code>}
                </Stack>
              }
            >
              <Icon
                name={summary.actorKind === "machine-identity" ? "machine" : "user"}
                size={14}
                label={kindLabel}
              />
            </TooltipText>
          </TooltipProvider>
        )}
        <span>{summary.actor}</span>
      </Inline>
      {summary.detail && <SmallText muted>{summary.detail}</SmallText>}
    </Stack>
  );
};

// Who revoked or deleted the certificate, when, and how.
const statusChangeItems = (cert: TCertificate): DataListItem[] => {
  const revokedAtNote = getRevokedAtNote(cert.revokedVia);
  const revocationReason =
    cert.revocationReason !== undefined && cert.revocationReason !== null
      ? crlReasonCodeToNameMap[cert.revocationReason]
      : undefined;
  return [
    ...(cert.status === CertStatus.REVOKED
      ? [
          [
            "Revoked by",
            <ChangeValue
              key="revoked-by"
              change={{
                actorType: cert.revokedByActorType,
                actorId: cert.revokedByActorId,
                actorName: cert.revokedByActorName,
                via: cert.revokedVia
              }}
            />
          ] as DataListItem,
          ...when(cert.revokedAt, [
            "Revoked at",
            <Inline key="revoked-at" gap={6} align="center">
              <span>{dateTime(cert.revokedAt)}</span>
              {revokedAtNote && (
                <TooltipProvider>
                  <TooltipText className="inline-flex" content={revokedAtNote}>
                    <Icon name="info" size={13} label={revokedAtNote} />
                  </TooltipText>
                </TooltipProvider>
              )}
            </Inline>
          ]),
          ...when(revocationReason, ["Revocation reason", revocationReason])
        ]
      : []),
    ...(cert.deletedAt
      ? [
          [
            "Deleted by",
            <ChangeValue
              key="deleted-by"
              change={{
                actorType: cert.deletedByActorType,
                actorId: cert.deletedByActorId,
                actorName: cert.deletedByActorName,
                via: cert.deletedVia
              }}
            />
          ] as DataListItem,
          ["Deleted at", dateTime(cert.deletedAt)] as DataListItem
        ]
      : [])
  ];
};

// Who asked for the renewal that replaced this certificate, and when; shown under the link to the replacement.
const renewalItems = (cert: TCertificate): DataListItem[] => [
  [
    "Renewal requested by",
    <ChangeValue
      key="renewed-by-actor"
      change={{
        actorType: cert.renewedByActorType,
        actorId: cert.renewedByActorId,
        actorName: cert.renewedByActorName,
        via: cert.renewedVia
      }}
    />
  ],
  ...when(cert.renewedAt, ["Renewed at", dateTime(cert.renewedAt)])
];

const overviewItems = (
  cert: TCertificate,
  orgId: string,
  applicationName?: string
): DataListItem[] => [
  ["Common name", cert.commonName || "None"],
  [
    "Serial number",
    <TruncatedValue
      key="serial"
      value={cert.serialNumber}
      copyLabel="Copy serial number to clipboard"
    />
  ],
  ...when(cert.orderId, [
    "Order ID",
    <TruncatedValue key="order" value={cert.orderId ?? ""} copyLabel="Copy order ID to clipboard" />
  ]),
  ["Status", <CertificateStatusBadge key="status" cert={cert} />],
  ...statusChangeItems(cert),
  ["Source", getCertSourceLabel(cert.source ?? null)],
  ["Not before", shortDate(cert.notBefore)],
  [
    "Not after",
    <Inline key="after" gap={8} align="center" wrap>
      {shortDate(cert.notAfter)}
      <ExpiryBadge cert={cert} />
    </Inline>
  ],
  ...when(cert.fingerprints?.sha256, [
    "SHA-256 fingerprint",
    <TruncatedValue
      key="sha256"
      value={cert.fingerprints?.sha256 ?? ""}
      copyLabel="Copy SHA-256 fingerprint to clipboard"
    />
  ]),
  ...when(cert.renewedFromCertificateId, [
    "Renewed from",
    <LinkedCertificate
      key="renewed-from"
      orgId={orgId}
      certificateId={cert.renewedFromCertificateId ?? ""}
      applicationName={applicationName}
    />
  ]),
  ...(cert.renewedByCertificateId
    ? [
        [
          "Replaced by",
          <LinkedCertificate
            key="renewed-by"
            orgId={orgId}
            certificateId={cert.renewedByCertificateId ?? ""}
            applicationName={applicationName}
          />
        ] as DataListItem,
        ...renewalItems(cert)
      ]
    : [])
];

const issuerOf = (cert: TCertificate, org: string) =>
  cert.caId ? (
    <Link key="ca" underline="always" href={`${org}/ca/${cert.caId}`}>
      {cert.caName ?? cert.caId}
    </Link>
  ) : (
    cert.discoveryMetadata?.issuerCommonName || "None"
  );

const providerItems = (cert: TCertificate): DataListItem[] => {
  const providerReference = getProviderReference(cert.externalMetadata);
  if (!providerReference) return [];
  return [
    [
      "Provider",
      <ProviderLabel
        key="provider"
        kind="app-connection"
        value={PROVIDER_CONNECTION[providerReference.caType]}
      >
        {providerReference.provider}
      </ProviderLabel>
    ],
    ...providerReference.references.map((reference): DataListItem => [
      reference.label,
      <TruncatedValue
        key={reference.label}
        value={reference.value}
        copyLabel={`Copy ${reference.label} to clipboard`}
      />
    ])
  ];
};

const issuanceItems = (cert: TCertificate, org: string): DataListItem[] => [
  ["Certificate authority", issuerOf(cert, org)],
  ...when(!cert.caId && cert.discoveryMetadata?.issuerOrganization, [
    "Issuer organization",
    cert.discoveryMetadata?.issuerOrganization
  ]),
  ...providerItems(cert),
  ["Profile", cert.profileName ? <code key="profile">{cert.profileName}</code> : "None"],
  ["Application", cert.applicationName ?? "None"],
  ["Auto renewal", cert.renewBeforeDays ? `${cert.renewBeforeDays} days before expiry` : "Off"]
];

const CertificateAside = ({
  cert,
  orgId,
  applicationName
}: {
  cert: TCertificate;
  orgId: string;
  applicationName?: string;
}) => (
  <Card variant="framed" title="Details">
    <DataList
      variant="props"
      density="compact"
      items={[
        ...overviewItems(cert, orgId, applicationName),
        ...issuanceItems(cert, orgHref(orgId, "/cert-manager"))
      ]}
    />
  </Card>
);

const CertificateActionsMenu = ({
  cert,
  orgId,
  projectId,
  ca,
  blocks,
  approvals,
  applicationName
}: {
  cert: TCertificate;
  orgId: string;
  projectId: string;
  ca?: TUnifiedCertificateAuthority;
  blocks: ReturnType<typeof certificateBlocks>;
  approvals: CertificateApprovals;
  applicationName?: string;
}) => {
  const go = useGo();
  const [revoking, setRevoking] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [renewing, setRenewing] = useState(false);
  const [managingRenewal, setManagingRenewal] = useState(false);
  const [managingSyncs, setManagingSyncs] = useState(false);
  const [exporting, setExporting] = useState(false);
  const updateRenewal = useV4Adapter("certificates").useUpdateRenewalConfig();
  const {
    hasDeletePermission,
    editReason,
    renewReason,
    autoRenewReason,
    syncReason,
    revokeReason,
    deleteReason
  } = useCertificateReasons(cert, projectId, blocks, approvals);
  const isAutoRenewalEnabled = Boolean(cert.renewBeforeDays && cert.renewBeforeDays > 0);
  const disableAutoRenewal = async () => {
    try {
      await updateRenewal.mutateAsync({ certificateId: cert.id, enableAutoRenewal: false });
      saved(`Auto renewal disabled for ${certificateName(cert)}`);
    } catch (error) {
      failed("Failed to disable auto renewal", error);
    }
  };
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button layout="trigger" variant="outline" icon="more">
            More
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem disabledReason={blocks.export} onSelect={() => setExporting(true)}>
            <Icon name="copy" />
            Export certificate
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem disabledReason={renewReason} onSelect={() => setRenewing(true)}>
            <Icon name="sync" />
            Renew now
          </DropdownMenuItem>
          <DropdownMenuItem
            disabledReason={autoRenewReason}
            onSelect={() => setManagingRenewal(true)}
          >
            <Icon name="clock" />
            {isAutoRenewalEnabled ? "Manage auto renewal" : "Enable auto renewal"}
          </DropdownMenuItem>
          {isAutoRenewalEnabled && !blocks.autoRenew && (
            <DropdownMenuItem disabledReason={editReason} onSelect={disableAutoRenewal}>
              <Icon name="x" />
              Disable auto renewal
            </DropdownMenuItem>
          )}
          <DropdownMenuItem disabledReason={syncReason} onSelect={() => setManagingSyncs(true)}>
            <Icon name="link" />
            Manage certificate syncs
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            variant="destructive"
            disabledReason={revokeReason}
            description={revokeReason ? undefined : approvals.revocation.replacesRequestReason}
            onSelect={() => setRevoking(true)}
          >
            <Icon name="x" />
            {approvals.revocation.isApprovalRequired ? "Request revocation" : "Revoke certificate"}
          </DropdownMenuItem>
          <DropdownMenuItem
            variant="destructive"
            disabledReason={deleteReason}
            description={deleteReason ? undefined : approvals.deletion.replacesRequestReason}
            onSelect={() => setDeleting(true)}
          >
            <Icon name="trash" />
            {approvals.deletion.isApprovalRequired ? "Request deletion" : "Delete certificate"}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <CertificatePartsDialog
        cert={exporting ? cert : undefined}
        projectId={projectId}
        onClose={() => setExporting(false)}
      />
      {renewing && (
        <RenewCertificateSheet
          cert={cert}
          applicationName={applicationName}
          canRevoke={hasDeletePermission}
          onClose={() => setRenewing(false)}
        />
      )}
      <AutoRenewalDialog
        cert={managingRenewal ? cert : undefined}
        onClose={() => setManagingRenewal(false)}
      />
      <CertificateSyncsDialog
        open={managingSyncs}
        onOpenChange={setManagingSyncs}
        certificate={cert}
        projectId={projectId}
      />
      <RevokeCertificateDialog
        cert={revoking ? cert : undefined}
        isRevocationApprovalRequired={approvals.revocation.isApprovalRequired}
        onClose={() => setRevoking(false)}
      />
      <DeleteCertificateDialog
        cert={deleting ? cert : undefined}
        ca={ca}
        projectId={projectId}
        isDeletionApprovalRequired={approvals.deletion.isApprovalRequired}
        onClose={() => setDeleting(false)}
        onDeleted={() =>
          go(
            applicationName
              ? applicationHref(orgId, applicationName)
              : orgHref(orgId, "/cert-manager/inventory")
          )
        }
      />
    </>
  );
};

const CustomExtensionsList = ({
  extensions
}: {
  extensions: NonNullable<TCertificate["customExtensions"]>;
}) =>
  extensions.length ? (
    <List label="Custom extensions" title="Custom extensions" size="sm">
      {extensions.map((extension) => {
        const label = customExtensionLabelFor(extension.oid);
        const isNamed = label !== extension.oid;
        return (
          <ListRow
            key={extension.oid}
            value={extension.oid}
            label={label}
            title={isNamed ? label : <code>{extension.oid}</code>}
            description={extension.displayValue ?? extension.value}
            meta={isNamed ? <code>{extension.oid}</code> : undefined}
            badge={extension.critical ? <Badge tone="warn">Critical</Badge> : undefined}
          />
        );
      })}
    </List>
  ) : null;

const CertificateDetail = ({
  cert,
  orgId,
  projectId,
  applicationName,
  fromHsmConnector
}: {
  cert: TCertificate;
  orgId: string;
  projectId: string;
  applicationName?: string;
  fromHsmConnector?: string;
}) => {
  const certificates = useV4Adapter("certificates");
  const authoritiesQuery = certificates.useCertificateAuthorities();
  const parentApplication = applicationName ?? cert.applicationName;
  const issuingCa = authoritiesQuery.data?.find((ca) => ca.id === cert.caId);
  const approvals = useCertificateApprovals(cert.applicationId)(cert);
  const blocks = certificateBlocks(cert, {
    isInventoryView: !parentApplication,
    ca: issuingCa,
    approvals
  });
  const { metadataReason } = useCertificateReasons(cert, projectId, blocks, approvals);
  const pendingNotes = [
    { approval: approvals.revocation, noun: "revocation", pastParticiple: "revoked" },
    { approval: approvals.deletion, noun: "deletion", pastParticiple: "deleted" }
  ].filter(({ approval }) => approval.showsPendingNote && approval.requestId);
  const name = certificateName(cert);
  const sans = altNamesOf(cert);
  return (
    <Stack gap={24}>
      <PageHeader
        breadcrumb={[backCrumbOf(orgId, applicationName, fromHsmConnector)]}
        title={name}
        badges={<CertificateStatusBadge cert={cert} approvals={approvals} size="control-sm" />}
        actions={
          <>
            <CertificateActionsMenu
              cert={cert}
              orgId={orgId}
              projectId={projectId}
              ca={issuingCa}
              blocks={blocks}
              approvals={approvals}
              applicationName={applicationName}
            />
            <DownloadMenu cert={cert} projectId={projectId} block={blocks.export} />
          </>
        }
      />
      <DetailLayout
        asideLabel="Certificate details"
        aside={<CertificateAside cert={cert} orgId={orgId} applicationName={applicationName} />}
        secondary={<CertificateMetadataCard cert={cert} editReason={metadataReason} />}
      >
        {pendingNotes.map(({ approval, noun, pastParticiple }) => (
          <Alert key={noun} tone="warn">
            {`This certificate isn't ${pastParticiple} until its `}
            <Button variant="link" asChild>
              <a href={approvalRequestHref(orgId, approval, applicationName)}>{noun} request</a>
            </Button>
            {" is approved."}
            {approval.replacesRequestReason && ` ${approval.replacesRequestReason}`}
          </Alert>
        ))}
        <Grid min="card" gap={24} style={{ alignItems: "start" }}>
          <Card variant="framed" title="Subject">
            <DataList
              variant="props"
              density="compact"
              items={[
                ["Common name", cert.subject?.commonName || cert.commonName || "None"],
                ["Organization", cert.subject?.organization || "None"],
                ["Organizational unit", cert.subject?.organizationalUnit || "None"],
                ["Locality", cert.subject?.locality || "None"],
                ["State", cert.subject?.state || "None"],
                ["Country", cert.subject?.country || "None"]
              ]}
            />
          </Card>
          <Card variant="framed" title="Extensions">
            <DataList
              variant="props"
              density="compact"
              items={[
                [
                  "Basic constraints",
                  cert.basicConstraints?.isCA ? "Certificate authority" : "Not a CA"
                ],
                ["Path length", cert.basicConstraints?.pathLength ?? "None"],
                ["Key usage", usagesOf(cert.keyUsages)],
                ["Extended key usage", usagesOf(cert.extendedKeyUsages)],
                ["Key algorithm", algorithmLabel(cert.keyAlgorithm)],
                [
                  "Signature algorithm",
                  (cert.signatureAlgorithm &&
                    certSignatureAlgorithmToNameMap[cert.signatureAlgorithm]) ||
                    cert.signatureAlgorithm ||
                    "None"
                ]
              ]}
            />
          </Card>
        </Grid>
        <List
          label="Subject alternative names"
          title="Subject alternative names"
          size="sm"
          empty={
            <EmptyState size="sm" media="bare" icon="cert" title="No subject alternative names" />
          }
        >
          {sans.map((san) => (
            <ListRow key={san} value={san} label={san} title={<code>{san}</code>} meta="DNS name" />
          ))}
        </List>
        <CustomExtensionsList extensions={cert.customExtensions ?? []} />
        <CertificateChain cert={cert} orgId={orgId} authoritiesQuery={authoritiesQuery} />
        <CertificateInstallations orgId={orgId} projectId={projectId} certificateId={cert.id} />
      </DetailLayout>
    </Stack>
  );
};

const CertificateDetails = () => {
  const { orgId, certificateId, applicationName } = useParams({ strict: false }) as {
    orgId: string;
    certificateId: string;
    applicationName?: string;
  };
  const { fromHsmConnector } = useSearch({ strict: false });
  const { projectId, isPending: isResolving } = useCertManagerProjectId(orgId);
  const certificate = useV4Adapter("certificates").useCertificate(certificateId);
  const { data } = certificate;
  if (isResolving || certificate.isPending)
    return <Loader size="page" label="Loading certificate" />;
  if (!data?.certificate && certificate.error && !isMissingResource(certificate.error))
    return <LoadFailed title="Couldn't load this certificate" query={certificate} />;
  if (!data?.certificate || !projectId)
    return (
      <EmptyState
        icon="cert"
        title="Certificate not found"
        description="It may have been deleted, or you may not have access to it."
        actions={
          <Button variant="outline" asChild>
            {applicationName ? (
              <a href={applicationHref(orgId, applicationName)}>Back to {applicationName}</a>
            ) : (
              <a href={orgHref(orgId, "/cert-manager/inventory")}>Back to inventory</a>
            )}
          </Button>
        }
      />
    );
  return (
    <CertificateDetail
      cert={data.certificate}
      orgId={orgId}
      projectId={projectId}
      applicationName={applicationName}
      fromHsmConnector={fromHsmConnector}
    />
  );
};

export const CertificateDetailsByIDPage = () => (
  <>
    <PageTitle title="Certificate" />
    <CertificateDetails />
  </>
);
