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
import { Link } from "@tanstack/react-router";
import { UnlinkIcon } from "lucide-react";

import { mcpAppUnavailableReason } from "@app/components/agent-vault/mcpAppAvailability";
import {
  displayHostPattern,
  hostPatternOf,
  SERVICE_TYPE_LABELS
} from "@app/components/agent-vault/service-sheet/serviceSchema";
import { allResourcesSearch } from "@app/helpers/agentVaultResourceView";
import {
  AgentVaultCredentialType,
  AgentVaultOauthStatus,
  AgentVaultServiceType
} from "@app/hooks/api/agentVault/enums";
import type { TAgentVaultBundleRef, TAgentVaultService } from "@app/hooks/api/agentVault/types";

import { failed, saved } from "../../access/toast";
import { useV4Adapter } from "../../data/adapters";
import { v4Path } from "../../links";
import { targetOf } from "./agent-vault-utils";
import { OAuthStatusBadge } from "./service-oauth";
import { DateCell, descriptionLine, ServiceIcon, useFittingCount } from "./shared";

import css from "./resources.module.css";

const detailRoute = v4Path(
  "/organizations/$orgId/projects/agent-vault/$projectId/access-bundles/$accessBundleId"
);
const BUNDLES_SHOWN = 2;

export type TListedService = TAgentVaultService & {
  accessBundles?: TAgentVaultBundleRef[];
  isGranted?: boolean;
};

const Overflow = ({ shown, hidden }: { shown: ReactNode; hidden: string[] }) => (
  <Inline gap={4} align="center" wrap={false}>
    {shown}
    {hidden.length > 0 && (
      <Tooltip content={hidden.join(", ")}>
        <Meta tabIndex={0}>+{hidden.length}</Meta>
      </Tooltip>
    )}
  </Inline>
);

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

export const ServicesTable = ({
  orgId,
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
  fromAllView = false
}: {
  orgId: string;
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
  onSetUp: (service: TAgentVaultService) => void;
  /** Set once an MCP gateway has connected, so the MCP services apps can't use through it say so. */
  marksAppAvailability?: boolean;
  // Set for whoever can grant a service on its own. Never on a bundle's page, which manages the bundle's grants.
  onManageAccess?: (service: TListedService) => void;
  fromAllView?: boolean;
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
      <SetupBadge service={service} onSetUp={onSetUp} />
      {marksAppAvailability && <AppAvailabilityBadge service={service} />}
    </>
  );

  const columns: DataTableColumn<TListedService>[] = [
    {
      id: "name",
      header: "Name",
      primary: true,
      sortable: true,
      grow: true,
      minWidth: 240,
      text: (service) => service.name,
      render: (service) => (
        <Inline gap={8} align="center" wrap={false}>
          <ServiceIcon hostPattern={hostPatternOf(service)} serviceType={service.type} />
          <span title={service.name} className={css.name}>
            {service.name}
          </span>
        </Inline>
      ),
      secondary: (service) => descriptionLine(service.description, css.afterServiceIcon),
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
      sortable: isBundle,
      width: 240,
      render: (service) => <Target service={service} />
    },
    ...(isBundle
      ? []
      : [
          {
            id: "accessBundles",
            header: fromAllView ? "Access bundles" : "Access",
            width: 200,
            render: (service: TListedService) => {
              const bundles = service.accessBundles ?? [];
              // The all-resources view describes the service, not the viewer, so it leaves out the viewer's own grant.
              const isGranted = Boolean(service.isGranted) && !fromAllView;
              if (!bundles.length && !isGranted) return null;
              // The caller's own grant on the service comes first and takes one of the shown places.
              const bundlesShown = isGranted ? BUNDLES_SHOWN - 1 : BUNDLES_SHOWN;
              return (
                <Overflow
                  shown={
                    <>
                      {isGranted && (
                        <TooltipText content="Granted on its own, to you or a group you're in, without an access bundle">
                          <Badge tone="soft">Direct grant</Badge>
                        </TooltipText>
                      )}
                      {bundles.slice(0, bundlesShown).map((bundle) => (
                        <Badge key={bundle.id} tone="outline" asChild>
                          <Link
                            to={detailRoute}
                            params={{ orgId, projectId, accessBundleId: bundle.id }}
                            search={fromAllView ? allResourcesSearch : undefined}
                            onClick={(event) => event.stopPropagation()}
                          >
                            {bundle.name}
                          </Link>
                        </Badge>
                      ))}
                    </>
                  }
                  hidden={bundles.slice(bundlesShown).map((bundle) => bundle.name)}
                />
              );
            }
          } satisfies DataTableColumn<TListedService>
        ]),
    {
      id: "createdAt",
      header: "Created",
      sortable: true,
      width: 128,
      dropFirst: true,
      render: (service) => <DateCell value={service.createdAt} />
    }
  ];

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
      canManage || service.personalValues || manageAccess
        ? undefined
        : "Only admins can change services",
    renderMenu: (service) => (
      <>
        {service.personalValues && (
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
