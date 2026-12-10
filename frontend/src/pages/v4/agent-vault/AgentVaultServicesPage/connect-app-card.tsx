import { useState } from "react";
import { Button } from "@infisical/cipher/ui/button";
import { Combobox } from "@infisical/cipher/ui/combobox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@infisical/cipher/ui/dialog";
import { DocumentationLink } from "@infisical/cipher/ui/documentation-link";
import { Field } from "@infisical/cipher/ui/field";
import { Inline, InlineGrow, Stack } from "@infisical/cipher/ui/layout";
import { Meta, Text } from "@infisical/cipher/ui/text";
import { Link } from "@tanstack/react-router";

import {
  ProjectPermissionAgentVaultProxyActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import { copyToClipboard } from "@app/helpers/clipboard";

import { useProjectPermission } from "../../access/permissions";
import { failed, saved } from "../../access/toast";
import { useV4Adapter } from "../../data/adapters";
import { v4Path } from "../../links";
import { AgentVaultDocs } from "../resources/agent-vault-utils";

import css from "./connect-app-card.module.css";

const proxiesRoute = v4Path("/organizations/$orgId/projects/agent-vault/$projectId/proxies");

// One page of proxies covers any real project; the list is filtered on the server.
const MAX_PROXIES = 20;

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

const notConnectedText = (names: string[]) =>
  `${names.length === 1 ? `${names[0]} hasn't` : `${names.join(", ")} haven't`} connected yet. Start ${
    names.length === 1 ? "it" : "them"
  } with --mcp-port so members can connect apps.`;

// Members see it once a proxy can take app sign-ins. Admins always do, so they can find out how to turn it on.
export const ConnectAppButton = ({
  orgId,
  projectId,
  endpoints,
  neverConnectedNames,
  isLoaded,
  isLoadFailed,
  canEditProxies
}: TMcpEndpoints & { orgId: string; projectId: string }) => {
  const [isOpen, setIsOpen] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  if (!isLoaded || isLoadFailed) return null;
  if (!endpoints.length && !canEditProxies) return null;

  const selected = endpoints.find((endpoint) => endpoint.id === selectedId) ?? endpoints[0];

  return (
    <>
      <Button variant="outline" onClick={() => setIsOpen(true)}>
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
              Use your MCP services from Claude, ChatGPT or another app. Credentials stay on the
              proxy.
            </DialogDescription>
          </DialogHeader>
          {selected ? (
            <Stack gap={16}>
              {endpoints.length > 1 && (
                <Field label="Proxy" wide>
                  <Combobox
                    label="Proxy"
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
                <Inline gap={8} align="center" wrap={false}>
                  <InlineGrow>
                    <Meta mono className={css.url}>
                      {selected.url}
                    </Meta>
                  </InlineGrow>
                  <CopyUrlButton url={selected.url} />
                </Inline>
              </Field>
              <Text muted>
                Add this URL to Claude, ChatGPT or another app as a custom MCP server, then sign in
                to Infisical.
              </Text>
            </Stack>
          ) : (
            <Text muted>
              {neverConnectedNames.length
                ? notConnectedText(neverConnectedNames)
                : "Turn on a proxy's MCP endpoint so members can connect apps."}
            </Text>
          )}
          {canEditProxies && (
            <DialogFooter>
              <Button variant="outline" asChild>
                <Link to={proxiesRoute} params={{ orgId, projectId }}>
                  Go to proxies
                </Link>
              </Button>
            </DialogFooter>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
};
