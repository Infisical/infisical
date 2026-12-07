import { ReactNode, useState } from "react";
import { Link } from "@tanstack/react-router";
import { CheckIcon, CopyIcon, PlugIcon, XIcon } from "lucide-react";

import { McpAppIcon } from "@app/components/agent-vault/McpApp";
import { createNotification } from "@app/components/notifications";
import {
  Button,
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  CodeBlock,
  DocumentationLinkBadge,
  IconButton,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from "@app/components/v3";
import { cn } from "@app/components/v3/utils";
import {
  ProjectPermissionAgentVaultProxyActions,
  ProjectPermissionSub,
  useOrganization,
  useProject,
  useProjectPermission
} from "@app/context";
import { copyToClipboard } from "@app/helpers/clipboard";
import { useListAgentVaultProxies } from "@app/hooks/api/agentVault";
import { AgentVaultDocsUrls } from "@app/pages/agent-vault/agent-vault-docs-urls";

// One page of proxies covers any real project; the list is filtered on the server.
const MAX_PROXIES = 20;

const SERVER_NAME = "agent-vault";

const Mono = ({ children }: { children: ReactNode }) => (
  <code className="font-mono text-xs text-foreground">{children}</code>
);

type TSetup = {
  key: string;
  label: string;
  // Step 2: how this app takes the URL. Step 3, allowing it on Infisical's page, is the same for every app.
  add: (mcpUrl: string) => ReactNode;
};

const Ui = ({ children }: { children: ReactNode }) => (
  <span className="text-foreground">{children}</span>
);

const SETUPS: TSetup[] = [
  {
    key: "claude",
    label: "Claude",
    add: () => (
      <>
        Open <Ui>Customize &gt; Connectors</Ui>, select +, then <Ui>Add custom connector</Ui>. Name
        it <Mono>{SERVER_NAME}</Mono>, paste the URL, keep{" "}
        <Ui>Use Claude&apos;s published identity</Ui>, then select Add and Connect.
      </>
    )
  },
  {
    key: "claude-code",
    label: "Claude Code",
    add: (mcpUrl) => (
      <div className="flex flex-col gap-2">
        <CodeBlock value={`claude mcp add --transport http ${SERVER_NAME} ${mcpUrl}`} />
        <span>
          Then run <Mono>/mcp</Mono> in Claude Code, select <Mono>{SERVER_NAME}</Mono> and sign in.
        </span>
      </div>
    )
  },
  {
    key: "chatgpt",
    label: "ChatGPT",
    add: () => (
      <>
        Open <Ui>Plugins</Ui>, select +, then <Ui>Add custom MCP server</Ui>. Name it{" "}
        <Mono>{SERVER_NAME}</Mono>, paste the URL as the Server URL, select OAuth, then{" "}
        <Ui>Create as a plugin</Ui> and install it.
      </>
    )
  },
  {
    key: "vscode",
    label: "VS Code",
    add: (mcpUrl) => (
      <div className="flex flex-col gap-2">
        <span>
          Add it to <Mono>.vscode/mcp.json</Mono>, or run <Ui>MCP: Add Server</Ui> from the Command
          Palette, then start the server and sign in when VS Code asks.
        </span>
        <CodeBlock
          value={JSON.stringify(
            { servers: { [SERVER_NAME]: { type: "http", url: mcpUrl } } },
            null,
            2
          )}
        />
      </div>
    )
  },
  {
    key: "codex",
    label: "Codex",
    add: (mcpUrl) => (
      <CodeBlock
        value={`codex mcp add ${SERVER_NAME} --url ${mcpUrl}\ncodex mcp login ${SERVER_NAME}`}
      />
    )
  },
  {
    key: "other",
    label: "Other app",
    add: () => (
      <>
        Add the URL as a remote MCP server in the app&apos;s settings, with OAuth sign-in, then
        connect it.
      </>
    )
  }
];

const SetupAppIcon = ({ setup }: { setup: TSetup }) =>
  setup.key === "other" ? (
    <span className="flex size-4 shrink-0 items-center justify-center text-muted">
      <PlugIcon className="size-3.5" />
    </span>
  ) : (
    <McpAppIcon
      app={{ name: setup.label, key: setup.key }}
      className="size-4 rounded-sm text-[10px]"
    />
  );

const Step = ({
  number,
  title,
  action,
  isLast,
  children
}: {
  number: number;
  title: string;
  action?: ReactNode;
  isLast?: boolean;
  children?: ReactNode;
}) => (
  <li className="flex gap-4">
    <div className="flex flex-col items-center">
      <span className="flex size-7 shrink-0 items-center justify-center rounded-full border border-border text-xs text-foreground">
        {number}
      </span>
      {!isLast && <span className="my-1 w-px flex-1 bg-border" />}
    </div>
    <div className={cn("flex min-w-0 flex-1 flex-col gap-1.5", !isLast && "pb-5")}>
      <div className="flex min-h-7 items-center justify-between gap-4">
        <span className="text-sm font-medium text-foreground">{title}</span>
        {action}
      </div>
      {children && <div className="text-sm text-label">{children}</div>}
    </div>
  </li>
);

const CopyUrlButton = ({ url }: { url: string }) => {
  const [isCopied, setIsCopied] = useState(false);
  return (
    <Button
      variant="outline"
      size="sm"
      className="shrink-0"
      onClick={async (event) => {
        try {
          await copyToClipboard(url, event.currentTarget);
          createNotification({ text: "MCP URL copied to clipboard", type: "success" });
          setIsCopied(true);
          setTimeout(() => setIsCopied(false), 2000);
        } catch {
          createNotification({
            type: "error",
            text: "Couldn't copy the MCP URL. Copy it by hand."
          });
        }
      }}
    >
      {isCopied ? <CheckIcon /> : <CopyIcon />}
      {isCopied ? "Copied" : "Copy MCP URL"}
    </Button>
  );
};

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

  const { data, isPending, isError } = useListAgentVaultProxies(
    projectId,
    { mcpEndpointEnabled: true, orderBy: "name", orderDirection: "asc", limit: MAX_PROXIES },
    { enabled: canReadProxies }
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
    canEditProxies
  };
};

