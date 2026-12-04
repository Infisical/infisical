import { ReactNode, useState } from "react";
import { Link } from "@tanstack/react-router";
import { XIcon } from "lucide-react";

import { McpAppIcon } from "@app/components/agent-vault/McpApp";
import {
  Button,
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  CodeBlock,
  CopyButton,
  DocumentationLinkBadge,
  IconButton,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger
} from "@app/components/v3";
import {
  ProjectPermissionAgentVaultProxyActions,
  ProjectPermissionSub,
  useOrganization,
  useProject,
  useProjectPermission
} from "@app/context";
import { useListAgentVaultProxies } from "@app/hooks/api/agentVault";
import { AgentVaultDocsUrls } from "@app/pages/agent-vault/agent-vault-docs-urls";

// One page of proxies covers any real project; the list is filtered on the server.
const MAX_PROXIES = 20;

const SERVER_NAME = "agent-vault";

const Mono = ({ children }: { children: ReactNode }) => (
  <code className="font-mono text-xs text-foreground">{children}</code>
);

type TSetup = { key: string; label: string; render: (mcpUrl: string) => ReactNode };

// What each app asks for, kept to the few steps that differ. Every app then opens Infisical, where the member allows it.
const SETUPS: TSetup[] = [
  {
    key: "claude",
    label: "Claude",
    render: (mcpUrl) => (
      <ol className="flex list-decimal flex-col gap-1.5 pl-4 text-sm text-label">
        <li>
          In Claude, open <span className="text-foreground">Customize &gt; Connectors</span>, select
          +, then <span className="text-foreground">Add custom connector</span>.
        </li>
        <li>
          Name it <Mono>{SERVER_NAME}</Mono>, paste{" "}
          <span className="text-foreground">{mcpUrl}</span> and keep the OAuth client set to{" "}
          <span className="text-foreground">Use Claude&apos;s published identity</span>.
        </li>
        <li>Select Add, then Connect, then Allow on the Infisical page that opens.</li>
      </ol>
    )
  },
  {
    key: "claude-code",
    label: "Claude Code",
    render: (mcpUrl) => (
      <div className="flex flex-col gap-2 text-sm text-label">
        <CodeBlock value={`claude mcp add --transport http ${SERVER_NAME} ${mcpUrl}`} />
        <p>
          Then run <Mono>/mcp</Mono> in Claude Code, select <Mono>{SERVER_NAME}</Mono> and sign in.
          Select Allow on the Infisical page that opens.
        </p>
      </div>
    )
  },
  {
    key: "chatgpt",
    label: "ChatGPT",
    render: (mcpUrl) => (
      <ol className="flex list-decimal flex-col gap-1.5 pl-4 text-sm text-label">
        <li>
          In ChatGPT, open <span className="text-foreground">Plugins</span>, select +, then{" "}
          <span className="text-foreground">Add custom MCP server</span>.
        </li>
        <li>
          Name it <Mono>{SERVER_NAME}</Mono>, paste{" "}
          <span className="text-foreground">{mcpUrl}</span> as the Server URL and select OAuth.
        </li>
        <li>Select Create as a plugin, install it, then Allow on the Infisical page that opens.</li>
      </ol>
    )
  },
  {
    key: "vscode",
    label: "VS Code",
    render: (mcpUrl) => (
      <div className="flex flex-col gap-2 text-sm text-label">
        <p>
          Add it to <Mono>.vscode/mcp.json</Mono>, or run{" "}
          <span className="text-foreground">MCP: Add Server</span> from the Command Palette.
        </p>
        <CodeBlock
          value={JSON.stringify(
            { servers: { [SERVER_NAME]: { type: "http", url: mcpUrl } } },
            null,
            2
          )}
        />
        <p>Start the server, sign in when VS Code asks, then select Allow.</p>
      </div>
    )
  },
  {
    key: "codex",
    label: "Codex",
    render: (mcpUrl) => (
      <div className="flex flex-col gap-2 text-sm text-label">
        <CodeBlock
          value={`codex mcp add ${SERVER_NAME} --url ${mcpUrl}\ncodex mcp login ${SERVER_NAME}`}
        />
        <p>Select Allow on the Infisical page that opens.</p>
      </div>
    )
  }
];

// The project's proxies with the MCP endpoint on, for whoever can see proxies. One that has never connected can't answer
// yet, so its URL isn't offered.
export const useAgentVaultMcpEndpoints = () => {
  const { projectId } = useProject();
  const { permission } = useProjectPermission();
  const canReadProxies = permission.can(
    ProjectPermissionAgentVaultProxyActions.Read,
    ProjectPermissionSub.AgentVaultProxies
  );
  const canEditProxies = permission.can(
    ProjectPermissionAgentVaultProxyActions.Edit,
    ProjectPermissionSub.AgentVaultProxies
  );

  const { data, isPending, isError, refetch } = useListAgentVaultProxies(
    projectId,
    { mcpEndpointEnabled: true, orderBy: "name", orderDirection: "asc", limit: MAX_PROXIES },
    { enabled: canReadProxies, refetchInterval: false }
  );
  const proxies = data?.proxies ?? [];
  const endpoints = proxies.flatMap((proxy) =>
    proxy.mcpEndpoint && proxy.heartbeat
      ? [{ id: proxy.id, name: proxy.name, url: proxy.mcpEndpoint.url }]
      : []
  );
  const neverConnectedNames = proxies
    .filter((proxy) => proxy.mcpEndpoint && !proxy.heartbeat)
    .map((proxy) => proxy.name);
  return {
    endpoints,
    neverConnectedNames,
    isLoaded: canReadProxies && !isPending,
    isLoadFailed: isError && !data,
    onRetryLoad: () => refetch(),
    canEditProxies
  };
};

