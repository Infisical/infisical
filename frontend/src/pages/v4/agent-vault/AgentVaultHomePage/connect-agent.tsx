import { type ReactNode } from "react";
import { Button } from "@infisical/cipher/ui/button";
import { Icon } from "@infisical/cipher/ui/icon";
import { Tile } from "@infisical/cipher/ui/item";
import { Grid, Inline, Stack } from "@infisical/cipher/ui/layout";
import { Link } from "@infisical/cipher/ui/link";
import { Skeleton } from "@infisical/cipher/ui/skeleton";
import { SmallText, Text } from "@infisical/cipher/ui/text";

import {
  MCP_GATEWAY_OFF_MEMBER_TEXT,
  unavailableMcpGatewayOptionReason
} from "@app/helpers/agentVaultMcpGateways";

import { failed, saved } from "../../access/toast";
import { useV4Adapter } from "../../data/adapters";
import { useGo } from "../../links";
import { ConnectAppTiles } from "../resources/connect-app-dialog";
import type { TConnectAppGuide } from "../resources/connect-app-guides";
import type { TAgentVaultMcpEndpoints } from "../resources/mcp-endpoints";

enum ConnectBlocker {
  CannotRead = "cannot-read",
  LoadFailed = "load-failed",
  NoAppService = "no-app-service",
  GatewayOff = "gateway-off",
  NoGateway = "no-gateway"
}

/** Why the caller can't connect an app right now, or null when they can. */
export const connectAppBlockerOf = (
  { options, endpoints, canRead, isLoaded, isLoadFailed }: TAgentVaultMcpEndpoints,
  hasAppService: boolean
) => {
  if (!canRead) return ConnectBlocker.CannotRead;
  if (isLoadFailed) return ConnectBlocker.LoadFailed;
  if (!hasAppService) return ConnectBlocker.NoAppService;
  if (!isLoaded || endpoints.length) return null;
  return options.some((option) => option.blocked?.kind === "off")
    ? ConnectBlocker.GatewayOff
    : ConnectBlocker.NoGateway;
};

/** An agent the caller runs themselves. It reaches services through a proxy, so it is offered once one exists. */
export const OwnAgentTile = ({ onSelect }: { onSelect: () => void }) => (
  <Tile
    layout="stacked"
    title="Your own agent"
    description="Sandbox, container or CI"
    media={<Icon name="terminal" size={16} />}
    onClick={onSelect}
  />
);

const Notice = ({ children, actions }: { children: ReactNode; actions?: ReactNode }) => (
  <Stack gap={12}>
    <Text muted>{children}</Text>
    {actions && <Inline gap={8}>{actions}</Inline>}
  </Stack>
);

const TurnOnMcpGateway = ({
  projectId,
  mcpGatewayId
}: {
  projectId: string;
  mcpGatewayId: string;
}) => {
  const update = useV4Adapter("agentVaultResources").useUpdateMcpGateway(projectId);
  const turnOn = async () => {
    try {
      await update.mutateAsync({ mcpGatewayId, enabled: true });
      saved("Managed MCP gateway enabled");
    } catch (error) {
      failed("Couldn't enable the managed MCP gateway", error);
    }
  };
  return (
    <Button variant="accent" loading={update.isPending} onClick={turnOn}>
      Turn on
    </Button>
  );
};

