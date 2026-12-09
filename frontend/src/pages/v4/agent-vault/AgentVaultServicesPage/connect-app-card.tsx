import { type ReactNode, useState } from "react";
import { Button } from "@infisical/cipher/ui/button";
import { Card } from "@infisical/cipher/ui/card";
import { CodeBlock } from "@infisical/cipher/ui/code-block";
import { Combobox } from "@infisical/cipher/ui/combobox";
import { DocumentationLink } from "@infisical/cipher/ui/documentation-link";
import { Icon } from "@infisical/cipher/ui/icon";
import { Inline, InlineGrow, Stack } from "@infisical/cipher/ui/layout";
import { Select } from "@infisical/cipher/ui/select";
import { Meta, Text } from "@infisical/cipher/ui/text";
import { Tooltip } from "@infisical/cipher/ui/tooltip";
import { Link } from "@tanstack/react-router";

import {
  ProjectPermissionAgentVaultProxyActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import { copyToClipboard } from "@app/helpers/clipboard";

import { useProjectPermission } from "../../access/permissions";
import { failed, saved } from "../../access/toast";
import { providerMedia } from "../../components/provider-label";
import { useV4Adapter } from "../../data/adapters";
import { v4Path } from "../../links";
import { AgentVaultDocs } from "../resources/agent-vault-utils";

import css from "./connect-app-card.module.css";

const proxiesRoute = v4Path("/organizations/$orgId/projects/agent-vault/$projectId/proxies");

// One page of proxies covers any real project; the list is filtered on the server.
const MAX_PROXIES = 20;

const SERVER_NAME = "agent-vault";

const TITLE = "Use from Claude, ChatGPT and more";

const Mono = ({ children }: { children: ReactNode }) => <Meta mono>{children}</Meta>;

const Ui = ({ children }: { children: ReactNode }) => <strong>{children}</strong>;

type TSetup = {
  key: string;
  label: string;
  // Step 2: how this app takes the URL. Step 3, allowing it on Infisical's page, is the same for every app.
  add: (mcpUrl: string) => ReactNode;
};

const SETUPS: TSetup[] = [
  {
    key: "claude",
    label: "Claude",
    add: () => (
      <Text muted>
        Open <Ui>Customize &gt; Connectors</Ui>, select +, then <Ui>Add custom connector</Ui>. Name
        it <Mono>{SERVER_NAME}</Mono>, paste the URL, keep{" "}
        <Ui>Use Claude&apos;s published identity</Ui>, then select Add and Connect.
      </Text>
    )
  },
  {
    key: "claude-code",
    label: "Claude Code",
    add: (mcpUrl) => (
      <Stack gap={8}>
        <CodeBlock
          label="Run in your terminal"
          copyLabel="Copy command"
          code={`claude mcp add --transport http ${SERVER_NAME} ${mcpUrl}`}
        />
        <Text muted>
          Then run <Mono>/mcp</Mono> in Claude Code, select <Mono>{SERVER_NAME}</Mono> and sign in.
        </Text>
      </Stack>
    )
  },
  {
    key: "chatgpt",
    label: "ChatGPT",
    add: () => (
      <Text muted>
        Open <Ui>Plugins</Ui>, select +, then <Ui>Add custom MCP server</Ui>. Name it{" "}
        <Mono>{SERVER_NAME}</Mono>, paste the URL as the Server URL, select OAuth, then{" "}
        <Ui>Create as a plugin</Ui> and install it.
      </Text>
    )
  },
  {
    key: "vscode",
    label: "VS Code",
    add: (mcpUrl) => (
      <Stack gap={8}>
        <Text muted>
          Add it to <Mono>.vscode/mcp.json</Mono>, or run <Ui>MCP: Add Server</Ui> from the Command
          Palette, then start the server and sign in when VS Code asks.
        </Text>
        <CodeBlock
          label=".vscode/mcp.json"
          copyLabel="Copy configuration"
          language="json"
          code={JSON.stringify(
            { servers: { [SERVER_NAME]: { type: "http", url: mcpUrl } } },
            null,
            2
          )}
        />
      </Stack>
    )
  },
  {
    key: "codex",
    label: "Codex",
    add: (mcpUrl) => (
      <CodeBlock
        label="Run in your terminal"
        copyLabel="Copy commands"
        code={`codex mcp add ${SERVER_NAME} --url ${mcpUrl}\ncodex mcp login ${SERVER_NAME}`}
      />
    )
  },
  {
    key: "other",
    label: "Other app",
    add: () => (
      <Text muted>
        Add the URL as a remote MCP server in the app&apos;s settings, with OAuth sign-in, then
        connect it.
      </Text>
    )
  }
];

const setupMedia = (setup: TSetup) =>
  setup.key === "other" ? <Icon name="apps" /> : providerMedia("mcp-app", setup.key);

const APP_OPTIONS = SETUPS.map((setup) => ({
  value: setup.key,
  label: setup.label,
  media: setupMedia(setup)
}));

// Claude and Claude Code share an icon, so the hint shows one of them.
const HINT_APPS = ["claude", "chatgpt", "vscode"];

const Step = ({
  number,
  title,
  action,
  children
}: {
  number: number;
  title: string;
  action?: ReactNode;
  children?: ReactNode;
}) => (
  <li className={css.step}>
    <span aria-hidden="true" className={css.marker}>
      {number}
    </span>
    <Stack gap={8} className={css.stepBody}>
      <Inline gap={16} align="center" justify="between">
        <Text>{title}</Text>
        {action}
      </Inline>
      {children}
    </Stack>
  </li>
);

const CopyUrlButton = ({ url }: { url: string }) => {
  const [isCopied, setIsCopied] = useState(false);
  return (
    <Button
      variant="outline"
      size="sm"
      icon={isCopied ? "check" : "copy"}
      onClick={async (event) => {
        try {
          await copyToClipboard(url, event.currentTarget);
          saved("MCP URL copied");
          setIsCopied(true);
          setTimeout(() => setIsCopied(false), 2000);
        } catch (error) {
          failed("Couldn't copy the MCP URL. Copy it by hand.", error);
        }
      }}
    >
      {isCopied ? "Copied" : "Copy MCP URL"}
    </Button>
  );
};

/**
 * The project's proxies with the MCP endpoint on, for whoever can see proxies. One that has never connected can't
 * answer yet, so its URL isn't offered.
 */
export const useAgentVaultMcpEndpoints = (projectId: string) => {
  const resources = useV4Adapter("agentVaultResources");
  const { permission } = useProjectPermission(projectId);
  const canReadProxies = permission.can(
    ProjectPermissionAgentVaultProxyActions.Read,
    ProjectPermissionSub.AgentVaultProxies
  );
  const canEditProxies = permission.can(
    ProjectPermissionAgentVaultProxyActions.Edit,
    ProjectPermissionSub.AgentVaultProxies
  );
  const { data, isPending, error } = resources.useProxies(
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
    isLoadFailed: Boolean(error) && !data,
    canEditProxies
  };
};

type TMcpEndpoints = ReturnType<typeof useAgentVaultMcpEndpoints>;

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

const neverConnectedText = (names: string[]) => (
  <>
    {names.length === 1
      ? `${names[0]} hasn't connected yet.`
      : `${names.join(", ")} haven't connected yet.`}{" "}
    Start {names.length === 1 ? "it" : "them"} with <Mono>--mcp-port</Mono> so members can sign in
    from their apps.
  </>
);

export const ConnectAppCard = ({
  orgId,
  projectId,
  endpoints,
  neverConnectedNames,
  isLoaded,
  isLoadFailed,
  canEditProxies
}: TMcpEndpoints & { orgId: string; projectId: string }) => {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [setupKey, setSetupKey] = useState(SETUPS[0].key);
  const [isHintDismissed, setIsHintDismissed] = useState(() => readHintDismissed(projectId));

  if (!isLoaded || isLoadFailed) return null;

  const proxiesButton = (label: string) => (
    <Button variant="outline" size="sm" asChild>
      <Link to={proxiesRoute} params={{ orgId, projectId }}>
        {label}
      </Link>
    </Button>
  );

  if (!endpoints.length) {
    if (!canEditProxies || isHintDismissed) return null;
    return (
      <Card size="sm">
        <Inline gap={16} align="center" wrap={false}>
          <Inline gap={4} align="center" wrap={false} aria-hidden="true">
            {HINT_APPS.map((key) => (
              <span key={key}>{providerMedia("mcp-app", key, "md")}</span>
            ))}
          </Inline>
          <InlineGrow>
            <Stack gap={2}>
              <Text>{TITLE}</Text>
              <Text muted>
                {neverConnectedNames.length
                  ? neverConnectedText(neverConnectedNames)
                  : "Turn on a proxy's MCP endpoint so members can sign in from their apps."}
              </Text>
            </Stack>
          </InlineGrow>
          {proxiesButton("Set up")}
          <Tooltip content="Dismiss">
            <Button
              variant="ghost"
              size="icon-xs"
              iconOnly
              icon="x"
              onClick={() => {
                storeHintDismissed(projectId);
                setIsHintDismissed(true);
              }}
            >
              Dismiss
            </Button>
          </Tooltip>
        </Inline>
      </Card>
    );
  }

  const selected = endpoints.find((endpoint) => endpoint.id === selectedId) ?? endpoints[0];
  const setup = SETUPS.find((option) => option.key === setupKey) ?? SETUPS[0];

  return (
    <Card
      title={TITLE}
      badges={<DocumentationLink href={AgentVaultDocs.appsGuide} subject="apps" />}
      description="Use your MCP services from Claude, ChatGPT or another app. You sign in once; credentials stay on the proxy."
      action={canEditProxies ? proxiesButton("Manage proxies") : undefined}
    >
      <Stack gap={20}>
        <Inline gap={8} align="center">
          <Text muted>Set up Agent Vault in</Text>
          <Select
            aria-label="App"
            size="sm"
            width="md"
            options={APP_OPTIONS}
            value={setup.key}
            onValueChange={setSetupKey}
          />
          {endpoints.length > 1 && (
            <>
              <Text muted>through</Text>
              <Combobox
                label="Proxy"
                width="md"
                options={endpoints.map((endpoint) => ({
                  value: endpoint.id,
                  label: endpoint.name
                }))}
                value={selected.id}
                onValueChange={setSelectedId}
              />
            </>
          )}
        </Inline>
        <ol className={css.steps}>
          <Step number={1} title="Copy the MCP URL" action={<CopyUrlButton url={selected.url} />}>
            <Meta mono className={css.url}>
              {selected.url}
            </Meta>
          </Step>
          <Step
            number={2}
            title={setup.key === "other" ? "Add it to your app" : `Add it to ${setup.label}`}
          >
            {setup.add(selected.url)}
          </Step>
          <Step number={3} title="Allow it on the Infisical page that opens" />
        </ol>
      </Stack>
    </Card>
  );
};
