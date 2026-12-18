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
import { useNavigate, useParams } from "@tanstack/react-router";
import { UnlinkIcon } from "lucide-react";

import {
  displayHostPattern,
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
  AgentVaultServiceType,
  AgentVaultVariableScope
} from "@app/hooks/api/agentVault/enums";
import type {
  TAgentVaultBundleRef,
  TAgentVaultDirectGrantCounts,
  TAgentVaultService
} from "@app/hooks/api/agentVault/types";

import { failed, saved } from "../../access/toast";
import { useV4Adapter } from "../../data/adapters";
import { v4Path } from "../../links";
import { targetOf } from "./agent-vault-utils";
import { ConnectionCell, type TActiveSignIn } from "./my-services-table";
import { OAuthStatusBadge } from "./service-oauth";
import {
  AppAvailabilityBadge,
  DateCell,
  descriptionLine,
  ServiceNameCell,
  serviceMedia,
  useFittingCount
} from "./shared";

import css from "./resources.module.css";

export type TListedService = TAgentVaultService & {
  accessBundles?: TAgentVaultBundleRef[];
  isGranted?: boolean;
  directGrantCounts?: TAgentVaultDirectGrantCounts;
  accessCounts?: TAgentVaultDirectGrantCounts;
};

const EmptyCell = () => <span className={css.mutedText}>&mdash;</span>;

