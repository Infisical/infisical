import { type ReactNode, useState } from "react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle
} from "@infisical/cipher/ui/alert-dialog";
import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import {
  DataTable,
  type DataTableColumn,
  type DataTableRowActions
} from "@infisical/cipher/ui/data-table";
import { DropdownMenuItem, DropdownMenuSeparator } from "@infisical/cipher/ui/dropdown-menu";
import { Icon } from "@infisical/cipher/ui/icon";
import { Inline, InlineItem } from "@infisical/cipher/ui/layout";
import { Meta } from "@infisical/cipher/ui/text";
import { Tooltip, TooltipText } from "@infisical/cipher/ui/tooltip";
import { UnlinkIcon } from "lucide-react";

import { accessSummaryOf } from "@app/components/agent-vault/accessSummary";
import { mcpAppUnavailableReason } from "@app/components/agent-vault/mcpAppAvailability";
import {
  displayHostPattern,
  hostPatternOf,
  SERVICE_TYPE_LABELS
} from "@app/components/agent-vault/service-sheet/serviceSchema";
import {
  ORG_CONNECTION_LABELS,
  OrgConnection,
  orgConnectionOf,
  orgConnectionReasonOf
} from "@app/components/agent-vault/serviceConnection";
import {
  AgentVaultCredentialType,
  AgentVaultOauthStatus,
  AgentVaultServiceType
} from "@app/hooks/api/agentVault/enums";
import type {
  TAgentVaultBundleRef,
  TAgentVaultDirectGrantCounts,
  TAgentVaultService
} from "@app/hooks/api/agentVault/types";

import { failed, saved } from "../../access/toast";
import { useV4Adapter } from "../../data/adapters";
import { plural, targetOf } from "./agent-vault-utils";
import { OAuthStatusBadge } from "./service-oauth";
import {
  DateCell,
  descriptionLine,
  NameList,
  ServiceIcon,
  ServiceNameCell,
  useFittingCount
} from "./shared";

import css from "./resources.module.css";

export type TListedService = TAgentVaultService & {
  accessBundles?: TAgentVaultBundleRef[];
  isGranted?: boolean;
  directGrants?: TAgentVaultDirectGrantCounts;
};

const EmptyCell = () => <span className={css.mutedText}>&mdash;</span>;

const BundlesCell = ({ service }: { service: TListedService }) => {
  const bundles = service.accessBundles ?? [];
  if (!bundles.length) return <EmptyCell />;
  return (
    <NameList
      label={`Access bundles with ${service.name}`}
      caption="Access bundles"
      shown={bundles.length}
      wrap={false}
      items={bundles.map((bundle) => ({
        id: bundle.id,
        name: bundle.name,
        media: <Icon name="package" />
      }))}
    />
  );
};

// The count opens the service's direct access, where an admin grants and revokes it.
const DirectAccessCell = ({
  service,
  onManageAccess
}: {
  service: TListedService;
  onManageAccess: (service: TListedService) => void;
}) => {
  const grants = service.directGrants;
  const total = grants ? grants.users + grants.groups + grants.machineIdentities : 0;
  if (!total) return <EmptyCell />;
  return (
    <Tooltip content={accessSummaryOf({ directGrants: grants })}>
      <Button
        variant="link"
        underline="always"
        data-row-interactive
        onClick={(event) => {
          event.stopPropagation();
          onManageAccess(service);
        }}
      >
        {plural(total, "member")}
      </Button>
    </Tooltip>
  );
};

// Hosts that would be cut off move into "+N"; the first always shows, truncated only when it alone is too long.
const HostList = ({ hosts }: { hosts: string[] }) => {
  const { rowRef, measureRef, count } = useFittingCount(false, hosts.length, hosts);
  const shown = hosts.slice(0, count).join(", ");
  const hidden = hosts.slice(count);
  return (
    <Inline ref={rowRef} gap={8} align="center" wrap={false} className={css.fitRow}>
      <Meta mono truncate title={hosts.join(", ")}>
        {shown}
      </Meta>
      {hidden.length > 0 && (
        <InlineItem shrink={false}>
          <Tooltip content={hidden.join(", ")}>
            <Meta tabIndex={0}>+{hidden.length}</Meta>
          </Tooltip>
        </InlineItem>
      )}
      <div ref={measureRef} className={css.fitMeasure} aria-hidden inert>
        {hosts.map((host, index) => (
          <Meta key={host} mono>
            {index < hosts.length - 1 ? `${host},` : host}
          </Meta>
        ))}
        <Meta>+{hosts.length}</Meta>
      </div>
    </Inline>
  );
};

