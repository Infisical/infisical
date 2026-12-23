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
import { Button } from "@infisical/cipher/ui/button";
import { DataTable, type DataTableRowActions } from "@infisical/cipher/ui/data-table";
import { DocumentationLink } from "@infisical/cipher/ui/documentation-link";
import { DropdownMenuItem } from "@infisical/cipher/ui/dropdown-menu";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Icon } from "@infisical/cipher/ui/icon";
import { Stack } from "@infisical/cipher/ui/layout";
import { PageHeader } from "@infisical/cipher/ui/page-header";
import { TooltipProvider } from "@infisical/cipher/ui/tooltip";
import { Link, useParams } from "@tanstack/react-router";
import { UnplugIcon } from "lucide-react";

import { PageTitle } from "@app/components/PageTitle";
import {
  ProjectPermissionAgentVaultSessionActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import { mcpAppLabel } from "@app/helpers/agentVaultMcpApps";
import { AgentVaultSessionScope } from "@app/hooks/api/agentVault/enums";
import type { TAgentVaultSession } from "@app/hooks/api/agentVault/types";
import { ProjectAccessControlTabs } from "@app/types/project";

import { useProjectPermission } from "../../access/permissions";
import { failed, saved } from "../../access/toast";
import { RESTRICTED } from "../../access/ui";
import { useV4Adapter } from "../../data/adapters";
import { orgHref, useGo, v4Path } from "../../links";
import { PageLoader } from "../../shell/project-gate";
import { useProjectName } from "../../shell/resource-name";
import { AgentVaultDocs } from "../resources/agent-vault-utils";
import { ConnectAppDialog } from "../resources/connect-app-dialog";
import { useAgentVaultMcpEndpoints } from "../resources/mcp-endpoints";
import { appColumn, appOfRow, connectedColumn, loadFailed, useConnections } from "./connections";

const route = v4Path("/organizations/$orgId/projects/agent-vault/$projectId/applications");

const MemberView = ({ orgId, projectId }: { orgId: string; projectId: string }) => {
  const go = useGo();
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
  const [isConnecting, setIsConnecting] = useState(false);
  const canDisconnect = permission.can(
    ProjectPermissionAgentVaultSessionActions.Revoke,
    ProjectPermissionSub.AgentVaultSessions
  );

  const canReadAnySession = permission.can(
    ProjectPermissionAgentVaultSessionActions.ReadAny,
    ProjectPermissionSub.AgentVaultSessions
  );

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
          title="Applications"
          description={
            project.name ? `Apps you connected to ${project.name}.` : "Apps you connected."
          }
          badges={<DocumentationLink href={AgentVaultDocs.mcpGateways} subject="MCP gateways" />}
          actions={
            <>
              {canReadAnySession && (
                <Button variant="outline" asChild>
                  <Link
                    to={v4Path(
                      "/organizations/$orgId/projects/agent-vault/$projectId/access-management"
                    )}
                    params={{ orgId, projectId }}
                    search={{ selectedTab: ProjectAccessControlTabs.Applications }}
                  >
                    All members&apos; apps
                  </Link>
                </Button>
              )}
              {rows.length > 0 && mcpEndpoints.endpoints.length > 0 && (
                <Button variant="accent" onClick={() => setIsConnecting(true)}>
                  Connect an app
                </Button>
              )}
            </>
          }
        />
        <DataTable
          label="Applications"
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
                icon="app-window"
                title="No apps connected yet"
                description="Connect Claude, ChatGPT or another app from Home and it shows up here."
                actions={
                  <Button variant="outline" asChild>
                    <Link {...go.link(orgHref(orgId, `/projects/agent-vault/${projectId}/home`))}>
                      Go to Home
                    </Link>
                  </Button>
                }
              />
            )
          }
          pagination={pagination}
        />
      </Stack>
      <ConnectAppDialog
        orgId={orgId}
        projectId={projectId}
        endpoints={mcpEndpoints.endpoints}
        open={isConnecting}
        onOpenChange={setIsConnecting}
      />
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

export const AgentVaultApplicationsPage = () => {
  const { orgId, projectId } = useParams({ from: route });
  const { isPending } = useProjectPermission(projectId);
  if (isPending)
    return (
      <>
        <PageTitle title="Applications" />
        <PageLoader label="Loading applications" />
      </>
    );
  return (
    <TooltipProvider>
      <PageTitle title="Applications" />
      <MemberView key={projectId} orgId={orgId} projectId={projectId} />
    </TooltipProvider>
  );
};