type TMcpEndpoints = ReturnType<typeof useAgentVaultMcpEndpoints>;

// Claude and Claude Code share an icon, so the hint shows one of them.
const HINT_APPS = SETUPS.filter((setup) => ["claude", "chatgpt", "vscode"].includes(setup.key)).map(
  (setup) => ({ name: setup.label, iconKey: setup.key })
);

const AppIcons = () => (
  <div className="flex shrink-0 -space-x-1">
    {HINT_APPS.map((app) => (
      <McpAppIcon key={app.iconKey} app={app} className="size-7 ring-2 ring-container" />
    ))}
  </div>
);

// Storage can be blocked, e.g. in a private window; the hint then just comes back on the next visit.
const hintDismissedKey = (projectId: string) =>
  `agent-vault-mcp-endpoint-hint-dismissed:${projectId}`;

const readHintDismissed = (projectId: string) => {
  try {
    return localStorage.getItem(hintDismissedKey(projectId)) === "true";
  } catch {
    return false;
  }
};

const storeHintDismissed = (projectId: string) => {
  try {
    localStorage.setItem(hintDismissedKey(projectId), "true");
  } catch {
    // See readHintDismissed
  }
};

export const ConnectAppCard = ({
  endpoints,
  neverConnectedNames,
  isLoaded,
  isLoadFailed,
  onRetryLoad,
  canEditProxies
}: TMcpEndpoints) => {
  const { projectId } = useProject();
  const { currentOrg } = useOrganization();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [isHintDismissed, setIsHintDismissed] = useState(() => readHintDismissed(projectId));

  if (!isLoaded) return null;

  if (isLoadFailed) {
    return (
      <div className="mb-6 flex items-center gap-2 text-sm text-label">
        Couldn&apos;t load the MCP URL.
        <Button variant="outline" size="xs" onClick={onRetryLoad}>
          Try Again
        </Button>
      </div>
    );
  }

  const proxiesLink = (
    <Link
      to="/organizations/$orgId/projects/agent-vault/$projectId/proxies"
      params={{ orgId: currentOrg.id, projectId }}
    >
      {canEditProxies && !endpoints.length ? "Set Up" : "Manage Proxies"}
    </Link>
  );

  if (!endpoints.length) {
    if (!canEditProxies || isHintDismissed) return null;
    return (
      <Card className="mb-6">
        <CardContent className="flex items-center gap-4">
          <AppIcons />
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="text-sm font-medium">Use from Claude, ChatGPT and More</span>
            <span className="text-sm text-label">
              {neverConnectedNames.length ? (
                <>
                  {neverConnectedNames.length === 1
                    ? `${neverConnectedNames[0]} hasn't connected yet.`
                    : `${neverConnectedNames.join(", ")} haven't connected yet.`}{" "}
                  Start {neverConnectedNames.length === 1 ? "it" : "them"} with{" "}
                  <Mono>--mcp-port</Mono> so members can sign in from their apps.
                </>
              ) : (
                "Turn on a proxy's MCP endpoint so members can sign in from their apps."
              )}
            </span>
          </div>
          <Button variant="outline" size="sm" asChild>
            {proxiesLink}
          </Button>
          <IconButton
            variant="ghost"
            size="xs"
            aria-label="Dismiss"
            onClick={() => {
              storeHintDismissed(projectId);
              setIsHintDismissed(true);
            }}
          >
            <XIcon />
          </IconButton>
        </CardContent>
      </Card>
    );
  }

  const selected = endpoints.find((endpoint) => endpoint.id === selectedId) ?? endpoints[0];

  return (
    <Card className="mb-6">
      <CardHeader>
        <CardTitle>
          Use from Claude, ChatGPT and More
          <DocumentationLinkBadge href={AgentVaultDocsUrls.appsGuide} />
        </CardTitle>
        <CardDescription>
          Add this MCP URL to Claude, ChatGPT or another app to use your MCP services from it. You
          sign in once; credentials stay on the proxy.
        </CardDescription>
        {canEditProxies && (
          <CardAction>
            <Button variant="outline" size="sm" asChild>
              {proxiesLink}
            </Button>
          </CardAction>
        )}
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="flex items-center gap-2">
          {endpoints.length > 1 && (
            <Select value={selected.id} onValueChange={setSelectedId}>
              <SelectTrigger aria-label="Proxy" className="w-48 shrink-0">
                <SelectValue />
              </SelectTrigger>
              <SelectContent position="popper">
                {endpoints.map((endpoint) => (
                  <SelectItem key={endpoint.id} value={endpoint.id}>
                    {endpoint.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
          <div className="flex h-9 min-w-0 flex-1 items-center gap-2 rounded-md border border-border bg-container pr-1.5 pl-3">
            <span className="min-w-0 flex-1 truncate text-sm" title={selected.url}>
              {selected.url}
            </span>
            <CopyButton value={selected.url} ariaLabel="Copy the MCP URL" />
          </div>
        </div>
        <Tabs defaultValue={SETUPS[0].key}>
          <TabsList variant="av">
            {SETUPS.map((setup) => (
              <TabsTrigger key={setup.key} value={setup.key}>
                <McpAppIcon
                  app={{ name: setup.label, iconKey: setup.key }}
                  className="size-4 rounded-sm text-[10px]"
                />
                {setup.label}
              </TabsTrigger>
            ))}
          </TabsList>
          {SETUPS.map((setup) => (
            <TabsContent key={setup.key} value={setup.key} className="pt-3">
              {setup.render(selected.url)}
            </TabsContent>
          ))}
        </Tabs>
      </CardContent>
    </Card>
  );
};
