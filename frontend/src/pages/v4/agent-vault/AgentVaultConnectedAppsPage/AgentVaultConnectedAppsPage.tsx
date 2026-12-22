import { useState } from "react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle
} from "@infisical/cipher/ui/alert-dialog";
import { DataTable, type DataTableRowActions } from "@infisical/cipher/ui/data-table";
import { DocumentationLink } from "@infisical/cipher/ui/documentation-link";
import { DropdownMenuItem } from "@infisical/cipher/ui/dropdown-menu";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Icon } from "@infisical/cipher/ui/icon";
import { Stack } from "@infisical/cipher/ui/layout";
import { PageHeader } from "@infisical/cipher/ui/page-header";
import { TooltipProvider } from "@infisical/cipher/ui/tooltip";
import { useParams } from "@tanstack/react-router";
import { UnplugIcon } from "lucide-react";

import { PageTitle } from "@app/components/PageTitle";
import {
  ProjectPermissionAgentVaultSessionActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import { mcpAppLabel } from "@app/helpers/agentVaultMcpApps";
import {
  MCP_GATEWAY_OFF_MEMBER_TEXT,
  unavailableMcpGatewayOptionReason
} from "@app/helpers/agentVaultMcpGateways";
import { AgentVaultSessionScope } from "@app/hooks/api/agentVault/enums";
import type { TAgentVaultSession } from "@app/hooks/api/agentVault/types";

import { useProjectPermission } from "../../access/permissions";
import { failed, saved } from "../../access/toast";
import { RESTRICTED } from "../../access/ui";
import { useV4Adapter } from "../../data/adapters";
import { v4Path } from "../../links";
import { PageLoader } from "../../shell/project-gate";
import { useProjectName } from "../../shell/resource-name";
import { AgentVaultDocs } from "../resources/agent-vault-utils";
import { ConnectAppButton, useAgentVaultMcpEndpoints } from "../resources/connect-app-button";
import { appColumn, appOfRow, connectedColumn, loadFailed, useConnections } from "./connections";

const route = v4Path("/organizations/$orgId/projects/agent-vault/$projectId/connected-apps");

const MemberView = ({ orgId, projectId }: { orgId: string; projectId: string }) => {
  const project = useProjectName(projectId);
  const mcpEndpoints = useAgentVaultMcpEndpoints(projectId);
  const revoke = useV4Adapter("agentVault").useRevokeSession(orgId, projectId);
  const { permission } = useProjectPermission(projectId);
  const { rows, isPending, isLoadFailed, pagination } = useConnections(
    orgId,
    projectId,
    AgentVaultSessionScope.Mine
  );
  const [disconnecting, setDisconnecting] = useState<TAgentVaultSession>();
  const canDisconnect = permission.can(
    ProjectPermissionAgentVaultSessionActions.Revoke,
    ProjectPermissionSub.AgentVaultSessions
  );
  // Without an MCP gateway that can take sign-ins there's nothing to connect to, unless the viewer can set one up.
  // A failed load says so, rather than telling the member to ask for a gateway that may already exist.
  const hasNoGateway =
    mcpEndpoints.isLoaded &&
    !mcpEndpoints.isLoadFailed &&
    mcpEndpoints.endpoints.length === 0 &&
    !mcpEndpoints.canEditProxies;
  const isManagedOff = mcpEndpoints.options.some((option) => option.blocked?.kind === "off");
  const managedUnavailableReason = unavailableMcpGatewayOptionReason(mcpEndpoints.options);
  let emptyDescription = "Use your services from Claude, ChatGPT and other apps.";
  if (mcpEndpoints.isLoadFailed)
    emptyDescription = "Couldn't load your MCP gateways. Refresh the page to try again.";
  else if (hasNoGateway && isManagedOff) emptyDescription = MCP_GATEWAY_OFF_MEMBER_TEXT;
  else if (hasNoGateway && managedUnavailableReason) emptyDescription = managedUnavailableReason;
  else if (hasNoGateway) emptyDescription = "Ask a project admin to set up an MCP gateway.";

  const rowActions: DataTableRowActions<TAgentVaultSession> = {
    menuLabel: "Connection options",
    renderMenu: (row) => (
      <DropdownMenuItem
        variant="destructive"
        disabledReason={canDisconnect ? undefined : RESTRICTED}
        onSelect={() => setDisconnecting(row)}
      >
        <Icon icon={UnplugIcon} />
        Disconnect
      </DropdownMenuItem>
    )
  };

  const app = disconnecting ? mcpAppLabel(appOfRow(disconnecting)) : "";
  return (
    <>
      <Stack gap={24}>
        <PageHeader
          title="Connected apps"
          description={
            project.name ? `Apps you connected to ${project.name}.` : "Apps you connected."
          }
          badges={<DocumentationLink href={AgentVaultDocs.appsGuide} subject="apps" />}
          actions={
            <ConnectAppButton
              {...mcpEndpoints}
              orgId={orgId}
              projectId={projectId}
              variant="accent"
            />
          }
        />
        <DataTable
          label="Connected apps"
          rows={rows}
          columns={[appColumn, connectedColumn]}
          loading={isPending}
          getRowId={(row) => row.id}
          rowLabel={(row) => mcpAppLabel(appOfRow(row))}
          rowActions={rowActions}
          empty={
            isLoadFailed ? (
              loadFailed
            ) : (
              <EmptyState
                size="sm"
                media="bare"
                icon="cable"
                title="No apps connected yet"
                description={emptyDescription}
                actions={<ConnectAppButton {...mcpEndpoints} orgId={orgId} projectId={projectId} />}
              />
            )
          }
          pagination={pagination}
        />
      </Stack>
      <AlertDialog
        open={Boolean(disconnecting)}
        onOpenChange={(open) => !open && setDisconnecting(undefined)}
      >
        <AlertDialogContent tone="danger" icon={UnplugIcon} pending={revoke.isPending}>
          <AlertDialogHeader>
            <AlertDialogTitle>{`Disconnect ${app}?`}</AlertDialogTitle>
            <AlertDialogDescription>
              {`${app} loses access to your services. You can connect it again any time.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              loading={revoke.isPending}
              onClick={async (event) => {
                event.preventDefault();
                if (!disconnecting) return;
                try {
                  await revoke.mutateAsync(disconnecting.id);
                  saved(`Disconnected ${app}`);
                } catch (error) {
                  failed(`Failed to disconnect ${app}`, error);
                }
                setDisconnecting(undefined);
              }}
            >
              Disconnect
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
};

export const AgentVaultConnectedAppsPage = () => {
  const { orgId, projectId } = useParams({ from: route });
  const { isPending } = useProjectPermission(projectId);
  if (isPending)
    return (
      <>
        <PageTitle title="Connected apps" />
        <PageLoader label="Loading connected apps" />
      </>
    );
  return (
    <TooltipProvider>
      <PageTitle title="Connected apps" />
      <MemberView key={projectId} orgId={orgId} projectId={projectId} />
    </TooltipProvider>
  );
};
