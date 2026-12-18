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
import { Card } from "@infisical/cipher/ui/card";
import {
  DataTable,
  type DataTableColumn,
  type DataTableRowActions
} from "@infisical/cipher/ui/data-table";
import { DocumentationLink } from "@infisical/cipher/ui/documentation-link";
import { DropdownMenuItem } from "@infisical/cipher/ui/dropdown-menu";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Icon } from "@infisical/cipher/ui/icon";
import { Tooltip } from "@infisical/cipher/ui/tooltip";
import { UnplugIcon } from "lucide-react";

import { mcpAppLabel } from "@app/helpers/agentVaultMcpApps";
import { AgentVaultSessionScope } from "@app/hooks/api/agentVault/enums";
import type { TAgentVaultSession } from "@app/hooks/api/agentVault/types";

import { useProjectScope } from "../../../access/project/scope";
import { failed, saved } from "../../../access/toast";
import { RESTRICTED } from "../../../access/ui";
import { useV4Adapter } from "../../../data/adapters";
import { useProjectName } from "../../../shell/resource-name";
import {
  appColumn,
  appOfRow,
  connectedColumn,
  loadFailed,
  useConnections
} from "../../AgentVaultConnectedAppsPage/connections";
import {
  actorName,
  describeActor,
  useCanActOnSession
} from "../../AgentVaultSessionsPage/sessions";
import { AgentVaultDocs } from "../../resources/agent-vault-utils";
import { AllowedAppsSheet } from "./allowed-apps-sheet";

export const memberColumn: DataTableColumn<TAgentVaultSession> = {
  id: "member",
  header: "Member",
  minWidth: 180,
  text: (row) => actorName(row.actor),
  render: (row) => (
    <Tooltip content={describeActor(row.actor)}>
      <span>{actorName(row.actor)}</span>
    </Tooltip>
  )
};

const ConnectedApps = ({ orgId, projectId }: { orgId: string; projectId: string }) => {
  const revoke = useV4Adapter("agentVault").useRevokeSession(orgId, projectId);
  const canActOn = useCanActOnSession(projectId);
  const { rows, isPending, isLoadFailed, pagination } = useConnections(
    orgId,
    projectId,
    AgentVaultSessionScope.All
  );
  const [revoking, setRevoking] = useState<TAgentVaultSession>();

  const rowActions: DataTableRowActions<TAgentVaultSession> = {
    menuLabel: "Connection options",
    renderMenu: (row) => (
      <DropdownMenuItem
        variant="destructive"
        disabledReason={canActOn(row, "revoke") ? undefined : RESTRICTED}
        onSelect={() => setRevoking(row)}
      >
        <Icon icon={UnplugIcon} />
        Revoke
      </DropdownMenuItem>
    )
  };

  const app = revoking ? mcpAppLabel(appOfRow(revoking)) : "";
  const member = revoking ? actorName(revoking.actor) : "";
  return (
    <>
      <Card
        variant="framed"
        title="Connections"
        badges={<DocumentationLink href={AgentVaultDocs.allowedApps} subject="connected apps" />}
      >
        <DataTable
          label="Connections"
          rows={rows}
          columns={[appColumn, memberColumn, connectedColumn]}
          loading={isPending}
          getRowId={(row) => row.id}
          rowLabel={(row) => `${mcpAppLabel(appOfRow(row))}, ${actorName(row.actor)}`}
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
                description="Apps members connect to this project show up here."
              />
            )
          }
          pagination={pagination}
        />
      </Card>
      <AlertDialog
        open={Boolean(revoking)}
        onOpenChange={(open) => !open && setRevoking(undefined)}
      >
        <AlertDialogContent tone="danger" icon={UnplugIcon} pending={revoke.isPending}>
          <AlertDialogHeader>
            <AlertDialogTitle>{`Revoke ${app} for ${member}?`}</AlertDialogTitle>
            <AlertDialogDescription>
              {`${app} stops working for ${member} at the MCP gateway's next poll. They can connect it again.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              loading={revoke.isPending}
              onClick={async (event) => {
                event.preventDefault();
                if (!revoking) return;
                try {
                  await revoke.mutateAsync(revoking.id);
                  saved(`Revoked ${app} for ${member}`);
                } catch (error) {
                  failed("Failed to revoke the connection", error);
                }
                setRevoking(undefined);
              }}
            >
              Revoke
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
};

export const AllowedAppsButton = () => {
  const { orgId, projectId } = useProjectScope();
  const project = useProjectName(projectId);
  const [isOpen, setIsOpen] = useState(false);
  return (
    <>
      <Button variant="outline" icon="settings" onClick={() => setIsOpen(true)}>
        Allowed MCP apps
      </Button>
      <AllowedAppsSheet
        key={projectId}
        orgId={orgId}
        projectId={projectId}
        projectName={project.name ?? "this project"}
        open={isOpen}
        onOpenChange={setIsOpen}
      />
    </>
  );
};

export const AllowedAppsTab = () => {
  const { orgId, projectId } = useProjectScope();
  const project = useProjectName(projectId);
  return (
    <AllowedAppsSheet
      key={projectId}
      orgId={orgId}
      projectId={projectId}
      projectName={project.name ?? "this project"}
      open
      onOpenChange={() => {}}
      inline
    />
  );
};

export const ConnectedAppsTab = () => {
  const { orgId, projectId } = useProjectScope();
  return <ConnectedApps key={projectId} orgId={orgId} projectId={projectId} />;
};
