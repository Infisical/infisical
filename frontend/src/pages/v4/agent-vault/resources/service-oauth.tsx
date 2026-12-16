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

export const PersonalOAuthForm = ({
  projectId,
  service,
  onOpenChange
}: {
  projectId: string;
  service: TAgentVaultService;
  onOpenChange: (open: boolean) => void;
}) => {
  const resources = useV4Adapter("agentVaultResources");
  const connectOauth = resources.useConnectPersonalOauth(projectId);
  const deleteValues = resources.useDeletePersonalValues(projectId);
  const [saving, setSaving] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const signInButton = useRef<HTMLButtonElement>(null);

  const connection = service.personalValues?.fields.find((entry) => entry.oauth)?.oauth ?? null;
  const status = connection?.status ?? AgentVaultOauthStatus.NotConnected;
  const host = oauthProviderHostOf(service);
  // An HTTP service's members sign in with the provider settings saved on it, so it names no server.
  const serverUrl = serverUrlOf(service);

  const save = async (authorizationId: string) => {
    setSaving(true);
    try {
      await connectOauth.mutateAsync({
        serviceId: service.id,
        credentialType: AgentVaultCredentialType.OAuth,
        authorizationId
      });
      saved(`Connected your ${host} account for ${service.name}`);
      onOpenChange(false);
    } catch (error) {
      failed(`Failed to connect your ${host} account`, error);
    } finally {
      setSaving(false);
    }
  };
  const { state, isWaiting, authorize, cancel } = useOAuthAuthorize({
    onAuthorized: (authorization) => {
      save(authorization.id).catch(() => undefined);
    }
  });
  const signIn = () =>
    authorize({
      projectId,
      ...(serverUrl ? { serverUrl } : {}),
      serviceId: service.id,
      personal: true
    });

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
