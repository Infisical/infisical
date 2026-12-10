import { ReactNode, useState } from "react";
import { Link } from "@tanstack/react-router";
import { CheckIcon, CopyIcon, PlugIcon } from "lucide-react";

import { createNotification } from "@app/components/notifications";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DocumentationLinkBadge,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from "@app/components/v3";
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

const Mono = ({ children }: { children: ReactNode }) => (
  <code className="font-mono text-xs text-foreground">{children}</code>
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

const notConnectedText = (names: string[]) =>
  `${names.length === 1 ? `${names[0]} hasn't` : `${names.join(", ")} haven't`} connected yet.`;

// Members see it once a proxy can take app sign-ins. Admins always do, so they can find out how to turn it on.
export const ConnectAppButton = ({
  endpoints,
  neverConnectedNames,
  isLoaded,
  isLoadFailed,
  canEditProxies
}: TMcpEndpoints) => {
  const { projectId } = useProject();
  const { currentOrg } = useOrganization();
  const [isOpen, setIsOpen] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  if (!isLoaded || isLoadFailed) return null;
  if (!endpoints.length && !canEditProxies) return null;

  const selected = endpoints.find((endpoint) => endpoint.id === selectedId) ?? endpoints[0];
  const proxiesLink = (
    <Link
      to="/organizations/$orgId/projects/agent-vault/$projectId/proxies"
      params={{ orgId: currentOrg.id, projectId }}
    >
      Go to Proxies
    </Link>
  );

  return (
    <>
      <Button variant="outline" size="sm" onClick={() => setIsOpen(true)}>
        <PlugIcon />
        Connect an App
      </Button>
      <Dialog open={isOpen} onOpenChange={setIsOpen}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              Connect an App
              <DocumentationLinkBadge href={AgentVaultDocsUrls.appsGuide} />
            </DialogTitle>
            <DialogDescription>
              Use your MCP services from Claude, ChatGPT or another app. Credentials stay on the
              proxy.
            </DialogDescription>
          </DialogHeader>
          {selected ? (
            <div className="flex flex-col gap-4">
              {endpoints.length > 1 && (
                <div className="flex flex-col gap-1.5">
                  <span className="text-sm text-label">Proxy</span>
                  <Select value={selected.id} onValueChange={setSelectedId}>
                    <SelectTrigger aria-label="Proxy" className="w-full">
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
                </div>
              )}
              <div className="flex flex-col gap-1.5">
                <span className="text-sm text-label">MCP URL</span>
                <div className="flex items-center gap-2 rounded-md border border-border bg-container px-3 py-2">
                  <span className="min-w-0 flex-1 font-mono text-sm break-all text-foreground">
                    {selected.url}
                  </span>
                  <CopyUrlButton url={selected.url} />
                </div>
              </div>
              <p className="text-sm text-label">
                Add this URL to Claude, ChatGPT or another app as a custom MCP server, then sign in
                to Infisical.
              </p>
            </div>
          ) : (
            <p className="text-sm text-label">
              {neverConnectedNames.length ? (
                <>
                  {notConnectedText(neverConnectedNames)} Start{" "}
                  {neverConnectedNames.length === 1 ? "it" : "them"} with <Mono>--mcp-port</Mono>{" "}
                  so members can connect apps.
                </>
              ) : (
                "Turn on a proxy's MCP endpoint so members can connect apps."
              )}
            </p>
          )}
          {canEditProxies && (
            <DialogFooter>
              <Button variant="outline" asChild>
                {proxiesLink}
              </Button>
            </DialogFooter>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
};
