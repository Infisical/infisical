import { useRef, useState } from "react";
import { useDiscardChangesGuard } from "@infisical/cipher/hooks/use-discard-changes-guard";
import { Alert } from "@infisical/cipher/ui/alert";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  DiscardChangesAlertDialog
} from "@infisical/cipher/ui/alert-dialog";
import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import { Code } from "@infisical/cipher/ui/code";
import { CodeBlock } from "@infisical/cipher/ui/code-block";
import {
  DataTable,
  type DataTableColumn,
  type DataTableRowActions
} from "@infisical/cipher/ui/data-table";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@infisical/cipher/ui/dialog";
import { DocumentationLink } from "@infisical/cipher/ui/documentation-link";
import { DropdownMenuItem, DropdownMenuSeparator } from "@infisical/cipher/ui/dropdown-menu";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Field } from "@infisical/cipher/ui/field";
import { Icon } from "@infisical/cipher/ui/icon";
import { Input } from "@infisical/cipher/ui/input";
import { Inline, Stack } from "@infisical/cipher/ui/layout";
import { Link } from "@infisical/cipher/ui/link";
import { MultiStep, type MultiStepResult } from "@infisical/cipher/ui/multi-step";
import { PageHeader } from "@infisical/cipher/ui/page-header";
import { Pagination } from "@infisical/cipher/ui/pagination";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@infisical/cipher/ui/tabs";
import { Meta, Text } from "@infisical/cipher/ui/text";
import { TooltipProvider } from "@infisical/cipher/ui/tooltip";
import { useParams } from "@tanstack/react-router";
import { isAxiosError } from "axios";
import { BanIcon, PowerIcon, PowerOffIcon, RefreshCwIcon, UnplugIcon } from "lucide-react";
import { z } from "zod";

import { PageTitle } from "@app/components/PageTitle";
import {
  ProjectPermissionActions,
  ProjectPermissionAgentVaultProxyActions,
  ProjectPermissionAgentVaultSessionActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import { agentVaultDescriptionSchema } from "@app/helpers/agentVaultDescription";
import {
  isManagedMcpGateway,
  MANAGED_MCP_GATEWAY_DISABLE_TEXT,
  MANAGED_MCP_GATEWAY_DISABLE_TITLE,
  managedMcpGatewayState,
  managedMcpGatewayUnavailableReason
} from "@app/helpers/agentVaultMcpGateways";
import {
  MCP_PUBLIC_URL_MAX_LENGTH,
  parseMcpPublicUrl,
  toMcpOrigin
} from "@app/helpers/agentVaultMcpUrl";
import type {
  TAgentVaultManagedMcpGateway,
  TAgentVaultMcpGateway,
  TAgentVaultMcpGatewayWithToken,
  TAgentVaultSelfHostedMcpGateway
} from "@app/hooks/api/agentVault/types";
import { useAgentVaultCreateIntent } from "@app/hooks/useAgentVaultCreateIntent";
import { useResetPageHelper } from "@app/hooks/useResetPageHelper";
import { slugSchema } from "@app/lib/schemas";
import { ProjectAccessControlTabs } from "@app/types/project";

import { CopyButton } from "../../access/org/detail-parts";
import { useProjectPermission } from "../../access/permissions";
import { failed, readableFailure, saved } from "../../access/toast";
import { usePageSize } from "../../components/use-page-size";
import { useV4Adapter } from "../../data/adapters";
import { v4Path } from "../../links";
import { AgentVaultDocs } from "../resources/agent-vault-utils";
import { ProxyStatus } from "../resources/proxy-status";
import { DateCell, descriptionLine } from "../resources/shared";

import css from "../resources/resources.module.css";

const route = v4Path("/organizations/$orgId/projects/agent-vault/$projectId/mcp-gateways");
const TABLE = "agentVaultMcpGatewaysTable";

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

const settingsSchema = z
  .object({
    name: slugSchema({ max: 64, field: "Name" }),
    description: agentVaultDescriptionSchema.optional(),
    publicUrl: z.string().trim().max(MCP_PUBLIC_URL_MAX_LENGTH),
    pollInterval: z
      .string()
      .refine((value) => value.trim() !== "", "Poll interval is required")
      .pipe(
        z.coerce
          .number({ invalid_type_error: "Poll interval is required" })
          .int("Poll interval must be a whole number of seconds")
          .min(10, "Poll interval must be at least 10 seconds")
          .max(300, "Poll interval must be at most 300 seconds")
      )
  })
  .superRefine((data, ctx) => {
    if (!data.publicUrl) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["publicUrl"],
        message: "Enter the address apps reach this MCP gateway at."
      });
      return;
    }
    const urlError = parseMcpPublicUrl(data.publicUrl).error;
    if (urlError)
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["publicUrl"], message: urlError });
  });

