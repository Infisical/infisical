import { type ReactNode, useState } from "react";
import { Alert } from "@infisical/cipher/ui/alert";
import { Button } from "@infisical/cipher/ui/button";
import { Icon } from "@infisical/cipher/ui/icon";
import { Tile } from "@infisical/cipher/ui/item";
import { Grid, Inline, Stack } from "@infisical/cipher/ui/layout";
import { Skeleton } from "@infisical/cipher/ui/skeleton";
import { Tabs } from "@infisical/cipher/ui/tabs";
import { SmallText, Text } from "@infisical/cipher/ui/text";

import {
  MCP_GATEWAY_OFF_MEMBER_TEXT,
  unavailableMcpGatewayOptionReason
} from "@app/helpers/agentVaultMcpGateways";

import { failed, saved } from "../../access/toast";
import { ProviderIcon } from "../../components/provider-icon";
import { useV4Adapter } from "../../data/adapters";
import { useGo } from "../../links";
import {
  CLI_SESSION_START,
  PLATFORM_OPTIONS,
  type TSessionStart
} from "../AgentVaultSessionsPage/sandbox";
import { ConnectAppTiles } from "../resources/connect-app-dialog";
import type { TConnectAppGuide } from "../resources/connect-app-guides";
import type { TAgentVaultMcpEndpoints } from "../resources/mcp-endpoints";
import { canStartSessionWith, ProxyState } from "./home-setup";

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

enum AgentKind {
  App = "app",
  Cli = "cli",
  Sandbox = "sandbox"
}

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

const OwnAgent = ({
  children,
  proxyState,
  base,
  canManageProxies
}: {
  /** What this kind of agent is for. */
  children: string;
  proxyState: ProxyState;
  base: string;
  canManageProxies: boolean;
}) => {
  const go = useGo();
  const about = <SmallText muted>{children}</SmallText>;
  if (proxyState === ProxyState.Healthy || proxyState === ProxyState.Unknown) return about;
  if (proxyState !== ProxyState.None)
    return (
      <Stack gap={12}>
        {about}
        <Alert
          tone="warn"
          actions={
            canManageProxies && (
              <Button variant="outline" size="sm" onClick={() => go(`${base}/proxies`)}>
                View proxies
              </Button>
            )
          }
        >
          {proxyState === ProxyState.NotStarted
            ? "No proxy is running in this project yet. You can set up your agent now, but it can't use your services until one is."
            : "No proxy in this project is responding right now. You can set up your agent now, but it can't use your services until one is back."}
        </Alert>
      </Stack>
    );
  if (!canManageProxies)
    return (
      <SmallText muted>
        {children} It needs a proxy, and this project has none yet. Ask a project admin to set one
        up.
      </SmallText>
    );
  return (
    <Stack gap={12}>
      <SmallText muted>
        {children} It needs a proxy that you run, and this project has none yet.
      </SmallText>
      <Inline>
        <Button variant="outline" onClick={() => go(`${base}/proxies?create=true`)}>
          Set up a proxy
        </Button>
      </Inline>
    </Stack>
  );
};

