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
import { TAgentVaultMcpGatewayWithToken } from "@app/hooks/api/agentVault/types";

const cliCommand = (token: string, siteUrl: string) =>
  `INFISICAL_AGENT_VAULT_MCP_GATEWAY_TOKEN=${token} \\
infisical agent-vault mcp-gateway \\
  --domain ${siteUrl} \\
  --tls-enabled=false`;

const systemdEnvFile = (token: string) => `INFISICAL_AGENT_VAULT_MCP_GATEWAY_TOKEN=${token}`;

const systemdUnit = (siteUrl: string) =>
  `[Unit]
Description=Infisical Agent Vault MCP gateway
After=network-online.target
Wants=network-online.target

[Service]
EnvironmentFile=/etc/infisical/agent-vault-mcp-gateway.env
ExecStart=/usr/local/bin/infisical agent-vault mcp-gateway --domain ${siteUrl} --tls-enabled=false
Restart=always

[Install]
WantedBy=multi-user.target`;

const dockerCommand = (token: string, siteUrl: string) =>
  `docker run -d --name agent-vault-mcp-gateway \\
  -p 17324:17324 \\
  -e INFISICAL_AGENT_VAULT_MCP_GATEWAY_TOKEN=${token} \\
  infisical/cli agent-vault mcp-gateway \\
  --domain ${siteUrl} \\
  --tls-enabled=false`;

const kubernetesManifest = (token: string, siteUrl: string) =>
  `apiVersion: v1
kind: Secret
metadata:
  name: agent-vault-mcp-gateway
type: Opaque
stringData:
  INFISICAL_AGENT_VAULT_MCP_GATEWAY_TOKEN: ${token}
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: agent-vault-mcp-gateway
spec:
  replicas: 2
  selector:
    matchLabels:
      app: agent-vault-mcp-gateway
  template:
    metadata:
      labels:
        app: agent-vault-mcp-gateway
    spec:
      containers:
        - name: agent-vault-mcp-gateway
          image: infisical/cli
          args: ["agent-vault", "mcp-gateway", "--domain", "${siteUrl}", "--tls-enabled=false"]
          envFrom:
            - secretRef:
                name: agent-vault-mcp-gateway
          ports:
            - containerPort: 17324`;

type Props = {
  mcpGatewayToken: TAgentVaultMcpGatewayWithToken | null;
  onOpenChange: (isOpen: boolean) => void;
};

export const McpGatewayTokenDialog = ({ mcpGatewayToken, onOpenChange }: Props) => {
  const token = mcpGatewayToken?.mcpGatewayToken ?? "";
  const { protocol, hostname, port } = window.location;
  const siteUrl = `${protocol}//${hostname}${port && port !== "80" ? `:${port}` : ""}`;

  return (
    <Dialog open={Boolean(mcpGatewayToken)} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl" onInteractOutside={(event) => event.preventDefault()}>
        <DialogHeader>
          <DialogTitle>MCP Gateway Token</DialogTitle>
          <DialogDescription>
            Start the MCP gateway with this token. You can run it on as many machines as you need.
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-4">
          <Alert variant="warning">
            <TriangleAlertIcon />
            <AlertDescription>
              This token is shown only once. It works until you rotate it or revoke the MCP
              gateway&apos;s access.
            </AlertDescription>
          </Alert>

          <CodeBlock value={token} label="MCP gateway token" />

          <Tabs defaultValue="cli">
            <TabsList variant="av" aria-label="Deployment target">
              <TabsTrigger value="cli">CLI</TabsTrigger>
              <TabsTrigger value="systemd">systemd</TabsTrigger>
              <TabsTrigger value="docker">Docker</TabsTrigger>
              <TabsTrigger value="kubernetes">Kubernetes</TabsTrigger>
            </TabsList>
            <TabsContent value="cli">
              <CodeBlock value={cliCommand(token, siteUrl)} label="Command" />
            </TabsContent>
            <TabsContent value="systemd" className="flex flex-col gap-4">
              <CodeBlock
                value={systemdEnvFile(token)}
                label="/etc/infisical/agent-vault-mcp-gateway.env (chmod 600)"
              />
              <CodeBlock
                value={systemdUnit(siteUrl)}
                label="/etc/systemd/system/agent-vault-mcp-gateway.service"
              />
            </TabsContent>
            <TabsContent value="docker">
              <CodeBlock value={dockerCommand(token, siteUrl)} label="Command" />
            </TabsContent>
            <TabsContent value="kubernetes">
              <CodeBlock value={kubernetesManifest(token, siteUrl)} label="Manifest" />
            </TabsContent>
          </Tabs>

          <p className="text-sm text-label">
            Point <code className="font-mono">{mcpGatewayToken?.mcpGateway.publicUrl}</code> at port
            17324 on this machine. It shows Healthy once it connects.
          </p>

          <p className="text-xs text-accent">
            Serve TLS with <code className="font-mono">--tls-cert</code> and{" "}
            <code className="font-mono">--tls-key</code>, or put a TLS terminator in front and pass{" "}
            <code className="font-mono">--tls-enabled=false</code>.
          </p>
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