type TSettingsDraft = {
  name: string;
  description: string;
  publicUrl: string;
  pollInterval: string;
};

const McpGatewaySettingsDialog = ({
  projectId,
  mcpGateway,
  onCreated,
  onClose
}: {
  projectId: string;
  mcpGateway?: TAgentVaultSelfHostedMcpGateway;
  onCreated: (token: TAgentVaultMcpGatewayWithToken) => void;
  onClose: () => void;
}) => {
  const resources = useV4Adapter("agentVaultResources");
  const create = resources.useCreateMcpGateway(projectId);
  const update = resources.useUpdateMcpGateway(projectId);
  const [initialDraft] = useState<TSettingsDraft>(() => ({
    name: mcpGateway?.name ?? "",
    description: mcpGateway?.description ?? "",
    publicUrl: mcpGateway?.publicUrl ?? "",
    pollInterval: String(mcpGateway?.pollInterval ?? 60)
  }));
  const [draft, setDraft] = useState(initialDraft);
  const completed = useRef(false);
  const isDirty = (Object.keys(draft) as (keyof TSettingsDraft)[]).some(
    (key) => draft[key] !== initialDraft[key]
  );
  const { requestDiscard, discardDialogProps } = useDiscardChangesGuard({
    isDirty,
    onDiscard: onClose
  });
  // Settled by the "Change public URL?" dialog, which the save waits on.
  const [confirmUrlChange, setConfirmUrlChange] = useState<(isConfirmed: boolean) => void>();
  const set = (key: keyof TSettingsDraft) => (value: string) =>
    setDraft((current) => ({ ...current, [key]: value }));

  let saveDelayNote: string | undefined;
  if (mcpGateway?.heartbeat)
    saveDelayNote = mcpGateway.isHealthy
      ? "This MCP gateway picks up the change on its next poll."
      : "This MCP gateway is not connected right now. It picks up the change when it reconnects.";

  const validate = (): MultiStepResult => {
    const result = settingsSchema.safeParse(draft);
    if (result.success) return true;
    const fields: Record<string, string> = {};
    result.error.issues.forEach((issue) => {
      const key = String(issue.path[0]);
      fields[key] = fields[key] ?? issue.message;
    });
    return { fields };
  };

  const save = async (): Promise<MultiStepResult> => {
    const result = settingsSchema.safeParse(draft);
    if (!result.success) return validate();
    const { data } = result;
    const publicUrl = toMcpOrigin(data.publicUrl) ?? data.publicUrl;
    const isUrlChanged = Boolean(mcpGateway) && publicUrl !== mcpGateway?.publicUrl;
    // Apps signed in through the saved URL are disconnected once it changes.
    if (isUrlChanged) {
      const isConfirmed = await new Promise<boolean>((resolve) => {
        setConfirmUrlChange(() => resolve);
      });
      setConfirmUrlChange(undefined);
      if (!isConfirmed) return false;
    }
    try {
      if (mcpGateway) {
        await update.mutateAsync({
          mcpGatewayId: mcpGateway.id,
          name: data.name,
          description: data.description || null,
          pollInterval: data.pollInterval,
          ...(isUrlChanged && { publicUrl })
        });
        completed.current = true;
        saved(`MCP gateway ${data.name} updated`);
      } else {
        const created = await create.mutateAsync({
          name: data.name,
          description: data.description || undefined,
          publicUrl,
          pollInterval: data.pollInterval
        });
        completed.current = true;
        saved(`MCP gateway ${data.name} created`);
        onCreated(created);
      }
    } catch (error) {
      // A 400 or 409 is about this form, such as a public URL another MCP gateway uses, so it stays beside the fields.
      const message: unknown = isAxiosError(error) ? error.response?.data?.message : undefined;
      const status = isAxiosError(error) ? error.response?.status : undefined;
      if ((status === 400 || status === 409) && typeof message === "string") {
        if (/public URL/i.test(message)) return { fields: { publicUrl: message } };
        if (/name/i.test(message)) return { fields: { name: message } };
        return { message };
      }
      return readableFailure(`Couldn't ${mcpGateway ? "update" : "create"} the MCP gateway`)(error);
    }
    return true;
  };

  return (
    <>
      <MultiStep
        variant="dialog"
        completeVariant="accent"
        open
        onOpenChange={(open) => {
          if (open) return;
          if (completed.current) onClose();
          else requestDiscard();
        }}
        title={mcpGateway ? "Edit settings" : "Create MCP gateway"}
        description="Lets apps like Claude and ChatGPT use your MCP services."
        completeLabel={mcpGateway ? "Save" : "Create"}
        onComplete={save}
        steps={[
          {
            title: "Settings",
            validate,
            content: (
              <Stack gap={16}>
                <Field label="Name" name="name">
                  <Input
                    value={draft.name}
                    maxLength={64}
                    placeholder="mcp-gateway-1"
                    onChange={(event) => set("name")(event.target.value)}
                  />
                </Field>
                <Field label="Description" name="description" optional>
                  <Input
                    value={draft.description}
                    maxLength={256}
                    placeholder="MCP access for the support team"
                    onChange={(event) => set("description")(event.target.value)}
                  />
                </Field>
                <Field
                  label="Public URL"
                  name="publicUrl"
                  description="Only the address, with no path. Apps connect at this address plus /mcp."
                >
                  <Input
                    mono
                    value={draft.publicUrl}
                    maxLength={MCP_PUBLIC_URL_MAX_LENGTH}
                    placeholder="https://mcp.acme.com"
                    spellCheck={false}
                    onChange={(event) => set("publicUrl")(event.target.value)}
                  />
                </Field>
                <Field
                  label="Poll interval"
                  name="pollInterval"
                  description="How often the MCP gateway refreshes its configuration, in seconds."
                >
                  <Input
                    inputMode="numeric"
                    value={draft.pollInterval}
                    onChange={(event) => set("pollInterval")(event.target.value)}
                  />
                </Field>
                {saveDelayNote && <Alert tone="info">{saveDelayNote}</Alert>}
              </Stack>
            )
          }
        ]}
      />
      <AlertDialog
        open={Boolean(confirmUrlChange)}
        onOpenChange={(open) => !open && confirmUrlChange?.(false)}
      >
        <AlertDialogContent tone="danger" icon={UnplugIcon}>
          <AlertDialogHeader>
            <AlertDialogTitle>Change public URL?</AlertDialogTitle>
            <AlertDialogDescription>
              This disconnects the apps connected through the old URL. Running MCP gateways stop
              serving them at their next poll. Point the new address at the MCP gateway, then
              members connect their apps again with the new MCP URL.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={() => confirmUrlChange?.(true)}>
              Change URL
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <DiscardChangesAlertDialog {...discardDialogProps} />
    </>
  );
};