/** Every way to connect an agent. Each kind says what it still needs only once it is picked. */
export const ConnectAgent = ({
  projectId,
  base,
  mcpEndpoints,
  blocker,
  proxyState,
  canManageServices,
  canManageProxies,
  onSelectApp,
  onStartSession,
  onAddService
}: {
  projectId: string;
  /** The project's own path, for links to its other pages. */
  base: string;
  mcpEndpoints: TAgentVaultMcpEndpoints;
  blocker: ConnectBlocker | null;
  proxyState: ProxyState;
  canManageServices: boolean;
  canManageProxies: boolean;
  onSelectApp: (guide: TConnectAppGuide) => void;
  onStartSession: (start: TSessionStart) => void;
  onAddService: () => void;
}) => {
  const go = useGo();
  const [picked, setPicked] = useState<AgentKind>();
  const { options, canRead, isLoaded, isLoadFailed } = mcpEndpoints;
  const isProxyHealthy = proxyState === ProxyState.Healthy;
  const off = options.find((option) => option.blocked?.kind === "off");
  // The server refuses to create an MCP gateway for the same reason, so there is none to set up instead.
  const unavailableReason = unavailableMcpGatewayOptionReason(options);

  let apps = (
    <Stack gap={16}>
      <SmallText muted>
        Each app signs in as you, so there are no keys to copy. Apps can use your MCP services.
      </SmallText>
      <ConnectAppTiles onSelect={onSelectApp} />
    </Stack>
  );
  if (canRead && !isLoaded && !isLoadFailed) apps = <Skeleton className="h-24 w-full" />;
  else if (blocker === ConnectBlocker.CannotRead)
    apps = (
      <Notice>
        Your role can&apos;t see this project&apos;s MCP gateways. Ask a project admin how to
        connect an app.
      </Notice>
    );
  else if (blocker === ConnectBlocker.LoadFailed)
    apps = <Notice>Couldn&apos;t load your MCP gateways. Refresh the page to try again.</Notice>;
  else if (blocker === ConnectBlocker.NoAppService && canManageServices)
    apps = (
      <Notice
        actions={
          <Button variant="outline" icon="plus" onClick={onAddService}>
            Add an MCP service
          </Button>
        }
      >
        Claude, ChatGPT and other apps use MCP services, and this project has none yet. To use HTTP
        APIs and databases, start an agent with the Infisical CLI or in a sandbox.
      </Notice>
    );
  else if (blocker === ConnectBlocker.NoAppService)
    apps = (
      <Notice>
        Claude, ChatGPT and other apps use MCP services, and none are granted to you.
        {isProxyHealthy
          ? " You can still use your services with the Infisical CLI or in a sandbox."
          : " Ask a project admin to grant you one."}
      </Notice>
    );
  else if (blocker === ConnectBlocker.GatewayOff)
    apps =
      off && mcpEndpoints.canEditProxies ? (
        <Notice actions={<TurnOnMcpGateway projectId={projectId} mcpGatewayId={off.id} />}>
          Apps connect through the MCP gateway, which is turned off for this project.
        </Notice>
      ) : (
        <Notice>{MCP_GATEWAY_OFF_MEMBER_TEXT}</Notice>
      );
  else if (blocker === ConnectBlocker.NoGateway && unavailableReason)
    apps = <Notice>{unavailableReason}</Notice>;
  else if (blocker === ConnectBlocker.NoGateway)
    apps = (
      <Notice
        actions={
          canManageProxies && (
            <Button variant="outline" onClick={() => go(`${base}/mcp-gateways?create=true`)}>
              Set up an MCP gateway
            </Button>
          )
        }
      >
        Apps connect through an MCP gateway.{" "}
        {canManageProxies
          ? "Run your own to connect apps."
          : "Ask a project admin to set up an MCP gateway."}
      </Notice>
    );

  const canStartSession = canStartSessionWith(proxyState);
  const ownAgentProps = { proxyState, base, canManageProxies };
  const cli = (
    <Stack gap={16}>
      <OwnAgent {...ownAgentProps}>
        Start Claude Code, Codex or any command-line agent, on your machine or in CI. It can use
        your APIs and databases as well as MCP services.
      </OwnAgent>
      {canStartSession && (
        <Inline>
          <Button
            variant="accent"
            icon="terminal"
            onClick={() => onStartSession(CLI_SESSION_START)}
          >
            Get the command
          </Button>
        </Inline>
      )}
    </Stack>
  );
  const sandboxes = (
    <Stack gap={16}>
      <OwnAgent {...ownAgentProps}>
        Give each agent its own sandbox. It can use your APIs and databases as well as MCP services.
      </OwnAgent>
      {(canStartSession || canManageProxies) && (
        <Grid columns={4} min="tile" gap={8}>
          {PLATFORM_OPTIONS.map((option) => (
            <Tile
              key={option.value}
              layout="inline"
              title={option.name}
              media={
                option.logo ? (
                  <ProviderIcon icon={option.logo} alt="" size="md" />
                ) : (
                  <Icon name="server" size={16} />
                )
              }
              onClick={() => onStartSession({ platform: option.value })}
            />
          ))}
        </Grid>
      )}
    </Stack>
  );

  // Apps are the quickest way in, unless they can't be used here and a proxy already can.
  const suggested = blocker && isProxyHealthy ? AgentKind.Cli : AgentKind.App;
  return (
    <Tabs
      label="Kind of agent"
      variant="segmented"
      value={picked ?? suggested}
      onValueChange={(value) => setPicked(value as AgentKind)}
      tabs={[
        { value: AgentKind.App, label: "Apps", content: apps },
        { value: AgentKind.Cli, label: "Infisical CLI", content: cli },
        { value: AgentKind.Sandbox, label: "Sandboxes", content: sandboxes }
      ]}
    />
  );
};
