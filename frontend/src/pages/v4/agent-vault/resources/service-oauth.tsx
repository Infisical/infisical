import { type ReactNode, useRef, useState } from "react";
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
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@infisical/cipher/ui/dialog";
import { Item } from "@infisical/cipher/ui/item";
import { Inline, Stack } from "@infisical/cipher/ui/layout";
import { SmallText, StatusText } from "@infisical/cipher/ui/text";

import {
  hostPatternOf,
  oauthProviderHostOf,
  serverUrlOf
} from "@app/components/agent-vault/service-sheet/serviceSchema";
import { AgentVaultCredentialType, AgentVaultOauthStatus } from "@app/hooks/api/agentVault/enums";
import type { TAgentVaultService } from "@app/hooks/api/agentVault/types";

import { failed, saved } from "../../access/toast";
import { useV4Adapter } from "../../data/adapters";
import { formatDay, OAUTH_STATUS_TEXT } from "./agent-vault-utils";
import { useOAuthAuthorize } from "./oauth";
import { ServiceIcon } from "./shared";

const STATUS_TONE = {
  [AgentVaultOauthStatus.Connected]: "ok",
  [AgentVaultOauthStatus.NeedsReauthorization]: "bad",
  [AgentVaultOauthStatus.NeedsAdditionalScopes]: "warn",
  [AgentVaultOauthStatus.NotConnected]: "outline"
} as const;

export const OAuthStatusBadge = ({ status }: { status: AgentVaultOauthStatus }) => (
  <Badge tone={STATUS_TONE[status]} dot>
    {OAUTH_STATUS_TEXT[status]}
  </Badge>
);

// A member connects an account rather than authorizing a service, so their status reads that way.
const CONNECTION_STATUS_TEXT: Record<AgentVaultOauthStatus, string> = {
  [AgentVaultOauthStatus.Connected]: "Connected",
  [AgentVaultOauthStatus.NeedsReauthorization]: "Needs reconnecting",
  [AgentVaultOauthStatus.NeedsAdditionalScopes]: "Missing scopes",
  [AgentVaultOauthStatus.NotConnected]: "Not connected"
};

const scopeText = (scopes: string[]) => (scopes.length ? scopes.join(", ") : "None");

// Signs the caller in to a service that leaves its OAuth sign-in to each member and saves the account as their
// connection, so a page can start it straight from a button. One sign-in runs at a time: starting another replaces it.
export const usePersonalOAuthSignIn = (
  projectId: string,
  {
    onConnected,
    onFailed
  }: {
    onConnected?: () => void;
    onFailed?: (message: string, service: TAgentVaultService) => void;
  } = {}
) => {
  const connectOauth = useV4Adapter("agentVaultResources").useConnectPersonalOauth(projectId);
  const [service, setService] = useState<TAgentVaultService | null>(null);
  // Tracked apart from the sign-in, which a new one replaces while this save is still running.
  const [savingServiceId, setSavingServiceId] = useState<string | null>(null);
  // The sign-in finishes after a render or more, so its save reads the service it started for, not a stale closure.
  const serviceRef = useRef<TAgentVaultService | null>(null);

  const save = async (authorizationId: string) => {
    const target = serviceRef.current;
    if (!target) return;
    const host = oauthProviderHostOf(target);
    setSavingServiceId(target.id);
    try {
      await connectOauth.mutateAsync({
        serviceId: target.id,
        credentialType: AgentVaultCredentialType.OAuth,
        authorizationId
      });
      saved(`Connected your ${host} account for ${target.name}`);
      onConnected?.();
    } catch (error) {
      failed(`Failed to connect your ${host} account`, error);
    } finally {
      setSavingServiceId((current) => (current === target.id ? null : current));
    }
  };
  const { state, isWaiting, authorize, cancel } = useOAuthAuthorize({
    onAuthorized: (authorization) => {
      save(authorization.id).catch(() => undefined);
    },
    onFailed: (message) => {
      if (serviceRef.current) onFailed?.(message, serviceRef.current);
    }
  });

  // Call straight from the click handler, so the browser lets the sign-in window open.
  const signIn = (target: TAgentVaultService) => {
    serviceRef.current = target;
    setService(target);
    // An HTTP service's members sign in with the provider settings saved on it, so it names no server.
    const serverUrl = serverUrlOf(target);
    authorize({
      projectId,
      ...(serverUrl ? { serverUrl } : {}),
      serviceId: target.id,
      personal: true
    });
  };

  return {
    state,
    isWaiting,
    saving: savingServiceId !== null,
    waitingServiceId: isWaiting ? (service?.id ?? null) : null,
    savingServiceId,
    signIn,
    cancel
  };
};