const McpGatewayTokenDialog = ({
  mcpGatewayToken,
  onOpenChange
}: {
  mcpGatewayToken?: TAgentVaultMcpGatewayWithToken;
  onOpenChange: (open: boolean) => void;
}) => {
  const token = mcpGatewayToken?.mcpGatewayToken ?? "";
  const { protocol, hostname, port } = window.location;
  const siteUrl = `${protocol}//${hostname}${port && port !== "80" ? `:${port}` : ""}`;
  return (
    <Dialog open={Boolean(mcpGatewayToken)} onOpenChange={onOpenChange}>
      <DialogContent onInteractOutside={(event) => event.preventDefault()}>
        <DialogHeader>
          <DialogTitle>MCP gateway token</DialogTitle>
          <DialogDescription>
            Start the MCP gateway with this token. You can run it on as many machines as you need.
          </DialogDescription>
        </DialogHeader>
        <Stack gap={16}>
          <Alert tone="warn">
            This token is shown only once. It works until you rotate it or revoke the MCP
            gateway&apos;s access.
          </Alert>
          <CodeBlock code={token} label="MCP gateway token" />
          <Tabs defaultValue="cli">
            <TabsList aria-label="Deployment target">
              <TabsTrigger value="cli">CLI</TabsTrigger>
              <TabsTrigger value="systemd">systemd</TabsTrigger>
              <TabsTrigger value="docker">Docker</TabsTrigger>
              <TabsTrigger value="kubernetes">Kubernetes</TabsTrigger>
            </TabsList>
            <TabsContent value="cli">
              <CodeBlock code={cliCommand(token, siteUrl)} label="Command" />
            </TabsContent>
            <TabsContent value="systemd">
              <Stack gap={8}>
                <CodeBlock
                  code={systemdEnvFile(token)}
                  label="/etc/infisical/agent-vault-mcp-gateway.env (chmod 600)"
                />
                <CodeBlock
                  code={systemdUnit(siteUrl)}
                  label="/etc/systemd/system/agent-vault-mcp-gateway.service"
                />
              </Stack>
            </TabsContent>
            <TabsContent value="docker">
              <CodeBlock code={dockerCommand(token, siteUrl)} label="Command" />
            </TabsContent>
            <TabsContent value="kubernetes">
              <CodeBlock code={kubernetesManifest(token, siteUrl)} label="Manifest" />
            </TabsContent>
          </Tabs>
          <Text>
            Point <Code>{mcpGatewayToken?.mcpGateway.publicUrl}</Code> at port 17324 on this
            machine. It shows Healthy once it connects.
          </Text>
          <Meta mono={false}>
            Serve TLS with <Code>--tls-cert</Code> and <Code>--tls-key</Code>, or put a TLS
            terminator in front and pass <Code>--tls-enabled=false</Code>.
          </Meta>
        </Stack>
        <DialogFooter>
          <Button variant="primary" onClick={() => onOpenChange(false)}>
            Done
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};

type TConfirm = {
  kind: "rotate" | "revoke" | "delete";
  mcpGateway: TAgentVaultSelfHostedMcpGateway;
};

const ManagedMcpGatewayStatus = ({ mcpGateway }: { mcpGateway: TAgentVaultManagedMcpGateway }) => {
  const state = managedMcpGatewayState(mcpGateway);
  if (state === "enabled")
    return (
      <Badge tone="ok" dot>
        Enabled
      </Badge>
    );
  if (state === "disabled")
    return (
      <Badge tone="soft" dot>
        Disabled
      </Badge>
    );
  return (
    <Badge tone="warn" dot reason={managedMcpGatewayUnavailableReason(mcpGateway) ?? undefined}>
      Unavailable
    </Badge>
  );
};

const CONFIRM_COPY = {
  rotate: {
    title: (name: string) => `Rotate the token for ${name}?`,
    description: "The current token stops working. Restart the MCP gateway with the new token.",
    action: "Rotate"
  },
  revoke: {
    title: (name: string) => `Revoke ${name}?`,
    description:
      "Apps connected through this MCP gateway stop working. To bring it back, rotate its token.",
    action: "Revoke access"
  },
  delete: {
    title: (name: string) => `Delete ${name}?`,
    description:
      "This disconnects the apps connected through this MCP gateway, and members connect them again through another MCP gateway. Running MCP gateways stop serving them at their next poll. This cannot be undone.",
    action: "Delete"
  }
};

const McpGatewayMenu = ({
  canIssueTokens,
  canRevoke,
  canDelete,
  onConfirm
}: {
  canIssueTokens: boolean;
  canRevoke: boolean;
  canDelete: boolean;
  onConfirm: (kind: TConfirm["kind"]) => void;
}) => (
  <>
    {canIssueTokens && (
      <DropdownMenuItem onSelect={() => onConfirm("rotate")}>
        <Icon icon={RefreshCwIcon} />
        Rotate MCP gateway token
      </DropdownMenuItem>
    )}
    {canIssueTokens && (canRevoke || canDelete) && <DropdownMenuSeparator />}
    {canRevoke && (
      <DropdownMenuItem variant="destructive" onSelect={() => onConfirm("revoke")}>
        <Icon icon={BanIcon} />
        Revoke access
      </DropdownMenuItem>
    )}
    {canDelete && (
      <DropdownMenuItem variant="destructive" onSelect={() => onConfirm("delete")}>
        <Icon name="trash" />
        Delete MCP gateway
      </DropdownMenuItem>
    )}
  </>
);

const McpGateways = ({ projectId }: { projectId: string }) => {
  const resources = useV4Adapter("agentVaultResources");
  const { permission, isPending: isPermissionPending } = useProjectPermission(projectId);
  const canProxy = (action: ProjectPermissionAgentVaultProxyActions) =>
    permission.can(action, ProjectPermissionSub.AgentVaultProxies);
  const canCreate = canProxy(ProjectPermissionAgentVaultProxyActions.Create);
  // The list carries each MCP gateway's settings only for those who can change them, as the server decides.
  const showsSettings = canProxy(ProjectPermissionAgentVaultProxyActions.Edit);
  const canIssueTokens = canProxy(ProjectPermissionAgentVaultProxyActions.IssueToken);
  const canRevoke = canProxy(ProjectPermissionAgentVaultProxyActions.Revoke);
  const canDelete = canProxy(ProjectPermissionAgentVaultProxyActions.Delete);
  // Which apps may sign in is a project setting, so only someone who can open it gets the link.
  const canReadApplications =
    permission.can(ProjectPermissionActions.Read, ProjectPermissionSub.Settings) &&
    permission.can(
      ProjectPermissionAgentVaultSessionActions.ReadAny,
      ProjectPermissionSub.AgentVaultSessions
    );
  const { orgId } = useParams({ from: route });
  const hasMenu = canIssueTokens || canRevoke || canDelete;
  const [sort, setSort] = useState<{ columnId: string; direction: "asc" | "desc" }>({
    columnId: "createdAt",
    direction: "desc"
  });
  const [page, setPage] = useState(1);
  const [perPage, setPerPage] = usePageSize(TABLE, 20);
  const [dialog, setDialog] = useState<{ mcpGateway?: TAgentVaultSelfHostedMcpGateway }>();
  const [disabling, setDisabling] = useState<TAgentVaultManagedMcpGateway>();
  const [confirm, setConfirm] = useState<TConfirm>();
  const [mcpGatewayToken, setMcpGatewayToken] = useState<TAgentVaultMcpGatewayWithToken>();
  useAgentVaultCreateIntent(() => setDialog({}), canCreate);

  const { data, isPending } = resources.useMcpGateways(projectId, {
    orderBy: sort.columnId === "name" ? "name" : "createdAt",
    orderDirection: sort.direction,
    limit: perPage,
    offset: (page - 1) * perPage
  });
  const mcpGateways = data?.mcpGateways ?? [];
  const totalCount = data?.totalCount ?? 0;
  useResetPageHelper({ totalCount, offset: (page - 1) * perPage, setPage });
  const remove = resources.useDeleteMcpGateway(projectId);
  const revoke = resources.useRevokeMcpGatewayAccess(projectId);
  const rotate = resources.useRotateMcpGatewayToken(projectId);
  const update = resources.useUpdateMcpGateway(projectId);
  const isConfirmPending = rotate.isPending || revoke.isPending || remove.isPending;

  const setManagedEnabled = async (mcpGateway: TAgentVaultManagedMcpGateway, enabled: boolean) => {
    try {
      await update.mutateAsync({ mcpGatewayId: mcpGateway.id, enabled });
      saved(enabled ? "Managed MCP gateway enabled" : "Managed MCP gateway disabled");
    } catch (error) {
      failed(`Couldn't ${enabled ? "enable" : "disable"} the managed MCP gateway`, error);
    }
    setDisabling(undefined);
  };

  const columns: DataTableColumn<TAgentVaultMcpGateway>[] = [
    {
      id: "name",
      header: "Name",
      primary: true,
      sortable: true,
      grow: true,
      minWidth: 200,
      text: (mcpGateway) => mcpGateway.name,
      render: (mcpGateway) => (
        <span title={mcpGateway.name} className={css.name}>
          {mcpGateway.name}
        </span>
      ),
      secondary: (mcpGateway) => descriptionLine(mcpGateway.description)
    },
    {
      id: "status",
      header: "Status",
      width: 136,
      render: (mcpGateway) =>
        isManagedMcpGateway(mcpGateway) ? (
          <ManagedMcpGatewayStatus mcpGateway={mcpGateway} />
        ) : (
          <ProxyStatus proxy={mcpGateway} />
        )
    },
    {
      id: "mcpUrl",
      header: "MCP URL",
      width: 320,
      text: (mcpGateway) => mcpGateway.mcpUrl ?? "",
      render: ({ mcpUrl }) =>
        mcpUrl ? (
          <Inline gap={4} align="center" wrap={false}>
            <Meta mono title={mcpUrl} className={css.name}>
              {mcpUrl}
            </Meta>
            <CopyButton value={mcpUrl} label="Copy MCP URL" failure="Couldn't copy the MCP URL" />
          </Inline>
        ) : null
    },
    ...(showsSettings
      ? [
          {
            id: "createdAt",
            header: "Created",
            sortable: true,
            width: 128,
            render: (mcpGateway: TAgentVaultMcpGateway) =>
              mcpGateway.createdAt ? <DateCell value={mcpGateway.createdAt} /> : null
          } satisfies DataTableColumn<TAgentVaultMcpGateway>
        ]
      : [])
  ];

  const rowActions: DataTableRowActions<TAgentVaultMcpGateway> | undefined =
    showsSettings || hasMenu
      ? {
          menuLabel: "MCP gateway options",
          inline: showsSettings
            ? [
                {
                  label: "Edit settings",
                  icon: "pencil",
                  disabledReason: (mcpGateway) =>
                    isManagedMcpGateway(mcpGateway)
                      ? "Infisical runs this MCP gateway, so it has no settings to edit."
                      : undefined,
                  onSelect: (mcpGateway) => {
                    if (!isManagedMcpGateway(mcpGateway)) setDialog({ mcpGateway });
                  }
                }
              ]
            : undefined,
          renderMenu: (mcpGateway) => {
            if (isManagedMcpGateway(mcpGateway)) {
              if (!showsSettings) return null;
              return mcpGateway.enabled ? (
                <DropdownMenuItem onSelect={() => setDisabling(mcpGateway)}>
                  <Icon icon={PowerOffIcon} />
                  Disable
                </DropdownMenuItem>
              ) : (
                <DropdownMenuItem onSelect={() => setManagedEnabled(mcpGateway, true)}>
                  <Icon icon={PowerIcon} />
                  Enable
                </DropdownMenuItem>
              );
            }
            if (!hasMenu) return null;
            return (
              <McpGatewayMenu
                canIssueTokens={canIssueTokens}
                canRevoke={canRevoke}
                canDelete={canDelete}
                onConfirm={(kind) => setConfirm({ kind, mcpGateway })}
              />
            );
          }
        }
      : undefined;

  const runConfirm = async ({ kind, mcpGateway }: TConfirm) => {
    try {
      if (kind === "rotate") {
        const result = await rotate.mutateAsync(mcpGateway.id);
        setMcpGatewayToken(result);
      } else if (kind === "revoke") {
        await revoke.mutateAsync(mcpGateway.id);
        saved(`MCP gateway ${mcpGateway.name} revoked`);
      } else {
        await remove.mutateAsync(mcpGateway.id);
        saved(`MCP gateway ${mcpGateway.name} deleted`);
      }
    } catch (error) {
      failed(
        `Failed to ${kind === "rotate" ? "rotate the MCP gateway token" : `${kind} MCP gateway`}`,
        error
      );
    }
    setConfirm(undefined);
  };

  return (
    <>
      <Stack gap={24}>
        <PageHeader
          title="MCP gateways"
          description={
            <>
              Manage the MCP gateways that let agents access your MCP services via one URL.
              {canReadApplications && (
                <>
                  {" "}
                  Choose which apps can connect in{" "}
                  <Link
                    link={{
                      to: v4Path(
                        "/organizations/$orgId/projects/agent-vault/$projectId/access-management"
                      ),
                      params: { orgId, projectId },
                      search: { selectedTab: ProjectAccessControlTabs.Applications }
                    }}
                  >
                    Applications
                  </Link>
                  .
                </>
              )}
            </>
          }
          badges={<DocumentationLink href={AgentVaultDocs.mcpGateways} subject="MCP gateways" />}
          actions={
            canCreate ? (
              <Button variant="accent" icon="plus" onClick={() => setDialog({})}>
                Create MCP gateway
              </Button>
            ) : undefined
          }
        />
        <DataTable
          label="MCP gateways"
          rows={mcpGateways}
          columns={columns}
          loading={isPending || isPermissionPending}
          getRowId={(mcpGateway) => mcpGateway.id}
          rowLabel={(mcpGateway) => mcpGateway.name}
          rowActions={rowActions}
          sort={sort}
          onSortChange={(next) => {
            setSort(next);
            setPage(1);
          }}
          empty={
            <EmptyState
              size="sm"
              media="bare"
              icon="globe"
              title="No MCP gateways yet"
              description={
                canCreate
                  ? "Create an MCP gateway and start it where apps can reach it."
                  : "Ask an admin to set one up."
              }
              actions={
                canCreate ? (
                  <Button variant="outline" icon="plus" onClick={() => setDialog({})}>
                    Create MCP gateway
                  </Button>
                ) : undefined
              }
            />
          }
          pagination={
            totalCount > 0 ? (
              <Pagination
                label="MCP gateway pages"
                variant="compact"
                page={page}
                onPageChange={setPage}
                total={totalCount}
                pageSize={perPage}
                pageSizeOptions={[10, 20, 50, 100]}
                onPageSizeChange={(next) => {
                  setPerPage(next);
                  setPage(1);
                }}
              />
            ) : undefined
          }
        />
      </Stack>
      {dialog && (
        <McpGatewaySettingsDialog
          key={dialog.mcpGateway?.id ?? "new"}
          projectId={projectId}
          mcpGateway={dialog.mcpGateway}
          onCreated={setMcpGatewayToken}
          onClose={() => setDialog(undefined)}
        />
      )}
      <McpGatewayTokenDialog
        mcpGatewayToken={mcpGatewayToken}
        onOpenChange={(open) => !open && setMcpGatewayToken(undefined)}
      />
      <AlertDialog
        open={Boolean(disabling)}
        onOpenChange={(open) => !open && setDisabling(undefined)}
      >
        <AlertDialogContent tone="neutral" icon={PowerOffIcon} pending={update.isPending}>
          <AlertDialogHeader>
            <AlertDialogTitle>{MANAGED_MCP_GATEWAY_DISABLE_TITLE}</AlertDialogTitle>
            <AlertDialogDescription>{MANAGED_MCP_GATEWAY_DISABLE_TEXT}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="primary"
              loading={update.isPending}
              onClick={(event) => {
                event.preventDefault();
                if (disabling) setManagedEnabled(disabling, false);
              }}
            >
              Disable
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <AlertDialog
        open={Boolean(confirm)}
        onOpenChange={(open) => !open && !isConfirmPending && setConfirm(undefined)}
      >
        <AlertDialogContent
          // A new key per confirm, so text typed to confirm one action never carries over to the next.
          key={confirm ? `${confirm.kind}-${confirm.mcpGateway.id}` : undefined}
          tone={confirm?.kind === "rotate" ? "neutral" : "danger"}
          pending={isConfirmPending}
          confirmText={confirm && confirm.kind !== "rotate" ? confirm.kind : undefined}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>
              {confirm ? CONFIRM_COPY[confirm.kind].title(confirm.mcpGateway.name) : ""}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {confirm ? CONFIRM_COPY[confirm.kind].description : ""}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              loading={isConfirmPending}
              onClick={(event) => {
                event.preventDefault();
                if (confirm) runConfirm(confirm);
              }}
            >
              {confirm ? CONFIRM_COPY[confirm.kind].action : ""}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
};

export const AgentVaultMcpGatewaysPage = () => {
  const { projectId } = useParams({ from: route });
  return (
    <TooltipProvider>
      <PageTitle title="MCP gateways" />
      <McpGateways key={projectId} projectId={projectId} />
    </TooltipProvider>
  );
};