const countLabel = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`;

// Everyone who can use a service or skill. The API leaves the counts out for whoever can't manage members.
export const GrantCounts = ({ counts: granted }: { counts?: TAgentVaultDirectGrantCounts }) => {
  if (!granted) return <EmptyCell />;
  const { users, groups, machineIdentities } = granted;
  const counts = [
    { key: "users", icon: "user", label: countLabel(users, "user", "users"), count: users },
    { key: "groups", icon: "users", label: countLabel(groups, "group", "groups"), count: groups },
    {
      key: "identities",
      icon: "machine",
      label: countLabel(machineIdentities, "machine identity", "machine identities"),
      count: machineIdentities
    }
  ] as const;
  const shown = counts.filter(({ count }) => count > 0);
  if (!shown.length) return <EmptyCell />;
  return (
    <Tooltip content={shown.map(({ label }) => label).join(", ")}>
      <Inline gap={12} align="center" wrap={false} tabIndex={0}>
        {shown.map(({ key, icon, label, count }) => (
          <Inline key={key} gap={4} align="center" wrap={false}>
            <Icon name={icon} label={label} />
            <Meta>{count}</Meta>
          </Inline>
        ))}
      </Inline>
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

const OrgConnectionCell = ({
  service,
  projectId,
  canManage,
  onEdit
}: {
  service: TAgentVaultService;
  projectId: string;
  canManage: boolean;
  onEdit: (service: TAgentVaultService) => void;
}) => {
  const navigate = useNavigate();
  const { orgId } = useParams({ strict: false });
  const connection = orgConnectionOf(service);
  const reason = orgConnectionReasonOf(service, connection);
  if (connection === OrgConnection.EachMember || connection === OrgConnection.Passthrough)
    return (
      <TooltipText content={reason}>
        <span className={css.mutedText}>{ORG_CONNECTION_LABELS[connection]}</span>
      </TooltipText>
    );
  if (connection === OrgConnection.Connected) return <OrgConnectionBadge connection={connection} />;

  const { credential } = service;
  const isVariable =
    credential.type === AgentVaultCredentialType.OAuth && credential.source === "variable";
  // Without the variable (hidden from whoever can't read variables) or the right to edit, there's nothing to press.
  if (!canManage || (isVariable && !credential.variable))
    return <OrgConnectionBadge connection={connection} reason={reason} />;

  const fix = () => {
    if (isVariable && orgId) {
      navigate({
        to: v4Path("/organizations/$orgId/projects/agent-vault/$projectId/variables"),
        params: { orgId, projectId },
        search: { selectedTab: AgentVaultVariableScope.Global }
      });
      return;
    }
    onEdit(service);
  };
  const button = (
    <Button
      variant="outline"
      size="xs"
      icon="link"
      onClick={(event) => {
        event.stopPropagation();
        fix();
      }}
    >
      {connection === OrgConnection.NotConnected ? "Connect" : "Reconnect"}
    </Button>
  );
  if (connection === OrgConnection.MissingScopes)
    return (
      <Inline gap={8} align="center" wrap={false}>
        <OrgConnectionBadge connection={connection} reason={reason} />
        {button}
      </Inline>
    );
  return <Tooltip content={reason}>{button}</Tooltip>;
};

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
  showsSetupBadge = false,
  marksAppAvailability = false,
  onManageAccess,
  onOpen,
  ownConnection
}: {
  projectId: string;
  accessBundleId?: string;
  // Prototype: an admin can use every service, so their own credential shows beside the project's connection.
  ownConnection?: { signIn?: TActiveSignIn; onConnect: (service: TAgentVaultService) => void };
  services: readonly TListedService[];
  canManage: boolean;
  loading: boolean;
  sort: { columnId: string; direction: "asc" | "desc" };
  onSortChange: (sort: { columnId: string; direction: "asc" | "desc" }) => void;
  empty: ReactNode;
  pagination?: ReactNode;
  onEdit: (service: TAgentVaultService) => void;
  // Lets the caller set up their own values for a service from its row menu.
  onSetUp?: (service: TAgentVaultService) => void;
  // Also shows the caller's own setup on each row. The all-services view leaves it off, so an admin's setup doesn't
  // read as a problem with the service; their own Services page shows it.
  showsSetupBadge?: boolean;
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
      {onSetUp && showsSetupBadge && <SetupBadge service={service} onSetUp={onSetUp} />}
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
      media: serviceMedia,
      render: (service) => (
        <ServiceNameCell service={service} onOpen={onOpen && (() => onOpen(service))} />
      ),
      badges: marksAppAvailability
        ? (service) => <AppAvailabilityBadge service={service} />
        : undefined
    },
    ...(ownConnection
      ? [
          // One status per row: whichever credential this person's agents would use, with the button that fixes it.
          {
            id: "status",
            header: "Status",
            width: 248,
            render: (service: TListedService) => {
              const connection = orgConnectionOf(service);
              if (connection === OrgConnection.EachMember)
                return (
                  <ConnectionCell
                    service={service}
                    canManage={canManage}
                    signIn={ownConnection.signIn}
                    onConnect={ownConnection.onConnect}
                  />
                );
              if (connection === OrgConnection.Passthrough) return <EmptyCell />;
              return (
                <OrgConnectionCell
                  service={service}
                  projectId={projectId}
                  canManage={canManage}
                  onEdit={onEdit}
                />
              );
            }
          } satisfies DataTableColumn<TListedService>,
          {
            id: "credential",
            header: "Credential",
            width: 168,
            render: (service: TListedService) => {
              const connection = orgConnectionOf(service);
              let label = "Shared";
              if (connection === OrgConnection.EachMember) label = "Each member's own";
              else if (connection === OrgConnection.Passthrough) label = "Pass-through";
              return <span className={css.mutedText}>{label}</span>;
            }
          } satisfies DataTableColumn<TListedService>
        ]
      : [
          {
            id: "connection",
            header: "Connection",
            width: 248,
            render: (service: TListedService) => (
              <OrgConnectionCell
                service={service}
                projectId={projectId}
                canManage={canManage}
                onEdit={onEdit}
              />
            )
          } satisfies DataTableColumn<TListedService>
        ]),
    {
      id: "access",
      header: "Access",
      width: 180,
      render: (service) => <GrantCounts counts={service.accessCounts} />
    }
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
                : "Everyone loses access to it, agents lose the credential at the next proxy poll, and members' personal values for it are deleted. This cannot be undone."}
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