type TMcpEndpoints = ReturnType<typeof useAgentVaultMcpEndpoints>;

// Claude and Claude Code share an icon, so the hint shows one of them.
const HINT_APPS = SETUPS.filter((setup) => ["claude", "chatgpt", "vscode"].includes(setup.key)).map(
  (setup) => ({ name: setup.label, key: setup.key })
);

const AppIcons = () => (
  <div className="flex shrink-0 -space-x-1">
    {HINT_APPS.map((app) => (
      <McpAppIcon key={app.key} app={app} className="size-7 ring-2 ring-container" />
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
  canEditProxies
}: TMcpEndpoints) => {
  const { projectId } = useProject();
  const { currentOrg } = useOrganization();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [setupKey, setSetupKey] = useState(SETUPS[0].key);
  const [isHintDismissed, setIsHintDismissed] = useState(() => readHintDismissed(projectId));

  if (!isLoaded || isLoadFailed) return null;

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
  const setup = SETUPS.find((option) => option.key === setupKey) ?? SETUPS[0];

  return (
    <Card className="mb-6">
      <CardHeader>
        <CardTitle>
          Use from Claude, ChatGPT and More
          <DocumentationLinkBadge href={AgentVaultDocsUrls.appsGuide} />
        </CardTitle>
        <CardDescription>
          Use your MCP services from Claude, ChatGPT or another app. You sign in once; credentials
          stay on the proxy.
        </CardDescription>
        {canEditProxies && (
          <CardAction>
            <Button variant="outline" size="sm" asChild>
              {proxiesLink}
            </Button>
          </CardAction>
        )}
      </CardHeader>
      <CardContent className="flex flex-col gap-5">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5 text-sm text-label">
          Set up Agent Vault in
          <Select value={setup.key} onValueChange={setSetupKey}>
            <SelectTrigger aria-label="App" className="h-8 w-auto gap-2">
              <SelectValue />
            </SelectTrigger>
            <SelectContent position="popper">
              {SETUPS.map((option) => (
                <SelectItem key={option.key} value={option.key}>
                  <span className="flex items-center gap-2">
                    <SetupAppIcon setup={option} />
                    {option.label}
                  </span>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {endpoints.length > 1 && (
            <>
              through
              <Select value={selected.id} onValueChange={setSelectedId}>
                <SelectTrigger aria-label="Proxy" className="h-8 w-auto gap-2">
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
            </>
          )}
        </div>
        <ol>
          <Step number={1} title="Copy the MCP URL" action={<CopyUrlButton url={selected.url} />}>
            <span className="break-all text-foreground">{selected.url}</span>
          </Step>
          <Step
            number={2}
            title={setup.key === "other" ? "Add it to your app" : `Add it to ${setup.label}`}
          >
            {setup.add(selected.url)}
          </Step>
          <Step number={3} title="Allow it on the Infisical page that opens" isLast />
        </ol>
      </CardContent>
    </Card>
  );
};
