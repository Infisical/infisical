import { ReactNode, useState } from "react";
import { PlugIcon } from "lucide-react";

import {
  Button,
  CopyButton,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DocumentationLinkBadge,
  Field,
  FieldLabel,
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from "@app/components/v3";
import {
  ProjectPermissionAgentVaultProxyActions,
  ProjectPermissionSub,
  useProject,
  useProjectPermission
} from "@app/context";
import { useListAgentVaultProxies } from "@app/hooks/api/agentVault";
import { AgentVaultDocsUrls } from "@app/pages/agent-vault/agent-vault-docs-urls";

// One page of proxies covers any real project; the list is filtered on the server.
const MAX_PROXIES = 20;

const Mono = ({ children }: { children: ReactNode }) => (
  <code className="font-mono text-xs text-foreground">{children}</code>
);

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
  const [isOpen, setIsOpen] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  if (!isLoaded || isLoadFailed) return null;
  if (!endpoints.length && !canEditProxies) return null;

  const selected = endpoints.find((endpoint) => endpoint.id === selectedId) ?? endpoints[0];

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
                <Field>
                  <FieldLabel htmlFor="connect-app-proxy">Proxy</FieldLabel>
                  <Select value={selected.id} onValueChange={setSelectedId}>
                    <SelectTrigger id="connect-app-proxy" className="w-full">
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
                </Field>
              )}
              <Field>
                <FieldLabel htmlFor="connect-app-mcp-url">MCP URL</FieldLabel>
                <InputGroup>
                  <InputGroupInput id="connect-app-mcp-url" value={selected.url} readOnly />
                  <InputGroupAddon align="inline-end">
                    <CopyButton key={selected.url} value={selected.url} ariaLabel="Copy MCP URL" />
                  </InputGroupAddon>
                </InputGroup>
              </Field>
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
                  {neverConnectedNames.length === 1 ? "it" : "them"} with <Mono>--mcp-port</Mono> so
                  members can connect apps.
                </>
              ) : (
                "Turn on a proxy's MCP endpoint in Proxies so members can connect apps."
              )}
            </p>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
};
