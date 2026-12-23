import { type ReactNode, useState } from "react";
import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import {
  DataTable,
  type DataTableColumn,
  type DataTableRowActions
} from "@infisical/cipher/ui/data-table";
import { DropdownMenuItem } from "@infisical/cipher/ui/dropdown-menu";
import { Icon } from "@infisical/cipher/ui/icon";
import { Inline } from "@infisical/cipher/ui/layout";
import { StatusText } from "@infisical/cipher/ui/text";
import { Tooltip } from "@infisical/cipher/ui/tooltip";

import {
  hasOwnConnection,
  missingScopesReasonOf,
  reconnectReasonOf,
  ServiceConnection,
  serviceConnectionOf,
  unavailableReasonOf
} from "@app/components/agent-vault/serviceConnection";
import { AgentVaultCredentialType } from "@app/hooks/api/agentVault/enums";
import type { TAgentVaultService } from "@app/hooks/api/agentVault/types";

import { toast } from "../../access/toast";
import { usePersonalOAuthSignIn } from "./service-oauth";
import type { TListedService } from "./services-table";
import { AccessBundlesHint, AppAvailabilityBadge, ServiceNameCell, serviceMedia } from "./shared";

// The sign-in the page has open and the connection it is saving, each shown in its own service's row.
export type TActiveSignIn = {
  waitingServiceId: string | null;
  savingServiceId: string | null;
  onCancel: () => void;
};

// Connect, Reconnect and Missing scopes on the caller's own rows. A sign-in of their own needs nothing typed, so an OAuth
// service skips the personal values dialog and opens the provider's window.
export const useConnectService = (projectId: string) => {
  const [settingUp, setSettingUp] = useState<TAgentVaultService>();
  const oauthSignIn = usePersonalOAuthSignIn(projectId, {
    onFailed: (message, service) =>
      toast({
        tone: "bad",
        title: `Couldn't connect your account for ${service.name}`,
        description: message
      })
  });
  const connect = (service: TAgentVaultService) => {
    if (service.credential.type === AgentVaultCredentialType.OAuth) oauthSignIn.signIn(service);
    else setSettingUp(service);
  };
  const signIn: TActiveSignIn = {
    waitingServiceId: oauthSignIn.waitingServiceId,
    savingServiceId: oauthSignIn.savingServiceId,
    onCancel: oauthSignIn.cancel
  };
  return { connect, signIn, settingUp, setSettingUp };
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

const serviceBadges = (marksAppAvailability: boolean) => (service: TListedService) => (
  <>
    <AccessBundlesHint bundles={service.accessBundles} />
    {marksAppAvailability && <AppAvailabilityBadge service={service} />}
  </>
);

// The services granted to the caller, with whether their sessions can use each one yet.
export const MyServicesTable = ({
  services,
  canManage,
  loading,
  refreshing,
  empty,
  persistentStatus,
  signIn,
  onConnect,
  onManageConnection,
  marksAppAvailability = false
}: {
  services: readonly TListedService[];
  // Words the Unavailable reason for an admin, who can fix it from All services.
  canManage: boolean;
  loading: boolean;
  refreshing?: boolean;
  empty: ReactNode;
  persistentStatus?: ReactNode;
  signIn?: TActiveSignIn;
  // Connect, Reconnect and Missing scopes: an OAuth service can go straight to its sign-in.
  onConnect: (service: TAgentVaultService) => void;
  // The caller's saved connection, to see or remove it.
  onManageConnection: (service: TAgentVaultService) => void;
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
      badges: serviceBadges(marksAppAvailability)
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
    }
  ];

  const rowActions: DataTableRowActions<TListedService> = {
    menuLabel: "Service options",
    menuDisabledReason: (service) => {
      if (hasOwnConnection(service)) return undefined;
      return service.personalValues
        ? "Connect the service first"
        : "An admin manages this service's credential";
    },
    renderMenu: (service) => (
      <DropdownMenuItem onSelect={() => onManageConnection(service)}>
        <Icon name="key" />
        Manage my connection
      </DropdownMenuItem>
    )
  };

  return (
    <DataTable
      label="Services"
      rows={services}
      columns={columns}
      loading={loading}
      refreshing={refreshing}
      getRowId={(service) => service.id}
      rowLabel={(service) => service.name}
      rowActions={rowActions}
      empty={empty}
      persistentStatus={persistentStatus}
    />
  );
};