const Target = ({ service }: { service: TAgentVaultService }) => {
  if (service.type === AgentVaultServiceType.Http) {
    return <HostList hosts={displayHostPattern(service.hostPattern).split(", ")} />;
  }
  const target =
    service.type === AgentVaultServiceType.Mcp
      ? service.serverUrl.replace(/^https:\/\//i, "")
      : targetOf(service);
  return (
    <Meta mono title={targetOf(service)}>
      {target}
    </Meta>
  );
};

const SetupBadge = ({
  service,
  onSetUp
}: {
  service: TAgentVaultService;
  onSetUp: (service: TAgentVaultService) => void;
}) => {
  const { personalValues } = service;
  if (!personalValues) return null;
  const isMissingScopes = personalValues.fields.some(
    (field) => field.oauth?.status === AgentVaultOauthStatus.NeedsAdditionalScopes
  );
  const needsAttention = !personalValues.isConfigured || isMissingScopes;
  let label = "Configured";
  if (!personalValues.isConfigured) label = "Requires setup";
  else if (isMissingScopes) label = "Missing scopes";
  return (
    <Badge
      tone={needsAttention ? "warn" : "soft"}
      icon={needsAttention ? "alert" : "check-c"}
      asChild
    >
      <button
        type="button"
        onClick={(event) => {
          event.stopPropagation();
          onSetUp(service);
        }}
      >
        {label}
      </button>
    </Badge>
  );
};

const OAuthAttention = ({ service }: { service: TAgentVaultService }) => {
  const { credential } = service;
  if (
    credential.type !== AgentVaultCredentialType.OAuth ||
    !credential.status ||
    credential.status === AgentVaultOauthStatus.Connected
  )
    return null;
  if (!credential.variable) return <OAuthStatusBadge status={credential.status} />;
  return (
    <TooltipText
      content={`Uses the ${credential.variable.key} variable. Authorize it on the Variables page.`}
    >
      <OAuthStatusBadge status={credential.status} />
    </TooltipText>
  );
};

const AppAvailabilityBadge = ({ service }: { service: TAgentVaultService }) => {
  const reason = mcpAppUnavailableReason(service);
  if (!reason) return null;
  return (
    <Badge tone="soft" reason={`${reason} Apps connected through an MCP gateway can't use it yet.`}>
      Not available to apps
    </Badge>
  );
};

const ORG_CONNECTION_BADGES = {
  [OrgConnection.Connected]: { tone: "ok", icon: "check-c" },
  [OrgConnection.MissingScopes]: { tone: "warn", icon: "alert" },
  [OrgConnection.NeedsReauthorization]: { tone: "bad", icon: "alert-c" },
  [OrgConnection.NotConnected]: { tone: "warn", icon: "alert-c" }
} as const;

export const OrgConnectionBadge = ({
  connection,
  reason
}: {
  connection: keyof typeof ORG_CONNECTION_BADGES;
  reason?: string;
}) => {
  const { tone, icon } = ORG_CONNECTION_BADGES[connection];
  return (
    <Badge tone={tone} icon={icon} reason={reason}>
      {ORG_CONNECTION_LABELS[connection]}
    </Badge>
  );
};

const OrgConnectionCell = ({ service }: { service: TAgentVaultService }) => {
  const connection = orgConnectionOf(service);
  const reason = orgConnectionReasonOf(service, connection);
  if (connection === OrgConnection.EachMember || connection === OrgConnection.Passthrough)
    return (
      <TooltipText content={reason}>
        <span className={css.mutedText}>{ORG_CONNECTION_LABELS[connection]}</span>
      </TooltipText>
    );
  return <OrgConnectionBadge connection={connection} reason={reason} />;
};

const serviceMedia = (service: TListedService) => (
  <ServiceIcon hostPattern={hostPatternOf(service)} serviceType={service.type} />
);

export const ServicesTable = ({
  projectId,
  accessBundleId,
  services,
  canManage,
  loading,
  sort,
  onSortChange,
  empty,
  pagination,
  onEdit,
  onSetUp,
  marksAppAvailability = false,
  onManageAccess,
  onOpen
}: {
  projectId: string;
  accessBundleId?: string;
  services: readonly TListedService[];
  canManage: boolean;
  loading: boolean;
  sort: { columnId: string; direction: "asc" | "desc" };
  onSortChange: (sort: { columnId: string; direction: "asc" | "desc" }) => void;
  empty: ReactNode;
  pagination?: ReactNode;
  onEdit: (service: TAgentVaultService) => void;
  // Set where the caller sets up their own values from this table. The all-services view leaves it out, since an admin
  // does that from their own Services page.
  onSetUp?: (service: TAgentVaultService) => void;
  /** Set once an MCP gateway has connected, so the MCP services apps can't use through it say so. */
  marksAppAvailability?: boolean;
  // Set for whoever can grant a service on its own. Never on a bundle's page, which manages the bundle's grants.
  onManageAccess?: (service: TListedService) => void;
  // Opens a service's details and access when its row is clicked. Without it, rows don't open.
  onOpen?: (service: TListedService) => void;
}) => {
  const resources = useV4Adapter("agentVaultResources");
  const deleteService = resources.useDeleteService(projectId);
  const removeService = resources.useRemoveAccessBundleService(projectId);
  const [removing, setRemoving] = useState<TListedService>();
  const isBundle = Boolean(accessBundleId);
  const manageAccess = isBundle ? undefined : onManageAccess;

  const renderNameBadges = (service: TListedService) => (
    <>
      <OAuthAttention service={service} />
      {onSetUp && <SetupBadge service={service} onSetUp={onSetUp} />}
      {marksAppAvailability && <AppAvailabilityBadge service={service} />}
    </>
  );

  const bundleColumns: DataTableColumn<TListedService>[] = [
    {
      id: "name",
      header: "Name",
      primary: true,
      sortable: true,
      grow: true,
      minWidth: 240,
      text: (service) => service.name,
      media: serviceMedia,
      render: (service) => (
        <span title={service.name} className={css.name}>
          {service.name}
        </span>
      ),
      secondary: (service) => descriptionLine(service.description),
      badges: renderNameBadges
    },
    {
      id: "type",
      header: "Type",
      sortable: true,
      width: 112,
      dropFirst: true,
      render: (service) => <span>{SERVICE_TYPE_LABELS[service.type]}</span>
    },
    {
      id: "target",
      header: "Target",
      sortable: true,
      width: 240,
      render: (service) => <Target service={service} />
    },
    {
      id: "createdAt",
      header: "Created",
      sortable: true,
      width: 128,
      dropFirst: true,
      render: (service) => <DateCell value={service.createdAt} />
    }
  ];

  const allColumns: DataTableColumn<TListedService>[] = [
    {
      id: "name",
      header: "Service",
      primary: true,
      sortable: true,
      grow: true,
      minWidth: 240,
      text: (service) => service.name,
      render: (service) => <ServiceNameCell service={service} />
    },
    {
      id: "connection",
      header: "Connection",
      width: 200,
      render: (service) => <OrgConnectionCell service={service} />
    },
    {
      id: "accessBundles",
      header: "Access bundles",
      width: 220,
      render: (service) => <BundlesCell service={service} />
    },
    ...(manageAccess
      ? [
          {
            id: "directAccess",
            header: "Direct access",
            width: 140,
            render: (service: TListedService) => (
              <DirectAccessCell service={service} onManageAccess={manageAccess} />
            )
          } satisfies DataTableColumn<TListedService>
        ]
      : [])
  ];

  const columns = isBundle ? bundleColumns : allColumns;

  const rowActions: DataTableRowActions<TListedService> = {
    menuLabel: "Service options",
    inline: canManage
      ? [
          {
            label: "Edit service",
            icon: "pencil",
            onSelect: onEdit
          }
        ]
      : undefined,
    menuDisabledReason: (service) =>
      canManage || (onSetUp && service.personalValues) || manageAccess
        ? undefined
        : "Only admins can change services",
    renderMenu: (service) => (
      <>
        {onSetUp && service.personalValues && (
          <DropdownMenuItem onSelect={() => onSetUp(service)}>
            <Icon name="key" />
            {service.personalValues.isConfigured
              ? "Update my personal values"
              : "Set up my personal values"}
          </DropdownMenuItem>
        )}
        {manageAccess && (
          <DropdownMenuItem onSelect={() => manageAccess(service)}>
            <Icon name="users" />
            Manage access
          </DropdownMenuItem>
        )}
        {canManage && (
          <>
            {(service.personalValues || manageAccess) && <DropdownMenuSeparator />}
            <DropdownMenuItem variant="destructive" onSelect={() => setRemoving(service)}>
              {isBundle ? <Icon icon={UnlinkIcon} /> : <Icon name="trash" />}
              {isBundle ? "Remove from bundle" : "Delete service"}
            </DropdownMenuItem>
          </>
        )}
      </>
    )
  };

  return (
    <>
      <DataTable
        label="Services"
        rows={services}
        columns={columns}
        loading={loading}
        getRowId={(service) => service.id}
        rowLabel={(service) => service.name}
        rowActions={rowActions}
        onRowActivate={onOpen}
        sort={sort}
        onSortChange={onSortChange}
        empty={empty}
        pagination={pagination}
      />
      <AlertDialog
        open={Boolean(removing)}
        onOpenChange={(open) => !open && setRemoving(undefined)}
      >
        <AlertDialogContent tone="danger" confirmText={isBundle ? "remove" : "delete"}>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {isBundle
                ? `Remove ${removing?.name ?? ""} from this bundle?`
                : `Delete ${removing?.name ?? ""}?`}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {isBundle
                ? "Sessions on this bundle lose the service at the next proxy poll. It stays in the project, and members who can't reach it another way lose their personal values for it."
                : "It leaves every access bundle it's in, its direct grants are revoked, agents lose the credential at the next proxy poll, and members' personal values for it are deleted. This cannot be undone."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={async () => {
                if (!removing) return;
                try {
                  if (accessBundleId) {
                    await removeService.mutateAsync({
                      accessBundleId,
                      serviceId: removing.id
                    });
                    saved(`Service ${removing.name} removed from this bundle`);
                  } else {
                    await deleteService.mutateAsync({ serviceId: removing.id });
                    saved(`Service ${removing.name} deleted`);
                  }
                } catch (error) {
                  failed(`Failed to ${isBundle ? "remove" : "delete"} service`, error);
                }
                setRemoving(undefined);
              }}
            >
              {isBundle ? "Remove" : "Delete"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
};
