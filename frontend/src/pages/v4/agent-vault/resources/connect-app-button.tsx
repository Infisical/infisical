import { useState } from "react";
import { Button } from "@infisical/cipher/ui/button";
import { Combobox } from "@infisical/cipher/ui/combobox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle
} from "@infisical/cipher/ui/dialog";
import { DocumentationLink } from "@infisical/cipher/ui/documentation-link";
import { Field } from "@infisical/cipher/ui/field";
import { Input } from "@infisical/cipher/ui/input";
import { Inline, InlineGrow, Stack } from "@infisical/cipher/ui/layout";
import { Link } from "@infisical/cipher/ui/link";
import { CopyButton } from "@infisical/cipher/ui/sensitive-editor";
import { Text } from "@infisical/cipher/ui/text";

import {
  ProjectPermissionAgentVaultProxyActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";

import { useProjectPermission } from "../../access/permissions";
import { useV4Adapter } from "../../data/adapters";
import { v4Path } from "../../links";
import { AgentVaultDocs } from "./agent-vault-utils";

// One page covers any real project: the server caps MCP gateways per project below this.
const MAX_MCP_GATEWAYS = 20;

/**
 * The project's MCP gateways, for whoever can see proxies. One that has never connected can't answer yet, so its URL
 * isn't offered.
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
  const { data, isPending, error } = resources.useMcpGateways(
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
    isLoadFailed: Boolean(error) && !data,
    canEditProxies
  };
};

type TMcpEndpoints = ReturnType<typeof useAgentVaultMcpEndpoints>;

const notConnectedText = (names: string[]) =>
  `${names.length === 1 ? `${names[0]} isn't` : `${names.join(", ")} aren't`} connected. Start ${
    names.length === 1 ? "it" : "them"
  } with infisical agent-vault mcp-gateway so members can connect apps.`;

// Members see it once an MCP gateway can take app sign-ins. Admins always do, so they can find out how to set one up.
export const ConnectAppButton = ({
  orgId,
  projectId,
  endpoints,
  neverConnectedNames,
  isLoaded,
  isLoadFailed,
  canEditProxies,
  variant = "outline"
}: TMcpEndpoints & { orgId: string; projectId: string; variant?: "outline" | "accent" }) => {
  const [isOpen, setIsOpen] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  if (!isLoaded || isLoadFailed) return null;
  if (!endpoints.length && !canEditProxies) return null;

  const selected = endpoints.find((endpoint) => endpoint.id === selectedId) ?? endpoints[0];

  return (
    <>
      <Button variant={variant} onClick={() => setIsOpen(true)}>
        Connect an app
      </Button>
      <Dialog open={isOpen} onOpenChange={setIsOpen}>
        <DialogContent>
          <DialogHeader>
            <Inline gap={8} align="center">
              <DialogTitle>Connect an app</DialogTitle>
              <DocumentationLink href={AgentVaultDocs.appsGuide} subject="apps" />
            </Inline>
            <DialogDescription>
              Use your MCP services from Claude, ChatGPT or another app.
            </DialogDescription>
          </DialogHeader>
          {selected ? (
            <Stack gap={16}>
              {endpoints.length > 1 && (
                <Field label="MCP gateway" wide>
                  <Combobox
                    label="MCP gateway"
                    options={endpoints.map((endpoint) => ({
                      value: endpoint.id,
                      label: endpoint.name
                    }))}
                    value={selected.id}
                    onValueChange={setSelectedId}
                  />
                </Field>
              )}
              <Field label="MCP URL" wide>
                <Inline gap={8}>
                  <InlineGrow>
                    <Input mono readOnly value={selected.url} aria-label="MCP URL" />
                  </InlineGrow>
                  <CopyButton value={selected.url} label="Copy MCP URL" iconOnly />
                </Inline>
              </Field>
              <Text muted>
                Add this URL to Claude, ChatGPT or another app as a custom MCP server, then sign in
                to Infisical.
              </Text>
            </Stack>
          ) : (
            <Text muted>
              {neverConnectedNames.length ? (
                notConnectedText(neverConnectedNames)
              ) : (
                <>
                  <Link
                    underline="always"
                    link={{
                      to: v4Path(
                        "/organizations/$orgId/projects/agent-vault/$projectId/mcp-gateways"
                      ),
                      params: { orgId, projectId }
                    }}
                  >
                    Create an MCP gateway
                  </Link>{" "}
                  so members can connect apps.
                </>
              )}
            </Text>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
};