export const ConnectAgent = ({
  projectId,
  base,
  mcpEndpoints,
  blocker,
  hasProxy,
  isProxyConnected,
  canManageServices,
  canManageProxies,
  onSelectApp,
  onSelectOwnAgent,
  onAddService
}: {
  projectId: string;
  /** The project's own path, for links to its other pages. */
  base: string;
  mcpEndpoints: TAgentVaultMcpEndpoints;
  blocker: ConnectBlocker | null;
  hasProxy: boolean;
  /** Whether a proxy has ever connected, so an agent the caller runs has something to go through. */
  isProxyConnected: boolean;
  canManageServices: boolean;
  canManageProxies: boolean;
  onSelectApp: (guide: TConnectAppGuide) => void;
  onSelectOwnAgent: () => void;
  onAddService: () => void;
}) => {
  const go = useGo();
  const { options, canRead, isLoaded, isLoadFailed } = mcpEndpoints;
  const setUpProxy = (
    <Button variant="outline" onClick={() => go(`${base}/proxies?create=true`)}>
      Set up a proxy
    </Button>
  );
  const off = options.find((option) => option.blocked?.kind === "off");

  let blocked: ReactNode;
  if (blocker === ConnectBlocker.CannotRead)
    blocked = (
      <Notice>
        Your role can&apos;t see this project&apos;s MCP gateways. Ask a project admin how to
        connect an app.
      </Notice>
    );
  else if (blocker === ConnectBlocker.LoadFailed)
    blocked = <Notice>Couldn&apos;t load your MCP gateways. Refresh the page to try again.</Notice>;
  else if (blocker === ConnectBlocker.NoAppService && canManageServices)
    blocked = (
      <Notice
        actions={
          <>
            <Button variant="outline" icon="plus" onClick={onAddService}>
              Add an MCP service
            </Button>
            {!hasProxy && canManageProxies && setUpProxy}
          </>
        }
      >
        Claude, ChatGPT and other apps use MCP services, and this project has none yet. HTTP APIs
        and databases need an agent that runs behind a proxy.
      </Notice>
    );
  else if (blocker === ConnectBlocker.NoAppService)
    blocked = (
      <Notice>
        Claude, ChatGPT and other apps use MCP services, and none are granted to you.
        {isProxyConnected
          ? " You can still use your services from an agent you run."
          : " Ask a project admin to grant you one."}
      </Notice>
    );
  else if (blocker === ConnectBlocker.GatewayOff)
    blocked =
      off && mcpEndpoints.canEditProxies ? (
        <Notice actions={<TurnOnMcpGateway projectId={projectId} mcpGatewayId={off.id} />}>
          Apps connect through the MCP gateway, which is turned off for this project.
        </Notice>
      ) : (
        <Notice>{MCP_GATEWAY_OFF_MEMBER_TEXT}</Notice>
      );
  else if (blocker === ConnectBlocker.NoGateway)
    blocked = (
      <Notice
        actions={
          canManageProxies && (
            <>
              <Button variant="outline" onClick={() => go(`${base}/mcp-gateways?create=true`)}>
                Set up an MCP gateway
              </Button>
              {!hasProxy && setUpProxy}
            </>
          )
        }
      >
        {unavailableMcpGatewayOptionReason(options) ?? "Apps connect through an MCP gateway."}{" "}
        {canManageProxies
          ? "Run your own to connect apps."
          : "Ask a project admin to set up an MCP gateway."}
      </Notice>
    );

  if (canRead && !isLoaded && !isLoadFailed) return <Skeleton className="h-24 w-full" />;

  const ownAgent = isProxyConnected && <OwnAgentTile onSelect={onSelectOwnAgent} />;
  if (blocked)
    return (
      <Stack gap={16}>
        {blocked}
        {ownAgent && (
          <Grid columns={3} min="tile" gap={8}>
            {ownAgent}
          </Grid>
        )}
      </Stack>
    );
  return (
    <Stack gap={16}>
      <ConnectAppTiles onSelect={onSelectApp}>{ownAgent}</ConnectAppTiles>
      {!isProxyConnected && canManageProxies && (
        <SmallText muted>
          Running agents in your own sandbox or CI?{" "}
          <Link
            underline="always"
            // go.link reads a query value as text, and the create flag has to be a boolean.
            link={{
              ...go.link(`${base}/proxies`),
              ...(!hasProxy && { search: { create: true } as never })
            }}
          >
            {hasProxy ? "Start your proxy" : "Set up a proxy"}
          </Link>{" "}
          instead.
        </SmallText>
      )}
    </Stack>
  );
};
