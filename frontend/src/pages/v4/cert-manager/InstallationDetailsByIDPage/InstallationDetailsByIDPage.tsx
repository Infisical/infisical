import { useState } from "react";
import { Alert, AlertDescription, AlertTitle } from "@infisical/cipher/ui/alert";
import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import { Card } from "@infisical/cipher/ui/card";
import { DataTable, type DataTableColumn } from "@infisical/cipher/ui/data-table";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from "@infisical/cipher/ui/dropdown-menu";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Icon } from "@infisical/cipher/ui/icon";
import { DetailLayout, Stack } from "@infisical/cipher/ui/layout";
import { DataList } from "@infisical/cipher/ui/list";
import { Loader } from "@infisical/cipher/ui/loader";
import { PageHeader } from "@infisical/cipher/ui/page-header";
import { RowLink } from "@infisical/cipher/ui/row-link";
import { TooltipProvider } from "@infisical/cipher/ui/tooltip";
import { useParams } from "@tanstack/react-router";

import { PageTitle } from "@app/components/PageTitle";
import {
  ProjectPermissionPkiCertificateInstallationActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import { getCertValidUntilBadgeDetails } from "@app/helpers/certificateTable";
import { AppConnection } from "@app/hooks/api/appConnections/enums";
import { CertStatus } from "@app/hooks/api/certificates/enums";
import {
  PkiCertificateFileFormatLabels,
  PkiInstallationLocationType,
  PkiKeystoreStatus,
  type TPkiInstallation,
  type TPkiInstallationCert,
  WindowsCertificateStoreLabels
} from "@app/hooks/api/pkiDiscovery/types";

import { saved } from "../../access/toast";
import { AccessRestricted, Muted, projectPermission, RESTRICTED } from "../../access/ui";
import { copyText } from "../../clipboard";
import { isMissingResource, LoadFailed } from "../../components/load-failed";
import { ProviderLabel } from "../../components/provider-label";
import { useV4Adapter } from "../../data/adapters";
import { certificateHref, orgHref, useGo, v4Path } from "../../links";
import { useCertManagerProjectId } from "../components/certificate";
import {
  awsServiceLabel,
  canSetKeystorePassword,
  DeleteInstallationDialog,
  installationName,
  installationTypeLabel,
  isCloudInstallation,
  isHostFileInstallation,
  isKubernetesSecretInstallation,
  isStoreInstallation,
  KeystorePasswordDialog,
  KeystoreStatusBadge,
  passwordActionLabel,
  RESCAN_POLL_INTERVAL_MS,
  RESCAN_POLL_TIMEOUT_MS,
  storePath,
  timestamp,
  UnattachedBadge,
  useDiscoveryAccess
} from "../DiscoveryPage/discovery-shared";

const routeId = v4Path(
  "/organizations/$orgId/cert-manager/discovery/installations/$installationId"
);

const expiryTone = { success: "ok", warning: "warn", danger: "bad" } as const;

const dash = <Muted>-</Muted>;

const detailItems = (installation: TPkiInstallation) => {
  const { locationDetails } = installation;
  const endpoint = locationDetails.fqdn || locationDetails.ipAddress;
  const isHostFile = isHostFileInstallation(installation);
  const isStore = isStoreInstallation(installation);
  const isKubernetesSecret = isKubernetesSecretInstallation(installation);
  const isCloud = isCloudInstallation(installation);
  const service = awsServiceLabel(locationDetails.awsService);
  const items: (readonly [string, React.ReactNode])[] = [
    ["Name", installation.name || dash],
    [
      "Type",
      <Badge key="type" tone="soft">
        {installationTypeLabel(installation)}
      </Badge>
    ]
  ];
  if (isCloud)
    items.push(
      [
        "Service",
        service ? (
          <ProviderLabel key="service" kind="app-connection" value={AppConnection.AWS}>
            {service}
          </ProviderLabel>
        ) : (
          dash
        )
      ],
      ["ARN", locationDetails.arn ? <code key="arn">{locationDetails.arn}</code> : dash],
      [
        "Account",
        locationDetails.accountId ? <code key="account">{locationDetails.accountId}</code> : dash
      ],
      ["Region", locationDetails.region ? <code key="region">{locationDetails.region}</code> : dash]
    );
  if (isKubernetesSecret)
    items.push(
      ["Cluster", locationDetails.clusterName || dash],
      ["Cluster ID", <code key="cluster-id">{locationDetails.clusterId}</code>],
      ["Namespace", <code key="namespace">{locationDetails.namespace}</code>],
      ["Secret", <code key="secret">{locationDetails.secretName}</code>],
      ["Connection", installation.connection?.name || dash]
    );
  if (isStore)
    items.push(
      ["Host", locationDetails.hostname || dash],
      ["Address", locationDetails.hostIdentifier || dash],
      [
        "Certificate store",
        (locationDetails.storeName && WindowsCertificateStoreLabels[locationDetails.storeName]) ||
          locationDetails.storeName ||
          dash
      ],
      ["Path", <code key="path">{storePath(installation)}</code>],
      ["Private key", locationDetails.hasPrivateKey ? "Present" : "Not present"],
      ["Connection", installation.connection?.name || dash]
    );
  if (isHostFile) {
    items.push(
      ["Host", locationDetails.hostname || dash],
      ["Address", locationDetails.hostIdentifier || dash],
      ["Path", <code key="path">{locationDetails.filePath}</code>],
      ["Connection", installation.connection?.name || dash]
    );
    if (locationDetails.format)
      items.push(["Format", PkiCertificateFileFormatLabels[locationDetails.format]]);
  }
  if (installation.locationType === PkiInstallationLocationType.Keystore) {
    let password: React.ReactNode = <Muted>Not needed</Muted>;
    if (
      installation.metadata?.keystoreStatus === PkiKeystoreStatus.Locked ||
      installation.metadata?.keystoreStatus === PkiKeystoreStatus.PasswordFailed
    )
      password = <KeystoreStatusBadge installation={installation} />;
    else if (installation.hasKeystorePassword)
      password = (
        <Badge tone="ok" dot>
          Set
        </Badge>
      );
    items.push(["Keystore password", password]);
  }
  if (endpoint && !isHostFile && !isStore && !isKubernetesSecret && !isCloud)
    items.push([
      "Endpoint",
      <code key="endpoint">{`${endpoint}${locationDetails.port ? `:${locationDetails.port}` : ""}`}</code>
    ]);
  if (locationDetails.gatewayName) items.push(["Gateway", locationDetails.gatewayName]);
  items.push(
    ["Last seen by", installation.discoveryName || dash],
    ["Last seen", timestamp(installation.lastSeenAt)],
    ["First seen", timestamp(installation.createdAt)]
  );
  return items;
};

const CertificateStatus = ({ cert }: { cert: TPkiInstallationCert }) => {
  if (cert.deletedAt)
    return (
      <Badge tone="outline" dot>
        Deleted
      </Badge>
    );
  if (cert.status === CertStatus.REVOKED)
    return (
      <Badge tone="bad" dot>
        Revoked
      </Badge>
    );
  if (!cert.notAfter)
    return (
      <Badge tone="outline" dot>
        Unknown
      </Badge>
    );
  const { variant, label } = getCertValidUntilBadgeDetails(cert.notAfter);
  return (
    <Badge tone={expiryTone[variant]} dot>
      {label}
    </Badge>
  );
};

const InstallationDetail = ({
  orgId,
  projectId,
  installation,
  onPasswordSaved
}: {
  orgId: string;
  projectId: string;
  installation: TPkiInstallation;
  onPasswordSaved: () => void;
}) => {
  const go = useGo();
  const access = useDiscoveryAccess(projectId);
  const [settingPassword, setSettingPassword] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const listHref = orgHref(orgId, "/cert-manager/discovery?selectedTab=installations");
  const keystoreStatus = installation.metadata?.keystoreStatus;
  const isPasswordSettable = canSetKeystorePassword(installation);
  const deleteBlocked = access.installations(
    ProjectPermissionPkiCertificateInstallationActions.Delete
  )
    ? undefined
    : RESTRICTED;
  const passwordBlocked = access.canRescan ? undefined : RESTRICTED;
  const isLocked =
    keystoreStatus === PkiKeystoreStatus.Locked ||
    keystoreStatus === PkiKeystoreStatus.PasswordFailed;

  const columns: DataTableColumn<TPkiInstallationCert>[] = [
    {
      id: "name",
      header: "SAN / CN",
      primary: true,
      grow: true,
      minWidth: 200,
      text: (cert) => cert.commonName || "N/A",
      render: (cert) => (
        <RowLink link={go.link(certificateHref(orgId, cert.certificateId))}>
          {cert.commonName || "N/A"}
        </RowLink>
      )
    },
    {
      id: "status",
      header: "Status",
      width: 160,
      render: (cert) => <CertificateStatus cert={cert} />
    },
    {
      id: "serial",
      header: "Serial number",
      mono: true,
      width: 200,
      text: (cert) => cert.serialNumber ?? "",
      render: (cert) => cert.serialNumber
    },
    {
      id: "expires",
      header: "Expires",
      width: 120,
      render: (cert) => (cert.notAfter ? timestamp(cert.notAfter).slice(0, 12) : null)
    },
    {
      id: "seen",
      header: "Last seen",
      width: 160,
      render: (cert) => (cert.lastSeenAt ? timestamp(cert.lastSeenAt) : null)
    }
  ];

  return (
    <Stack gap={24}>
      <PageHeader
        breadcrumb={[{ label: "Installations", link: go.link(listHref) }]}
        title={installationName(installation)}
        badges={<UnattachedBadge installation={installation} size="control-sm" />}
        actions={
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button layout="trigger" variant="outline" icon="more">
                More
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem
                onSelect={async () => {
                  if (await copyText(installation.id)) saved("Installation ID copied");
                }}
              >
                <Icon name="copy" />
                Copy installation ID
              </DropdownMenuItem>
              {isPasswordSettable && (
                <DropdownMenuItem
                  disabledReason={passwordBlocked}
                  onSelect={() => setSettingPassword(true)}
                >
                  <Icon name="key" />
                  {passwordActionLabel(installation)}
                </DropdownMenuItem>
              )}
              <DropdownMenuSeparator />
              <DropdownMenuItem
                variant="destructive"
                disabledReason={deleteBlocked}
                onSelect={() => setDeleting(true)}
              >
                <Icon name="trash" />
                Delete installation
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        }
      />
      {keystoreStatus === PkiKeystoreStatus.PasswordFailed && (
        <Alert tone="bad">
          <AlertTitle>The saved password did not open this keystore</AlertTitle>
          <AlertDescription>
            {installation.metadata?.lastError ||
              "Change the password and the file is scanned again."}
          </AlertDescription>
        </Alert>
      )}
      {keystoreStatus !== PkiKeystoreStatus.PasswordFailed && installation.metadata?.lastError && (
        <Alert tone="warn">
          <AlertTitle>The last read of this file failed</AlertTitle>
          <AlertDescription>{installation.metadata.lastError}</AlertDescription>
        </Alert>
      )}
      <DetailLayout
        asideLabel="Installation details"
        aside={
          <Card variant="framed" title="Details">
            <DataList variant="props" density="compact" items={detailItems(installation)} />
          </Card>
        }
      >
        <Card variant="framed" flush title="Discovered certificates">
          <DataTable
            label="Discovered certificates"
            rows={installation.certificates ?? []}
            columns={columns}
            getRowId={(cert) => cert.id}
            rowLabel={(cert) => cert.commonName || cert.certificateId}
            isRowMuted={(cert) => Boolean(cert.deletedAt)}
            empty={
              isLocked ? (
                <EmptyState
                  size="sm"
                  icon="lock"
                  title={
                    keystoreStatus === PkiKeystoreStatus.Locked
                      ? "This keystore needs a password before its certificates can be read"
                      : "The certificates in this keystore can be read once the right password is saved"
                  }
                  actions={
                    <Button
                      variant="outline"
                      icon="key"
                      disabledReason={passwordBlocked}
                      onClick={() => setSettingPassword(true)}
                    >
                      {passwordActionLabel(installation)}
                    </Button>
                  }
                />
              ) : (
                <EmptyState size="sm" icon="cert" title="No certificates found" />
              )
            }
          />
        </Card>
      </DetailLayout>
      <KeystorePasswordDialog
        installation={settingPassword ? installation : undefined}
        projectId={projectId}
        onClose={() => setSettingPassword(false)}
        onSaved={onPasswordSaved}
      />
      <DeleteInstallationDialog
        installation={deleting ? installation : undefined}
        projectId={projectId}
        onClose={() => setDeleting(false)}
        onDeleted={() => go(listHref)}
      />
    </Stack>
  );
};

const Page = () => {
  const { orgId, installationId } = useParams({ from: routeId });
  const { projectId, isPending: isResolving } = useCertManagerProjectId(orgId);
  const access = useDiscoveryAccess(projectId ?? "");
  const [pendingRescan, setPendingRescan] = useState<{
    previousCheckedAt?: string;
    startedAt: number;
  } | null>(null);
  const installationQuery = useV4Adapter("pkiDiscovery").useInstallation(
    { installationId },
    {
      refetchInterval: (current) =>
        pendingRescan &&
        current?.metadata?.lastCheckedAt === pendingRescan.previousCheckedAt &&
        Date.now() - pendingRescan.startedAt < RESCAN_POLL_TIMEOUT_MS
          ? RESCAN_POLL_INTERVAL_MS
          : false
    }
  );
  const installation = installationQuery.data;
  if (isResolving || access.isPending || installationQuery.isPending)
    return <Loader size="page" label="Loading installation" />;
  if (!access.installations(ProjectPermissionPkiCertificateInstallationActions.Read))
    return (
      <AccessRestricted
        missing={[
          projectPermission(
            ProjectPermissionPkiCertificateInstallationActions.Read,
            ProjectPermissionSub.PkiCertificateInstallations
          )
        ]}
      />
    );
  if (!installation && installationQuery.error && !isMissingResource(installationQuery.error))
    return <LoadFailed title="Couldn't load this installation" query={installationQuery} />;
  if (!installation || !projectId)
    return (
      <EmptyState
        icon="server"
        title="Installation not found"
        description="It may have been deleted, or you may not have access to it."
        actions={
          <Button variant="outline" asChild>
            <a href={orgHref(orgId, "/cert-manager/discovery?selectedTab=installations")}>
              Back to installations
            </a>
          </Button>
        }
      />
    );
  return (
    <InstallationDetail
      orgId={orgId}
      projectId={projectId}
      installation={installation}
      onPasswordSaved={() =>
        setPendingRescan({
          previousCheckedAt: installation.metadata?.lastCheckedAt,
          startedAt: Date.now()
        })
      }
    />
  );
};

export const InstallationDetailsByIDPage = () => (
  <TooltipProvider>
    <PageTitle title="Installation" />
    <Page />
  </TooltipProvider>
);
