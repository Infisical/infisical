import { ReactNode, useEffect } from "react";
import { format } from "date-fns";

import { Button, DialogFooter, Item, ItemContent } from "@app/components/v3";
import { useProject } from "@app/context";
import { AgentVaultOauthStatus, AgentVaultServiceType } from "@app/hooks/api/agentVault";
import {
  TAgentVaultPersonalOauthConnection,
  TAgentVaultService
} from "@app/hooks/api/agentVault/types";

import { OAuthStatusBadge } from "./service-sheet/OAuthStatus";
import { oauthProviderHostOf, serverUrlOf } from "./service-sheet/serviceSchema";
import { useOAuthAuthorize } from "./service-sheet/useOAuthAuthorize";

// A member connects an account rather than authorizing a service, so their status reads that way.
const CONNECTION_STATUS_LABELS: Record<AgentVaultOauthStatus, string> = {
  [AgentVaultOauthStatus.Connected]: "Connected",
  [AgentVaultOauthStatus.NeedsReauthorization]: "Needs Reconnecting",
  [AgentVaultOauthStatus.NeedsAdditionalScopes]: "Missing Scopes",
  [AgentVaultOauthStatus.NotConnected]: "Not Connected"
};

type Props = {
  service: TAgentVaultService;
  connection: TAgentVaultPersonalOauthConnection | null;
  isSaving: boolean;
  // Saves the completed sign-in as the caller's connection, at once: there is no separate Save step.
  onAuthorized: (authorizationId: string) => Promise<void>;
  // Closing the dialog mid sign-in stops the poll, so an approved sign-in would never be saved.
  onWaitingChange: (isWaiting: boolean) => void;
  onClose: () => void;
  onDisconnect: () => void;
};

/** The caller's own account connection for a service that leaves its OAuth sign-in to each member. */
export const PersonalOAuthConnection = ({
  service,
  connection,
  isSaving,
  onAuthorized,
  onWaitingChange,
  onClose,
  onDisconnect
}: Props) => {
  const host = oauthProviderHostOf(service);
  const { projectId } = useProject();
  const { state, authorize, cancel } = useOAuthAuthorize({
    // A refused save is reported by the request's error toast.
    onAuthorized: (authorization) => onAuthorized(authorization.id).catch(() => undefined)
  });
  const isWaiting = state.status === "starting" || state.status === "pending";
  useEffect(() => {
    onWaitingChange(isWaiting);
    return () => onWaitingChange(false);
  }, [isWaiting]);

  const connect = () => {
    authorize({
      projectId,
      // An HTTP service's sign-in goes to the provider its settings name, so it sends no server URL.
      ...(service.type === AgentVaultServiceType.Mcp
        ? { serverUrl: serverUrlOf(service) ?? "" }
        : {}),
      serviceId: service.id,
      personal: true
    });
  };

  const status = connection?.status ?? AgentVaultOauthStatus.NotConnected;
  const isFailed = state.status === "failed";
  const missingScopes =
    connection?.requiredScopes.filter((scope) => !connection.grantedScopes.includes(scope)) ?? [];

  let detail: ReactNode;
  if (isSaving) detail = "Saving your connection.";
  else if (isWaiting) detail = `Finish signing in to ${host} in the window that opened.`;
  else if (state.status === "failed") detail = <span className="text-danger">{state.message}</span>;
  else if (!connection) detail = `Your sessions can't use ${service.name} until you connect.`;
  else if (status === AgentVaultOauthStatus.NeedsReauthorization)
    detail =
      connection.lastError ??
      `${host} no longer accepts this connection. Reconnect to keep using ${service.name}.`;
  else if (status === AgentVaultOauthStatus.NeedsAdditionalScopes)
    detail = `An agent requested scopes that aren't granted yet: ${missingScopes.join(", ")}. Reconnect to add them.`;
  else
    detail = (
      <>
        {connection.authorizedAt && (
          <span>Connected on {format(new Date(connection.authorizedAt), "MMM d, yyyy")}</span>
        )}
        <span className="break-words">
          Scopes: {connection.grantedScopes.length ? connection.grantedScopes.join(", ") : "None"}
        </span>
      </>
    );

  const needsAction = isFailed || status !== AgentVaultOauthStatus.Connected;
  let connectLabel = "Connect Account";
  if (isFailed) connectLabel = "Try Again";
  else if (connection) connectLabel = "Reconnect";

  return (
    <div className="flex flex-col gap-4">
      <Item variant="outline">
        <ItemContent className="min-w-0 gap-1">
          <span className="flex min-w-0 items-center gap-2 text-sm text-foreground">
            <span className="truncate" title={host}>
              {host}
            </span>
            <OAuthStatusBadge status={status} labels={CONNECTION_STATUS_LABELS} />
          </span>
          <span className="flex flex-col gap-0.5 text-xs text-muted">{detail}</span>
        </ItemContent>
      </Item>
      <DialogFooter className="sm:justify-between">
        {connection ? (
          <Button
            type="button"
            variant="danger"
            isDisabled={isWaiting || isSaving}
            onClick={onDisconnect}
          >
            Disconnect
          </Button>
        ) : (
          <span />
        )}
        <div className="flex gap-2">
          {isWaiting ? (
            <Button type="button" variant="ghost" onClick={cancel}>
              Cancel Sign-In
            </Button>
          ) : (
            <Button type="button" variant="ghost" isDisabled={isSaving} onClick={onClose}>
              Close
            </Button>
          )}
          <Button
            type="button"
            variant={needsAction ? "av" : "outline"}
            isPending={isWaiting || isSaving}
            onClick={connect}
          >
            {connectLabel}
          </Button>
        </div>
      </DialogFooter>
    </div>
  );
};
