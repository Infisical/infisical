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
import { Inline, Stack } from "@infisical/cipher/ui/layout";
import { Tooltip, TooltipText } from "@infisical/cipher/ui/tooltip";
import { useNavigate, useParams } from "@tanstack/react-router";
import { UnlinkIcon } from "lucide-react";

import {
  ORG_CONNECTION_LABELS,
  OrgConnection,
  orgConnectionOf,
  orgConnectionReasonOf
} from "@app/components/agent-vault/serviceConnection";
import { AgentVaultCredentialType, AgentVaultVariableScope } from "@app/hooks/api/agentVault/enums";
import type {
  TAgentVaultBundleRef,
  TAgentVaultDirectGrantCounts,
  TAgentVaultService
} from "@app/hooks/api/agentVault/types";

import { failed, saved } from "../../access/toast";
import { useV4Adapter } from "../../data/adapters";
import { v4Path } from "../../links";
import { AppAvailabilityBadge, BadgeList, ServiceNameCell, serviceMedia } from "./shared";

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

// Everyone who can use the service, whether granted directly or through a bundle.
const AccessCell = ({ service }: { service: TListedService }) => {
  // The API leaves the counts out for whoever can't manage members, who can still see the bundles.
  if (!service.accessCounts) {
    const bundles = service.accessBundles ?? [];
    if (!bundles.length) return <EmptyCell />;
    return (
      <BadgeList
        label={`Access bundles with ${service.name}`}
        caption="Access bundles"
        items={bundles.map((bundle) => ({ id: bundle.id, name: bundle.name, icon: "package" }))}
      />
    );
  }
  const { users, groups, machineIdentities } = service.accessCounts;
  const total = users + groups + machineIdentities;
  if (!total) return <EmptyCell />;
  const breakdown = [
    { key: "users", count: users, label: countLabel(users, "user", "users") },
    { key: "groups", count: groups, label: countLabel(groups, "group", "groups") },
    {
      key: "identities",
      count: machineIdentities,
      label: countLabel(machineIdentities, "machine identity", "machine identities")
    }
  ].filter(({ count }) => count > 0);
  return (
    // Above the row's click cover, so the breakdown still shows on hover in a row that opens a sheet.
    <TooltipText
      data-row-interactive
      content={
        <Stack gap={2}>
          {breakdown.map(({ key, label }) => (
            <span key={key}>{label}</span>
          ))}
          <span className={css.mutedText}>Directly or through an access bundle</span>
        </Stack>
      }
    >
      {countLabel(total, "member", "members")}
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
  refreshing,
  sort,
  onSortChange,
  empty,
  pagination,
  onEdit,
  marksAppAvailability = false,
  canManageAccess = false,
  onOpen
}: {
  projectId: string;
  accessBundleId?: string;
  services: readonly TListedService[];
  canManage: boolean;
  loading: boolean;
  refreshing?: boolean;
  sort: { columnId: string; direction: "asc" | "desc" };
  onSortChange: (sort: { columnId: string; direction: "asc" | "desc" }) => void;
  empty: ReactNode;
  pagination?: ReactNode;
  onEdit: (service: TAgentVaultService) => void;
  /** Set once an MCP gateway has connected, so the MCP services apps can't use through it say so. */
  marksAppAvailability?: boolean;
  // True for whoever can grant a service on its own.
  canManageAccess?: boolean;
  // Opens a service's details and access when its row is clicked. Without it, rows don't open.
  onOpen?: (service: TListedService) => void;
}) => {
  const resources = useV4Adapter("agentVaultResources");
  const deleteService = resources.useDeleteService(projectId);
  const removeService = resources.useRemoveAccessBundleService(projectId);
  const [removing, setRemoving] = useState<TListedService>();
  // On a bundle's page a row leaves the bundle rather than deleting the service.
  const isBundle = Boolean(accessBundleId);

  const columns: DataTableColumn<TListedService>[] = [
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
    {
      id: "connection",
      header: "Connection",
      width: 248,
      render: (service) => (
        <OrgConnectionCell
          service={service}
          projectId={projectId}
          canManage={canManage}
          onEdit={onEdit}
        />
      )
    },
    {
      id: "access",
      header: "Access",
      width: 200,
      render: (service) => <AccessCell service={service} />
    }
  ];

  const rowActions: DataTableRowActions<TListedService> = {
    menuLabel: "Service options",
    menuDisabledReason: () =>
      canManage || canManageAccess ? undefined : "Only admins can change services",
    renderMenu: (service) => (
      <>
        {/* The details sheet holds both editing and access, so one item opens it. */}
        {onOpen && (
          <DropdownMenuItem onSelect={() => onOpen(service)}>
            <Icon name="settings" />
            Manage service
          </DropdownMenuItem>
        )}
        {canManage && (
          <>
            {onOpen && <DropdownMenuSeparator />}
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
        refreshing={refreshing}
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
