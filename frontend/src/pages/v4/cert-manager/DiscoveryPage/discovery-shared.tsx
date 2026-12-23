import { type ReactNode, useState } from "react";
import { useDiscardChangesGuard } from "@infisical/cipher/hooks/use-discard-changes-guard";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  DiscardChangesAlertDialog
} from "@infisical/cipher/ui/alert-dialog";
import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import type { DataTableColumn } from "@infisical/cipher/ui/data-table";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@infisical/cipher/ui/dialog";
import { Field } from "@infisical/cipher/ui/field";
import { Icon } from "@infisical/cipher/ui/icon";
import { Input } from "@infisical/cipher/ui/input";
import { Inline } from "@infisical/cipher/ui/layout";
import { NameLine } from "@infisical/cipher/ui/name-line";
import { SecretInput } from "@infisical/cipher/ui/secret-input";
import { Tooltip } from "@infisical/cipher/ui/tooltip";
import { format } from "date-fns";

import {
  ProjectPermissionPkiCertificateInstallationActions,
  ProjectPermissionPkiDiscoveryActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import { PKI_DISCOVERY_TYPE_MAP } from "@app/helpers/pkiDiscovery";
import {
  PkiCertificateFileFormat,
  PkiCloudLocationKind,
  PkiDiscoveryScanStatus,
  PkiDiscoveryType,
  PkiInstallationLocationType,
  PkiKeystoreStatus,
  type TPkiDiscovery,
  type TPkiDiscoveryScan,
  type TPkiInstallation
} from "@app/hooks/api/pkiDiscovery/types";

import { useProjectPermission } from "../../access/permissions";
import { failed, warned } from "../../access/toast";
import { ProviderIcon } from "../../components/provider-icon";
import { ProviderLabel } from "../../components/provider-label";
import { useV4Adapter } from "../../data/adapters";
import { discoveryStatus } from "./discovery-state";

const MAX_PASSWORD_LENGTH = 1024;

export const timestamp = (value: string) => format(new Date(value), "MMM d, yyyy HH:mm");

export const calendarDate = (value: string) => format(new Date(value), "MMM d, yyyy");

export const isHostFileInstallation = (installation: TPkiInstallation) =>
  installation.locationType === PkiInstallationLocationType.Filesystem ||
  installation.locationType === PkiInstallationLocationType.Keystore;

export const isStoreInstallation = (installation: TPkiInstallation) =>
  installation.locationType === PkiInstallationLocationType.OsStore;

export const isKubernetesSecretInstallation = (installation: TPkiInstallation) =>
  installation.locationType === PkiInstallationLocationType.KubernetesSecret;

export const isCloudInstallation = (installation: TPkiInstallation) =>
  installation.locationType === PkiInstallationLocationType.Cloud;

const AWS_SERVICE_LABELS: Record<string, string> = {
  acm: "AWS Certificate Manager",
  elasticloadbalancing: "Elastic Load Balancing",
  cloudfront: "CloudFront",
  apigateway: "API Gateway",
  "network-firewall": "Network Firewall",
  apprunner: "App Runner",
  amplify: "Amplify"
};

// What a scan saves when it can't read the service from the resource's ARN.
const UNREADABLE_AWS_SERVICE = "unknown";

export const awsServiceLabel = (service?: string) =>
  service && service !== UNREADABLE_AWS_SERVICE
    ? (AWS_SERVICE_LABELS[service] ?? service)
    : undefined;

const AWS_RESOURCE_TYPE_LABELS: Record<string, string> = {
  elasticloadbalancing: "Load Balancer",
  cloudfront: "CDN"
};

const LOCATION_TYPE_LABELS: Record<
  Exclude<PkiInstallationLocationType, PkiInstallationLocationType.Cloud>,
  string
> = {
  [PkiInstallationLocationType.Network]: "TLS endpoint",
  [PkiInstallationLocationType.Filesystem]: "File",
  [PkiInstallationLocationType.Keystore]: "Keystore",
  [PkiInstallationLocationType.OsStore]: "Windows certificate store",
  [PkiInstallationLocationType.KubernetesSecret]: "Kubernetes secret"
};

export const installationTypeLabel = ({ locationType, locationDetails }: TPkiInstallation) => {
  if (locationType !== PkiInstallationLocationType.Cloud) return LOCATION_TYPE_LABELS[locationType];
  const { kind, awsService = "" } = locationDetails;
  if (kind === PkiCloudLocationKind.AwsAcmCertificate) return "ACM store";
  return AWS_RESOURCE_TYPE_LABELS[awsService] ?? awsServiceLabel(awsService) ?? "AWS resource";
};

export const installationDiscoveryType = (installation: TPkiInstallation) => {
  if (isCloudInstallation(installation)) return PkiDiscoveryType.AwsAcm;
  if (isHostFileInstallation(installation)) return PkiDiscoveryType.LinuxServer;
  if (isStoreInstallation(installation)) return PkiDiscoveryType.WindowsServer;
  if (isKubernetesSecretInstallation(installation)) return PkiDiscoveryType.Kubernetes;
  return PkiDiscoveryType.Network;
};

export const kubernetesSecretPath = (installation: TPkiInstallation) => {
  const { namespace, secretName } = installation.locationDetails;
  return `${namespace}/${secretName}`;
};

export const storePath = (installation: TPkiInstallation) => {
  const { storeLocation, storeName, thumbprint } = installation.locationDetails;
  return `Cert:\\${storeLocation ?? "LocalMachine"}\\${storeName}\\${thumbprint}`;
};

export const endpointOf = (installation: TPkiInstallation): string => {
  const { ipAddress, fqdn, port, hostIdentifier, filePath, clusterName, arn, region } =
    installation.locationDetails;
  if (isCloudInstallation(installation) && arn) {
    // arn:partition:service:region:account-id:resource, where the resource may itself contain colons
    const resource = arn.split(":").slice(5).join(":") || arn;
    return region ? `${region}:${resource}` : resource;
  }
  if (isKubernetesSecretInstallation(installation))
    return clusterName
      ? `${clusterName}:${kubernetesSecretPath(installation)}`
      : kubernetesSecretPath(installation);
  if (isStoreInstallation(installation))
    return hostIdentifier
      ? `${hostIdentifier}:${storePath(installation)}`
      : storePath(installation);
  if (isHostFileInstallation(installation) && filePath)
    return hostIdentifier ? `${hostIdentifier}:${filePath}` : filePath;
  const host = fqdn || ipAddress;
  return host ? `${host}:${port || 443}` : "-";
};

export const installationName = (installation: TPkiInstallation) =>
  installation.name || endpointOf(installation);

export const parsePorts = (ports: string | undefined) =>
  (ports ?? "")
    .split(",")
    .map((port) => port.trim())
    .filter(Boolean);

export const canSetKeystorePassword = (installation: TPkiInstallation) => {
  if (installation.locationType !== PkiInstallationLocationType.Keystore) return false;
  const { format: fileFormat } = installation.locationDetails;
  if (fileFormat && fileFormat !== PkiCertificateFileFormat.Pkcs12) return false;
  const status = installation.metadata?.keystoreStatus;
  return (
    Boolean(installation.hasKeystorePassword) ||
    status === PkiKeystoreStatus.Locked ||
    status === PkiKeystoreStatus.PasswordFailed
  );
};

export const useDiscoveryAccess = (projectId: string) => {
  const { permission, isPending } = useProjectPermission(projectId);
  const discovery = (action: ProjectPermissionPkiDiscoveryActions) =>
    permission.can(action, ProjectPermissionSub.PkiDiscovery);
  const installations = (action: ProjectPermissionPkiCertificateInstallationActions) =>
    permission.can(action, ProjectPermissionSub.PkiCertificateInstallations);
  return {
    isPending,
    discovery,
    installations,
    canRescan:
      installations(ProjectPermissionPkiCertificateInstallationActions.Edit) &&
      discovery(ProjectPermissionPkiDiscoveryActions.RunScan)
  };
};

export const DiscoveryStatusBadge = ({
  discovery,
  showWarnings = true
}: {
  discovery: Pick<
    TPkiDiscovery,
    "lastScanStatus" | "isActive" | "lastScanMessage" | "scanInFlight"
  >;
  showWarnings?: boolean;
}) => {
  const { tone, label, reason } = discoveryStatus(discovery, showWarnings);
  return (
    <Badge reason={reason} tone={tone} dot>
      {label}
    </Badge>
  );
};

/** The message is on the badge too, because the table's Message column is off screen on a laptop. */
export const ScanStatusBadge = ({
  scan: { status, errorMessage }
}: {
  scan: Pick<TPkiDiscoveryScan, "status" | "errorMessage">;
}) => {
  const meta = {
    [PkiDiscoveryScanStatus.Running]: { tone: "info", label: "Running" },
    [PkiDiscoveryScanStatus.Pending]: { tone: "info", label: "Pending" },
    [PkiDiscoveryScanStatus.Completed]: { tone: "ok", label: "Completed" },
    [PkiDiscoveryScanStatus.Failed]: { tone: "bad", label: "Failed" }
  } as const;
  const entry = meta[status];
  return (
    <Badge reason={errorMessage ?? undefined} tone={entry?.tone ?? "outline"} dot>
      {entry?.label ?? status}
    </Badge>
  );
};

export const KeystoreStatusBadge = ({ installation }: { installation: TPkiInstallation }) => {
  switch (installation.metadata?.keystoreStatus) {
    case PkiKeystoreStatus.Locked:
      return (
        <Badge tone="warn" dot>
          Locked
        </Badge>
      );
    case PkiKeystoreStatus.PasswordFailed:
      return (
        <Badge tone="bad" dot>
          Password failed
        </Badge>
      );
    default:
      return null;
  }
};

export const UnattachedBadge = ({
  installation,
  size
}: {
  installation: TPkiInstallation;
  size?: "sm" | "control-sm";
}) =>
  installation.locationDetails.inUse === false ? (
    <Badge tone="warn" size={size} reason="No AWS resource uses this certificate.">
      Unattached
    </Badge>
  ) : null;

export const DiscoveryTypeIcon = ({ type }: { type: PkiDiscoveryType }) => {
  const { name, image } = PKI_DISCOVERY_TYPE_MAP[type];
  return image ? <ProviderIcon icon={image} alt={name} size="sm" /> : <Icon name="globe" />;
};

export const DiscoveryTypeLabel = ({
  type,
  size,
  children
}: {
  type: PkiDiscoveryType;
  size?: "sm" | "md";
  children?: ReactNode;
}) =>
  PKI_DISCOVERY_TYPE_MAP[type].image ? (
    <ProviderLabel kind="pki-discovery" value={type} size={size}>
      {children}
    </ProviderLabel>
  ) : (
    <NameLine media={<Icon name="globe" size={size === "sm" ? 14 : 16} />}>
      {children ?? PKI_DISCOVERY_TYPE_MAP[type].name}
    </NameLine>
  );

/** Two labels can read the same, so each key also counts which occurrence it is. */
export const keyedLabels = (labels: readonly string[]) => {
  const seen = new Map<string, number>();
  return labels.map((label) => {
    const occurrence = (seen.get(label) ?? 0) + 1;
    seen.set(label, occurrence);
    return { label, key: `${label}#${occurrence}` };
  });
};

export const BadgeList = ({
  items,
  total = items.length,
  max = 2,
  mono,
  wrap = false
}: {
  items: readonly string[];
  /** How many there are when items holds only the first of them. */
  total?: number;
  max?: number;
  mono?: boolean;
  wrap?: boolean;
}) => {
  if (!items.length) return <span>-</span>;
  const hiddenCount = total - Math.min(items.length, max);
  const unnamedCount = total - items.length;
  return (
    <Inline gap={4} align="center" wrap={wrap}>
      {keyedLabels(items.slice(0, max)).map(({ label, key }) => (
        <Badge key={key} tone="soft" mono={mono} title={label} collapse={!wrap}>
          {label}
        </Badge>
      ))}
      {hiddenCount > 0 && (
        <Tooltip
          content={[...items, ...(unnamedCount > 0 ? [`and ${unnamedCount} more`] : [])].join(", ")}
        >
          <Badge tone="outline" data-row-interactive>{`+${hiddenCount}`}</Badge>
        </Tooltip>
      )}
    </Inline>
  );
};

export const installationTypeColumn: DataTableColumn<TPkiInstallation> = {
  id: "type",
  header: "Type",
  width: 180,
  text: installationTypeLabel,
  badges: (installation) => <UnattachedBadge installation={installation} size="sm" />
};

const certificateNamesOf = ({ certificateNames, primaryCertName }: TPkiInstallation) =>
  certificateNames ?? (primaryCertName ? [primaryCertName] : []);

export const installationCertificateColumn: DataTableColumn<TPkiInstallation> = {
  id: "certificate",
  header: "Certificate",
  width: 128,
  text: (installation) => certificateNamesOf(installation)[0] ?? "",
  render: (installation) => {
    const names = certificateNamesOf(installation);
    return names.length ? (
      <BadgeList items={names} total={installation.certificatesCount} max={1} />
    ) : null;
  }
};

export const DeleteDiscoveryDialog = ({
  discovery,
  onClose,
  onDeleted
}: {
  discovery?: TPkiDiscovery;
  onClose: () => void;
  onDeleted?: () => void;
}) => {
  const remove = useV4Adapter("pkiDiscovery").useDeleteDiscovery();
  const [pending, setPending] = useState(false);
  return (
    <AlertDialog open={Boolean(discovery)} onOpenChange={(next) => !next && onClose()}>
      <AlertDialogContent tone="danger" confirmText="delete" pending={pending}>
        <AlertDialogHeader>
          <AlertDialogTitle>{`Delete ${discovery?.name ?? "discovery job"}?`}</AlertDialogTitle>
          <AlertDialogDescription>
            Its scan history is deleted too. You can&apos;t undo this.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            onClick={async (event) => {
              event.preventDefault();
              if (!discovery) return;
              setPending(true);
              try {
                await remove.mutateAsync({ discoveryId: discovery.id });
              } catch (error) {
                failed(`Couldn't delete ${discovery.name}`, error);
                return;
              } finally {
                setPending(false);
              }
              onClose();
              onDeleted?.();
            }}
          >
            Delete job
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};

export const DeleteInstallationDialog = ({
  installation,
  projectId,
  onClose,
  onDeleted
}: {
  installation?: TPkiInstallation;
  projectId: string;
  onClose: () => void;
  onDeleted?: () => void;
}) => {
  const remove = useV4Adapter("pkiDiscovery").useDeleteInstallation();
  const [pending, setPending] = useState(false);
  const name = installation ? installationName(installation) : "installation";
  return (
    <AlertDialog open={Boolean(installation)} onOpenChange={(next) => !next && onClose()}>
      <AlertDialogContent tone="danger" confirmText="delete" pending={pending}>
        <AlertDialogHeader>
          <AlertDialogTitle>{`Delete ${name}?`}</AlertDialogTitle>
          <AlertDialogDescription>
            The installation record and its certificate associations are removed. You can&apos;t
            undo this.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            onClick={async (event) => {
              event.preventDefault();
              if (!installation) return;
              setPending(true);
              try {
                await remove.mutateAsync({ installationId: installation.id, projectId });
              } catch (error) {
                failed(`Couldn't delete ${name}`, error);
                return;
              } finally {
                setPending(false);
              }
              onClose();
              onDeleted?.();
            }}
          >
            Delete installation
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};

const RenameInstallationForm = ({
  installation,
  projectId,
  onClose
}: {
  installation: TPkiInstallation;
  projectId: string;
  onClose: () => void;
}) => {
  const update = useV4Adapter("pkiDiscovery").useUpdateInstallation();
  const initial = installation.name ?? "";
  const [name, setName] = useState(initial);
  const [error, setError] = useState<string>();
  const [pending, setPending] = useState(false);
  const { requestDiscard, discardDialogProps } = useDiscardChangesGuard({
    isDirty: name !== initial,
    onDiscard: onClose
  });
  const submit = async () => {
    if (name.trim().length > 255) {
      setError("Use 255 characters or fewer");
      return;
    }
    setPending(true);
    try {
      await update.mutateAsync({
        installationId: installation.id,
        projectId,
        name: name.trim() || undefined
      });
    } catch (submitError) {
      failed("Couldn't update the installation", submitError);
      return;
    } finally {
      setPending(false);
    }
    onClose();
  };
  return (
    <>
      <Dialog open onOpenChange={(open) => !open && requestDiscard()}>
        <DialogContent pending={pending}>
          <DialogHeader>
            <DialogTitle>Edit installation</DialogTitle>
            <DialogDescription>
              Rename the installation at <code>{endpointOf(installation)}</code>.
            </DialogDescription>
          </DialogHeader>
          <form
            id="edit-pki-installation"
            noValidate
            autoComplete="off"
            onSubmit={(event) => {
              event.preventDefault();
              submit();
            }}
          >
            <Field
              label="Name"
              description="A friendly name shown in the installations list."
              error={error}
            >
              <Input
                value={name}
                placeholder="My web server"
                invalid={Boolean(error)}
                onChange={(event) => {
                  setName(event.target.value);
                  setError(undefined);
                }}
              />
            </Field>
          </form>
          <DialogFooter>
            <Button
              variant="ghost"
              onClick={requestDiscard}
              disabledReason={pending ? "Wait for the save to finish" : undefined}
            >
              Cancel
            </Button>
            <Button variant="accent" type="submit" form="edit-pki-installation" loading={pending}>
              Save
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <DiscardChangesAlertDialog
        {...discardDialogProps}
        description="Your new installation name will be lost."
      />
    </>
  );
};

export const EditInstallationDialog = ({
  installation,
  projectId,
  onClose
}: {
  installation?: TPkiInstallation;
  projectId: string;
  onClose: () => void;
}) =>
  installation ? (
    <RenameInstallationForm
      key={installation.id}
      installation={installation}
      projectId={projectId}
      onClose={onClose}
    />
  ) : null;

export const useWatchRescan = (projectId: string) =>
  useV4Adapter("pkiDiscovery").useWatchRescan(projectId, (installation, reason) =>
    reason === "stopped"
      ? warned(
          `The rescan of ${installationName(installation)} stopped before it finished`,
          "Save the password again or run its discovery job."
        )
      : warned(
          `The rescan of ${installationName(installation)} hasn't finished`,
          "What you see is from before the rescan. Reload the page later to check for its result."
        )
  );

const KeystorePasswordForm = ({
  installation,
  projectId,
  onClose,
  onSaved
}: {
  installation: TPkiInstallation;
  projectId: string;
  onClose: () => void;
  onSaved: (installation: TPkiInstallation) => void;
}) => {
  const update = useV4Adapter("pkiDiscovery").useUpdateInstallation();
  const [password, setPassword] = useState("");
  const [pending, setPending] = useState(false);
  const { requestDiscard, discardDialogProps } = useDiscardChangesGuard({
    isDirty: Boolean(password),
    onDiscard: onClose
  });
  const isChange = Boolean(installation.hasKeystorePassword);
  const filePath = installation.locationDetails.filePath ?? installation.name ?? "";
  const submit = async () => {
    if (!password) return;
    setPending(true);
    let updated: TPkiInstallation;
    try {
      updated = await update.mutateAsync({
        installationId: installation.id,
        keystorePassword: password,
        projectId
      });
    } catch (error) {
      failed("Couldn't save the keystore password", error);
      return;
    } finally {
      setPending(false);
    }
    onSaved(updated);
    onClose();
  };
  return (
    <>
      <Dialog open onOpenChange={(open) => !open && requestDiscard()}>
        <DialogContent pending={pending}>
          <DialogHeader>
            <DialogTitle>{isChange ? "Change password" : "Set password"}</DialogTitle>
            <DialogDescription>
              The password for <code>{filePath}</code>. The file is scanned again as soon as you
              save.
            </DialogDescription>
          </DialogHeader>
          <form
            id="pki-keystore-password"
            noValidate
            autoComplete="off"
            onSubmit={(event) => {
              event.preventDefault();
              submit();
            }}
          >
            <Field
              label="Keystore password"
              description="Stored encrypted and only used to open this file. Private keys aren't imported."
            >
              <SecretInput
                value={password}
                maxLength={MAX_PASSWORD_LENGTH}
                autoComplete="new-password"
                placeholder="Enter the keystore password"
                onChange={setPassword}
              />
            </Field>
          </form>
          <DialogFooter>
            <Button
              variant="ghost"
              onClick={requestDiscard}
              disabledReason={pending ? "Wait for the save to finish" : undefined}
            >
              Cancel
            </Button>
            <Button
              variant="accent"
              type="submit"
              form="pki-keystore-password"
              loading={pending}
              disabledReason={password ? undefined : "Enter the keystore password"}
            >
              Save
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <DiscardChangesAlertDialog
        {...discardDialogProps}
        description="The password you entered will be lost."
      />
    </>
  );
};

export const KeystorePasswordDialog = ({
  installation,
  projectId,
  onClose,
  onSaved
}: {
  installation?: TPkiInstallation;
  projectId: string;
  onClose: () => void;
  onSaved: (installation: TPkiInstallation) => void;
}) =>
  installation ? (
    <KeystorePasswordForm
      key={installation.id}
      installation={installation}
      projectId={projectId}
      onClose={onClose}
      onSaved={onSaved}
    />
  ) : null;

export const passwordActionLabel = (installation: TPkiInstallation) =>
  installation.hasKeystorePassword ? "Change password" : "Set password";
