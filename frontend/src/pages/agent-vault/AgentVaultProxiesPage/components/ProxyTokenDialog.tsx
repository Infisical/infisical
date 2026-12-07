import { TriangleAlertIcon } from "lucide-react";

import {
  Alert,
  AlertDescription,
  Button,
  CodeBlock,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger
} from "@app/components/v3";
import { TAgentVaultProxyWithToken } from "@app/hooks/api/agentVault/types";

// The port apps reach the MCP endpoint on, when it's on. Any free port works; the docs use this one.
const MCP_PORT = 8443;
const mcpFlag = (mcp: boolean) => (mcp ? ` --mcp-port ${MCP_PORT} --mcp-tls-enabled=false` : "");

const cliCommand = (token: string, siteUrl: string, mcp: boolean) =>
  `INFISICAL_AGENT_VAULT_PROXY_TOKEN=${token} \\
infisical agent-vault proxy \\
  --domain ${siteUrl}${mcpFlag(mcp)}`;

const systemdEnvFile = (token: string) => `INFISICAL_AGENT_VAULT_PROXY_TOKEN=${token}`;

const systemdUnit = (siteUrl: string, mcp: boolean) =>
  `[Unit]
Description=Infisical Agent Vault proxy
After=network-online.target
Wants=network-online.target

[Service]
EnvironmentFile=/etc/infisical/agent-vault-proxy.env
ExecStart=/usr/local/bin/infisical agent-vault proxy --domain ${siteUrl}${mcpFlag(mcp)}
Restart=always

[Install]
WantedBy=multi-user.target`;

const dockerCommand = (token: string, siteUrl: string, mcp: boolean) =>
  `docker run -d --name agent-vault-proxy \\
  -p 17323:17323 \\${mcp ? `\n  -p ${MCP_PORT}:${MCP_PORT} \\` : ""}
  -v agent-vault-proxy:/etc/infisical/agent-vault \\
  -e INFISICAL_AGENT_VAULT_PROXY_TOKEN=${token} \\
  infisical/cli agent-vault proxy \\
  --domain ${siteUrl}${mcpFlag(mcp)}`;

const kubernetesManifest = (token: string, siteUrl: string, mcp: boolean) =>
  `apiVersion: v1
kind: Secret
metadata:
  name: agent-vault-proxy
type: Opaque
stringData:
  INFISICAL_AGENT_VAULT_PROXY_TOKEN: ${token}
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: agent-vault-proxy
spec:
  replicas: 2
  selector:
    matchLabels:
      app: agent-vault-proxy
  template:
    metadata:
      labels:
        app: agent-vault-proxy
    spec:
      containers:
        - name: agent-vault-proxy
          image: infisical/cli
          args: ["agent-vault", "proxy", "--domain", "${siteUrl}"${mcp ? `, "--mcp-port", "${MCP_PORT}", "--mcp-tls-enabled=false"` : ""}]
          envFrom:
            - secretRef:
                name: agent-vault-proxy
          ports:
            - containerPort: 17323${mcp ? `\n            - containerPort: ${MCP_PORT}` : ""}`;

type Props = {
  proxyToken: TAgentVaultProxyWithToken | null;
  onOpenChange: (isOpen: boolean) => void;
};

export const ProxyTokenDialog = ({ proxyToken, onOpenChange }: Props) => {
  const token = proxyToken?.proxyToken ?? "";
  const mcp = Boolean(proxyToken?.proxy.mcpEndpointEnabled);
  const { protocol, hostname, port } = window.location;
  const siteUrl = `${protocol}//${hostname}${port && port !== "80" ? `:${port}` : ""}`;

  return (
    <Dialog open={Boolean(proxyToken)} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl" onInteractOutside={(event) => event.preventDefault()}>
        <DialogHeader>
          <DialogTitle>Proxy Token</DialogTitle>
          <DialogDescription>
            Start the proxy with this token. You can run it on as many machines as you need.
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-4">
          <Alert variant="warning">
            <TriangleAlertIcon />
            <AlertDescription>
              This token is shown only once. It works until you rotate it or revoke the proxy&apos;s
              access.
            </AlertDescription>
          </Alert>

          <CodeBlock value={token} label="Proxy token" />

          <Tabs defaultValue="cli">
            <TabsList variant="av" aria-label="Deployment target">
              <TabsTrigger value="cli">CLI</TabsTrigger>
              <TabsTrigger value="systemd">systemd</TabsTrigger>
              <TabsTrigger value="docker">Docker</TabsTrigger>
              <TabsTrigger value="kubernetes">Kubernetes</TabsTrigger>
            </TabsList>
            <TabsContent value="cli">
              <CodeBlock value={cliCommand(token, siteUrl, mcp)} label="Command" />
            </TabsContent>
            <TabsContent value="systemd" className="flex flex-col gap-4">
              <CodeBlock
                value={systemdEnvFile(token)}
                label="/etc/infisical/agent-vault-proxy.env (chmod 600)"
              />
              <CodeBlock
                value={systemdUnit(siteUrl, mcp)}
                label="/etc/systemd/system/agent-vault-proxy.service"
              />
            </TabsContent>
            <TabsContent value="docker">
              <CodeBlock value={dockerCommand(token, siteUrl, mcp)} label="Command" />
            </TabsContent>
            <TabsContent value="kubernetes">
              <CodeBlock value={kubernetesManifest(token, siteUrl, mcp)} label="Manifest" />
            </TabsContent>
          </Tabs>

          {mcp && (
            <p className="text-xs text-accent">
              Serve TLS with <code className="font-mono">--mcp-tls-cert</code> and{" "}
              <code className="font-mono">--mcp-tls-key</code>, or put TLS in front and pass{" "}
              <code className="font-mono">--mcp-tls-enabled=false</code>.
            </p>
          )}
        </div>

        <DialogFooter>
          <Button variant="av" onClick={() => onOpenChange(false)}>
            Done
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
