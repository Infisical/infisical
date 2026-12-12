import { ReactNode, useState } from "react";
import { Link } from "@tanstack/react-router";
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
  useOrganization,
  useProject,
  useProjectPermission
} from "@app/context";
import { useListAgentVaultMcpGateways } from "@app/hooks/api/agentVault";
import { AgentVaultDocsUrls } from "@app/pages/agent-vault/agent-vault-docs-urls";

// One page covers any real project: the server caps MCP gateways per project below this.
const MAX_MCP_GATEWAYS = 20;

const Mono = ({ children }: { children: ReactNode }) => (
  <code className="font-mono text-xs text-foreground">{children}</code>
);

// The project's MCP gateways, for whoever can see proxies. One that has never connected can't answer yet, so its URL
// isn't offered.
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

  const { data, isPending, isError } = useListAgentVaultMcpGateways(
    projectId,
    { orderBy: "name", orderDirection: "asc", limit: MAX_MCP_GATEWAYS },
    { enabled: canReadProxies }
  );
  const mcpGateways = data?.mcpGateways ?? [];
  const endpoints = mcpGateways.flatMap((mcpGateway) =>
    mcpGateway.heartbeat
      ? [{ id: mcpGateway.id, name: mcpGateway.name, url: mcpGateway.mcpUrl }]
      : []
  );
  const neverConnectedNames = mcpGateways
    .filter((mcpGateway) => !mcpGateway.heartbeat)
    .map((mcpGateway) => mcpGateway.name);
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
  `${names.length === 1 ? `${names[0]} isn't` : `${names.join(", ")} aren't`} connected.`;

// Members see it once an MCP gateway can take app sign-ins. Admins always do, so they can find out how to set one up.
export const ConnectAppButton = ({
  endpoints,
  neverConnectedNames,
  isLoaded,
  isLoadFailed,
  canEditProxies
}: TMcpEndpoints) => {
  const { currentOrg } = useOrganization();
  const { projectId } = useProject();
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
              Use your MCP services from Claude, ChatGPT or another app.
            </DialogDescription>
          </DialogHeader>
          {selected ? (
            <div className="flex flex-col gap-4">
              {endpoints.length > 1 && (
                <Field>
                  <FieldLabel htmlFor="connect-app-mcp-gateway">MCP Gateway</FieldLabel>
                  <Select value={selected.id} onValueChange={setSelectedId}>
                    <SelectTrigger id="connect-app-mcp-gateway" className="w-full">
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
                  {neverConnectedNames.length === 1 ? "it" : "them"} with{" "}
                  <Mono>infisical agent-vault mcp-gateway</Mono> so members can connect apps.
                </>
              ) : (
                <>
                  <Link
                    to="/organizations/$orgId/projects/agent-vault/$projectId/mcp-gateways"
                    params={{ orgId: currentOrg.id, projectId }}
                    className="underline underline-offset-2 hover:text-foreground"
                  >
                    Create an MCP gateway
                  </Link>{" "}
                  so members can connect apps.
                </>
              )}
            </p>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
};
