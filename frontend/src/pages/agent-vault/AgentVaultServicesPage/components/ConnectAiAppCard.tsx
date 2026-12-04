import { ReactNode } from "react";
import { Link } from "@tanstack/react-router";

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
          Name it <Mono>{SERVER_NAME}</Mono>, paste <Mono>{mcpUrl}</Mono> and keep the OAuth client
          set to <span className="text-foreground">Use Claude&apos;s published identity</span>.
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
          Then run <Mono>/mcp</Mono> in Claude Code, choose <Mono>{SERVER_NAME}</Mono> and sign in.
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
          Name it <Mono>{SERVER_NAME}</Mono>, paste <Mono>{mcpUrl}</Mono> as the Server URL and
          choose OAuth.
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

// The project's proxies with the MCP endpoint on, for whoever can see proxies.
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

  const { data, isPending } = useListAgentVaultProxies(
    projectId,
    { mcpEndpointEnabled: true, orderBy: "name", orderDirection: "asc", limit: MAX_PROXIES },
    { enabled: canReadProxies, refetchInterval: false }
  );
  const endpoints = (data?.proxies ?? []).flatMap((proxy) =>
    proxy.mcpEndpoint ? [{ id: proxy.id, name: proxy.name, url: proxy.mcpEndpoint.url }] : []
  );
  return { endpoints, isLoaded: canReadProxies && !isPending, canEditProxies };
};

type TMcpEndpoints = ReturnType<typeof useAgentVaultMcpEndpoints>;

export const ConnectAiAppCard = ({ endpoints, isLoaded, canEditProxies }: TMcpEndpoints) => {
  const { projectId } = useProject();
  const { currentOrg } = useOrganization();

  if (!isLoaded) return null;

  if (!endpoints.length) {
    if (!canEditProxies) return null;
    return (
      <p className="mb-6 text-sm text-label">
        To let members use these services from AI apps such as Claude and ChatGPT, turn on a
        proxy&apos;s MCP endpoint in{" "}
        <Link
          to="/organizations/$orgId/projects/agent-vault/$projectId/proxies"
          params={{ orgId: currentOrg.id, projectId }}
          className="text-foreground underline underline-offset-2 hover:text-accent"
        >
          Proxies
        </Link>
        .
      </p>
    );
  }

  // Every app's steps name one URL. With several proxies, each member picks theirs from the list above the steps.
  const setupUrl = endpoints.length === 1 ? endpoints[0].url : "<MCP URL>";

  return (
    <Card className="mb-6">
      <CardHeader>
        <CardTitle>
          Connect an AI App
          <DocumentationLinkBadge href={AgentVaultDocsUrls.aiAppsGuide} />
        </CardTitle>
        <CardDescription>
          Add an MCP URL to Claude, ChatGPT or another AI app to use your MCP services from it. You
          sign in once; credentials stay on the proxy.
        </CardDescription>
        {canEditProxies && (
          <CardAction>
            <Button variant="outline" size="sm" asChild>
              <Link
                to="/organizations/$orgId/projects/agent-vault/$projectId/proxies"
                params={{ orgId: currentOrg.id, projectId }}
              >
                Manage Proxies
              </Link>
            </Button>
          </CardAction>
        )}
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <ul className="divide-y divide-border rounded-md border border-border bg-container">
          {endpoints.map((endpoint) => (
            <li key={endpoint.id} className="flex min-h-10 items-center gap-3 px-3 py-1.5">
              <span className="w-40 shrink-0 truncate text-sm" title={endpoint.name}>
                {endpoint.name}
              </span>
              <code className="min-w-0 flex-1 truncate font-mono text-xs" title={endpoint.url}>
                {endpoint.url}
              </code>
              <CopyButton
                value={endpoint.url}
                ariaLabel={`Copy the MCP URL of ${endpoint.name}`}
                variant="ghost"
                size="xs"
              />
            </li>
          ))}
        </ul>
        <Tabs defaultValue={SETUPS[0].key}>
          <TabsList variant="av">
            {SETUPS.map((setup) => (
              <TabsTrigger key={setup.key} value={setup.key}>
                {setup.label}
              </TabsTrigger>
            ))}
          </TabsList>
          {SETUPS.map((setup) => (
            <TabsContent key={setup.key} value={setup.key} className="pt-3">
              {setup.render(setupUrl)}
            </TabsContent>
          ))}
        </Tabs>
      </CardContent>
    </Card>
  );
};
