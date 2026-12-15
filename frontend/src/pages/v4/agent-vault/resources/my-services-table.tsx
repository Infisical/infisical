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
import { Meta, StatusText } from "@infisical/cipher/ui/text";
import { Tooltip, TooltipText } from "@infisical/cipher/ui/tooltip";

import {
  displayHostPattern,
  hostPatternOf
} from "@app/components/agent-vault/service-sheet/serviceSchema";
import {
  MISSING_SCOPES_REASON,
  reconnectReasonOf,
  ServiceConnection,
  serviceConnectionOf,
  signedInAsOf,
  UNAVAILABLE_REASON
} from "@app/components/agent-vault/serviceConnection";
import { AgentVaultServiceType } from "@app/hooks/api/agentVault/enums";
import type { TAgentVaultService } from "@app/hooks/api/agentVault/types";

import { targetOf } from "./agent-vault-utils";
import type { TListedService } from "./services-table";
import { ServiceIcon } from "./shared";

import css from "./resources.module.css";

const shownTarget = (service: TAgentVaultService) => {
  if (service.type === AgentVaultServiceType.Mcp)
    return service.serverUrl.replace(/^https:\/\//i, "");
  if (service.type === AgentVaultServiceType.Http) return displayHostPattern(service.hostPattern);
  return targetOf(service);
};

// The sign-in the page has open and the connection it is saving, each shown in its own service's row.
export type TActiveSignIn = {
  waitingServiceId: string | null;
  savingServiceId: string | null;
  onCancel: () => void;
};

const ConnectionCell = ({
  service,
  signIn,
  onConnect
}: {
  service: TAgentVaultService;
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
      <Badge tone="soft" icon="alert-c" reason={UNAVAILABLE_REASON}>
        Unavailable
      </Badge>
    );
  if (connection === ServiceConnection.MissingScopes)
    return (
      <Tooltip content={MISSING_SCOPES_REASON}>
        <Badge tone="warn" icon="alert" asChild>
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              onConnect(service);
            }}
          >
            Missing scopes
          </button>
        </Badge>
      </Tooltip>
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
  onManageAccess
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
}) => {
  const columns: DataTableColumn<TListedService>[] = [
    {
      id: "name",
      header: "Service",
      primary: true,
      grow: true,
      minWidth: 240,
      text: (service) => service.name,
      render: (service) => (
        <Inline gap={8} align="center" wrap={false}>
          <ServiceIcon hostPattern={hostPatternOf(service)} serviceType={service.type} />
          <span title={service.description ?? service.name} className={css.name}>
            {service.name}
          </span>
          <Meta mono truncate title={targetOf(service)} className={css.inlineTarget}>
            {shownTarget(service)}
          </Meta>
        </Inline>
      )
    },
    {
      id: "status",
      header: "Status",
      width: 168,
      render: (service) => (
        <ConnectionCell service={service} signIn={signIn} onConnect={onConnect} />
      )
    },
    {
      id: "signedInAs",
      header: "Signed in as",
      width: 168,
      render: (service) => {
        const { label, reason, shared } = signedInAsOf(service);
        return (
          <TooltipText content={reason}>
            <span className={shared ? css.sharedSignIn : undefined}>{label}</span>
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
    menuDisabledReason: (service) =>
      canManage || service.personalValues || onManageAccess
        ? undefined
        : "An admin manages this service's credential",
    renderMenu: (service) => (
      <>
        {service.personalValues && (
          <DropdownMenuItem onSelect={() => onManageConnection(service)}>
            <Icon name="key" />
            {service.personalValues.isConfigured ? "Manage my connection" : "Connect"}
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
