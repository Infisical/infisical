import type { ReactNode } from "react";
import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import {
  DataTable,
  type DataTableColumn,
  type DataTableGroup,
  type DataTableRowActions
} from "@infisical/cipher/ui/data-table";
import { DropdownMenuItem } from "@infisical/cipher/ui/dropdown-menu";
import { Icon } from "@infisical/cipher/ui/icon";
import { Inline } from "@infisical/cipher/ui/layout";
import { StatusText } from "@infisical/cipher/ui/text";
import { Tooltip, TooltipText } from "@infisical/cipher/ui/tooltip";

import {
  hasOwnConnection,
  missingScopesReasonOf,
  reconnectReasonOf,
  ServiceConnection,
  serviceConnectionOf,
  signedInAsOf,
  unavailableReasonOf
} from "@app/components/agent-vault/serviceConnection";
import type { TAgentVaultService } from "@app/hooks/api/agentVault/types";

import type { TListedService } from "./services-table";
import { AppAvailabilityBadge, ServiceNameCell, serviceMedia } from "./shared";

import css from "./resources.module.css";

// The sign-in the page has open and the connection it is saving, each shown in its own service's row.
export type TActiveSignIn = {
  waitingServiceId: string | null;
  savingServiceId: string | null;
  onCancel: () => void;
};

export const ConnectionCell = ({
  service,
  canManage,
  signIn,
  onConnect
}: {
  service: TAgentVaultService;
  canManage: boolean;
  signIn?: TActiveSignIn;
  onConnect: (service: TAgentVaultService) => void;
}) => {
  if (signIn?.savingServiceId === service.id)
    return (
      <StatusText size="sm" loading>
        Connecting
      </StatusText>
    );
  if (signIn && signIn.waitingServiceId === service.id)
    return (
      <Inline gap={4} align="center" wrap={false}>
        <StatusText size="sm" loading>
          Signing in
        </StatusText>
        <Button
          variant="ghost"
          size="xs"
          icon="x"
          iconOnly
          onClick={(event) => {
            event.stopPropagation();
            signIn.onCancel();
          }}
        >
          Cancel sign-in
        </Button>
      </Inline>
    );
  const connection = serviceConnectionOf(service);
  if (connection === ServiceConnection.Connected)
    return (
      <Badge tone="ok" icon="check-c">
        Connected
      </Badge>
    );
  if (connection === ServiceConnection.Unavailable)
    return (
      <Badge tone="soft" icon="alert-c" reason={unavailableReasonOf(service, canManage)}>
        Unavailable
      </Badge>
    );
  if (connection === ServiceConnection.MissingScopes)
    return (
      <Inline gap={8} align="center" wrap={false}>
        <Badge tone="warn" icon="alert" reason={missingScopesReasonOf(service)}>
          Missing scopes
        </Badge>
        <Button
          variant="outline"
          size="xs"
          icon="link"
          onClick={(event) => {
            event.stopPropagation();
            onConnect(service);
          }}
        >
          Reconnect
        </Button>
      </Inline>
    );
  if (connection === ServiceConnection.NeedsReconnect)
    return (
      <Tooltip content={reconnectReasonOf(service)}>
        <Button
          variant="outline"
          size="xs"
          icon="link"
          onClick={(event) => {
            event.stopPropagation();
            onConnect(service);
          }}
        >
          Reconnect
        </Button>
      </Tooltip>
    );
  return (
    <Button
      variant="outline"
      size="xs"
      icon="link"
      onClick={(event) => {
        event.stopPropagation();
        onConnect(service);
      }}
    >
      Connect
    </Button>
  );
};

// The services granted to the caller, grouped by whether their sessions can use them yet.
export const MyServicesTable = ({
  connected,
  notConnected,
  grouped,
  canManage,
  loading,
  empty,
  persistentStatus,
  signIn,
  onEdit,
  onConnect,
  onManageConnection,
  onManageAccess,
  marksAppAvailability = false
}: {
  // A count is left out when the page can't give an exact one.
  connected: { rows: readonly TListedService[]; count?: number };
  notConnected: { rows: readonly TListedService[]; count?: number };
  // Off when a filter leaves one group, whose header would only repeat the filter.
  grouped: boolean;
  canManage: boolean;
  loading: boolean;
  empty: ReactNode;
  persistentStatus?: ReactNode;
  signIn?: TActiveSignIn;
  onEdit: (service: TAgentVaultService) => void;
  // Connect, Reconnect and Missing scopes: an OAuth service can go straight to its sign-in.
  onConnect: (service: TAgentVaultService) => void;
  // The caller's saved connection, to see or remove it.
  onManageConnection: (service: TAgentVaultService) => void;
  onManageAccess?: (service: TListedService) => void;
  /** Set once an MCP gateway has connected, so the MCP services apps can't use through it say so. */
  marksAppAvailability?: boolean;
}) => {
  const columns: DataTableColumn<TListedService>[] = [
    {
      id: "name",
      header: "Service",
      primary: true,
      grow: true,
      minWidth: 240,
      text: (service) => service.name,
      media: serviceMedia,
      render: (service) => <ServiceNameCell service={service} />,
      badges: marksAppAvailability
        ? (service) => <AppAvailabilityBadge service={service} />
        : undefined
    },
    {
      id: "status",
      header: "Status",
      width: 248,
      render: (service) => (
        <ConnectionCell
          service={service}
          canManage={canManage}
          signIn={signIn}
          onConnect={onConnect}
        />
      )
    },
    {
      id: "signedInAs",
      header: "Credential",
      width: 168,
      render: (service) => {
        const { label, reason, shared } = signedInAsOf(service);
        return (
          <TooltipText content={reason}>
            <span className={shared ? css.mutedText : undefined}>{label}</span>
          </TooltipText>
        );
      }
    }
  ];

  const groups: DataTableGroup<TListedService>[] = [
    {
      id: "connected",
      label: "Connected",
      rows: connected.rows,
      meta: connected.count
    },
    {
      id: "not-connected",
      label: "Not connected",
      rows: notConnected.rows,
      meta: notConnected.count
    }
  ];

  const rowActions: DataTableRowActions<TListedService> = {
    menuLabel: "Service options",
    menuDisabledReason: (service) => {
      if (canManage || hasOwnConnection(service) || onManageAccess) return undefined;
      return service.personalValues
        ? "Connect the service first"
        : "An admin manages this service's credential";
    },
    renderMenu: (service) => (
      <>
        {hasOwnConnection(service) && (
          <DropdownMenuItem onSelect={() => onManageConnection(service)}>
            <Icon name="key" />
            Manage my connection
          </DropdownMenuItem>
        )}
        {canManage && (
          <DropdownMenuItem onSelect={() => onEdit(service)}>
            <Icon name="pencil" />
            Edit service
          </DropdownMenuItem>
        )}
        {onManageAccess && (
          <DropdownMenuItem onSelect={() => onManageAccess(service)}>
            <Icon name="users" />
            Manage access
          </DropdownMenuItem>
        )}
      </>
    )
  };

  return (
    <DataTable
      label="Services"
      {...(grouped ? { groups } : { rows: [...connected.rows, ...notConnected.rows] })}
      columns={columns}
      loading={loading}
      getRowId={(service) => service.id}
      rowLabel={(service) => service.name}
      rowActions={rowActions}
      empty={empty}
      persistentStatus={persistentStatus}
    />
  );
};