export const PersonalOAuthForm = ({
  projectId,
  service,
  onOpenChange
}: {
  projectId: string;
  service: TAgentVaultService;
  onOpenChange: (open: boolean) => void;
}) => {
  const deleteValues = useV4Adapter("agentVaultResources").useDeletePersonalValues(projectId);
  const [disconnecting, setDisconnecting] = useState(false);
  const signInButton = useRef<HTMLButtonElement>(null);

  const connection = service.personalValues?.fields.find((entry) => entry.oauth)?.oauth ?? null;
  const status = connection?.status ?? AgentVaultOauthStatus.NotConnected;
  const host = oauthProviderHostOf(service);
  const {
    state,
    isWaiting,
    saving,
    signIn: startSignIn,
    cancel
  } = usePersonalOAuthSignIn(projectId, { onConnected: () => onOpenChange(false) });
  const signIn = () => startSignIn(service);

  const isFailed = state.status === "failed";
  const granted = new Set(connection?.grantedScopes ?? []);
  const missing = (connection?.requiredScopes ?? []).filter((scope) => !granted.has(scope));
  let detail: ReactNode;
  if (saving) detail = "Saving your connection.";
  else if (isWaiting) detail = `Finish signing in to ${host} in the window that opened.`;
  else if (state.status === "failed")
    detail = (
      <StatusText tone="bad" icon="alert-c">
        {state.message}
      </StatusText>
    );
  else if (!connection) detail = `Your sessions can't use ${service.name} until you connect.`;
  else if (status === AgentVaultOauthStatus.NeedsReauthorization)
    detail =
      connection.lastError ??
      `${host} no longer accepts this connection. Reconnect to keep using ${service.name}.`;
  else if (status === AgentVaultOauthStatus.NeedsAdditionalScopes)
    detail = `An agent requested scopes that aren't granted yet: ${missing.join(", ")}. Reconnect to add them.`;
  else
    detail = (
      <Stack gap={2}>
        {connection.authorizedAt && (
          <SmallText muted>Connected on {formatDay(connection.authorizedAt)}</SmallText>
        )}
        <SmallText muted>Scopes: {scopeText(connection.grantedScopes)}</SmallText>
      </Stack>
    );

  const needsAction = isFailed || status !== AgentVaultOauthStatus.Connected;
  let signInLabel = "Connect account";
  if (isFailed) signInLabel = "Try again";
  else if (connection) signInLabel = "Reconnect";
  let busyReason: string | undefined;
  if (saving) busyReason = "Wait for the connection to finish";
  else if (isWaiting) busyReason = "Finish or cancel signing in first";

  return (
    <>
      <DialogContent
        pending={saving || isWaiting}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          signInButton.current?.focus();
        }}
      >
        <DialogHeader>
          <DialogTitle>
            {connection
              ? `Your account for ${service.name}`
              : `Connect your account for ${service.name}`}
          </DialogTitle>
          <DialogDescription>
            Your sessions use your own account for this service. Only your sessions can use it.
          </DialogDescription>
        </DialogHeader>
        <Item
          variant="outline"
          media={<ServiceIcon hostPattern={hostPatternOf(service)} serviceType={service.type} />}
          title={host}
          badge={
            <Badge tone={STATUS_TONE[status]} dot>
              {CONNECTION_STATUS_TEXT[status]}
            </Badge>
          }
          description={detail}
        />
        <DialogFooter>
          <Inline gap={8} justify="between" style={{ width: "100%" }}>
            {connection ? (
              <Button
                variant="danger-ghost"
                disabledReason={busyReason}
                onClick={() => setDisconnecting(true)}
              >
                Disconnect
              </Button>
            ) : (
              <span />
            )}
            <Inline gap={8}>
              {isWaiting ? (
                <Button variant="ghost" onClick={cancel}>
                  Cancel sign-in
                </Button>
              ) : (
                <Button
                  variant="ghost"
                  disabledReason={busyReason}
                  onClick={() => onOpenChange(false)}
                >
                  Close
                </Button>
              )}
              <Button
                ref={signInButton}
                variant={needsAction ? "accent" : "outline"}
                loading={saving || isWaiting}
                loadingLabel={saving ? "Connecting" : "Waiting for sign-in"}
                onClick={signIn}
              >
                {signInLabel}
              </Button>
            </Inline>
          </Inline>
        </DialogFooter>
      </DialogContent>
      <AlertDialog open={disconnecting} onOpenChange={setDisconnecting}>
        <AlertDialogContent tone="danger">
          <AlertDialogHeader>
            <AlertDialogTitle>{`Disconnect your ${host} account?`}</AlertDialogTitle>
            <AlertDialogDescription>
              {`Until you connect again, your sessions can't reach ${service.name}.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={async () => {
                try {
                  await deleteValues.mutateAsync({ serviceId: service.id });
                  saved(`Your ${host} account was disconnected from ${service.name}`);
                  onOpenChange(false);
                } catch (error) {
                  failed(`Failed to disconnect your ${host} account`, error);
                }
              }}
            >
              Disconnect
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
};
