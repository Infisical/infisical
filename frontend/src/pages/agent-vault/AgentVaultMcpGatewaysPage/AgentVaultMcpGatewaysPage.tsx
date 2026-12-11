import { useState } from "react";
import { format } from "date-fns";
import {
  BanIcon,
  ChevronDownIcon,
  CopyIcon,
  GlobeIcon,
  MoreHorizontalIcon,
  PencilIcon,
  PlusIcon,
  RefreshCwIcon,
  TrashIcon,
  TriangleAlertIcon
} from "lucide-react";
import { twMerge } from "tailwind-merge";

import { createNotification } from "@app/components/notifications";
import { PageTitle } from "@app/components/PageTitle";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogMedia,
  AlertDialogTitle,
  Button,
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  ConfirmationAlertDialog,
  CopyButton,
  DocumentationLinkBadge,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  IconButton,
  PageHeader,
  Pagination,
  Skeleton,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from "@app/components/v3";
import {
  ProjectPermissionAgentVaultProxyActions,
  ProjectPermissionSub,
  useProject,
  useProjectPermission
} from "@app/context";
import {
  getUserTablePreference,
  PreferenceKey,
  setUserTablePreference
} from "@app/helpers/userTablePreferences";
import { useResetPageHelper } from "@app/hooks";
import {
  useDeleteAgentVaultMcpGateway,
  useListAgentVaultMcpGateways,
  useRevokeAgentVaultMcpGatewayAccess,
  useRotateAgentVaultMcpGatewayToken
} from "@app/hooks/api/agentVault";
import { TAgentVaultMcpGateway, TAgentVaultMcpGatewayToken } from "@app/hooks/api/agentVault/types";
import { ProjectType } from "@app/hooks/api/projects/types";
import { useAgentVaultCreateIntent } from "@app/hooks/useAgentVaultCreateIntent";

import { AgentVaultDocsUrls } from "../agent-vault-docs-urls";
import { ProxyStatusBadge } from "../AgentVaultProxiesPage/components/ProxyStatusBadge";
import { McpGatewayFormDialog } from "./components/McpGatewayFormDialog";
import { McpGatewayTokenDialog } from "./components/McpGatewayTokenDialog";

enum SortColumn {
  Name = "name",
  Created = "createdAt"
}

const TABLE = "agentVaultMcpGatewaysTable";

export const AgentVaultMcpGatewaysPage = () => {
  const { projectId } = useProject();
  const { permission } = useProjectPermission();
  const canProxy = (action: ProjectPermissionAgentVaultProxyActions) =>
    permission.can(action, ProjectPermissionSub.AgentVaultProxies);
  const canCreate = canProxy(ProjectPermissionAgentVaultProxyActions.Create);
  // The list carries each MCP gateway's settings only for those who can change them, as the server decides.
  const showsSettings = canProxy(ProjectPermissionAgentVaultProxyActions.Edit);
  const canIssueTokens = canProxy(ProjectPermissionAgentVaultProxyActions.IssueToken);
  const canRevoke = canProxy(ProjectPermissionAgentVaultProxyActions.Revoke);
  const canDelete = canProxy(ProjectPermissionAgentVaultProxyActions.Delete);
  const hasManageActions = showsSettings || canIssueTokens || canRevoke || canDelete;

  const [sortColumn, setSortColumn] = useState(SortColumn.Created);
  const [sortDirection, setSortDirection] = useState<"ascending" | "descending">("descending");
  const [page, setPage] = useState(1);
  const [perPage, setPerPage] = useState(() =>
    getUserTablePreference(TABLE, PreferenceKey.PerPage, 20)
  );

  const { data, isPending } = useListAgentVaultMcpGateways(projectId, {
    orderBy: sortColumn,
    orderDirection: sortDirection === "ascending" ? "asc" : "desc",
    limit: perPage,
    offset: (page - 1) * perPage
  });

  const displayed = data?.mcpGateways ?? [];
  const totalCount = data?.totalCount ?? 0;
  useResetPageHelper({ totalCount, offset: (page - 1) * perPage, setPage });
  const deleteMcpGateway = useDeleteAgentVaultMcpGateway(projectId);
  const revokeMcpGateway = useRevokeAgentVaultMcpGatewayAccess(projectId);
  const rotateMcpGatewayToken = useRotateAgentVaultMcpGatewayToken(projectId);

  const [isCreateOpen, setIsCreateOpen] = useState(false);
  useAgentVaultCreateIntent(() => setIsCreateOpen(true), canCreate);
  const [toEdit, setToEdit] = useState<TAgentVaultMcpGateway | null>(null);
  const [toDelete, setToDelete] = useState<TAgentVaultMcpGateway | null>(null);
  const [toRevoke, setToRevoke] = useState<TAgentVaultMcpGateway | null>(null);
  const [toRotate, setToRotate] = useState<TAgentVaultMcpGateway | null>(null);
  const [mcpGatewayToken, setMcpGatewayToken] = useState<TAgentVaultMcpGatewayToken | null>(null);

  const handleSort = (column: SortColumn, direction: "ascending" | "descending" | "none") => {
    setPage(1);
    if (direction === "none") {
      setSortColumn(SortColumn.Created);
      setSortDirection("descending");
      return;
    }
    setSortColumn(column);
    setSortDirection(direction);
  };

  const sortIconClassName = (column: SortColumn) =>
    twMerge(
      "size-3 transition-transform",
      sortColumn === column && sortDirection === "descending" && "rotate-180",
      sortColumn !== column && "opacity-30"
    );

  const copyMcpUrl = async (mcpGateway: TAgentVaultMcpGateway) => {
    try {
      await navigator.clipboard.writeText(mcpGateway.mcpUrl);
      createNotification({ text: "MCP URL copied to clipboard", type: "success" });
    } catch {
      createNotification({ text: "Couldn't copy the MCP URL", type: "error" });
    }
  };

  const handleDelete = async () => {
    try {
      if (!toDelete) return;
      await deleteMcpGateway.mutateAsync(toDelete.id);
      createNotification({ text: `MCP gateway "${toDelete.name}" deleted`, type: "success" });
      setToDelete(null);
    } catch {
      // A failed request returns a 4xx that the global request handler surfaces as a toast
    }
  };

  const handleRevoke = async () => {
    if (!toRevoke) return;

    try {
      await revokeMcpGateway.mutateAsync(toRevoke.id);
      createNotification({ text: `MCP gateway "${toRevoke.name}" revoked`, type: "success" });
      setToRevoke(null);
    } catch {
      // A failed request returns a 4xx that the global request handler surfaces as a toast
    }
  };

  const handleRotate = async () => {
    if (!toRotate) return;

    try {
      const result = await rotateMcpGatewayToken.mutateAsync(toRotate.id);
      setToRotate(null);
      setMcpGatewayToken(result);
    } catch {
      // A failed request returns a 4xx that the global request handler surfaces as a toast
    }
  };

  return (
    <div className="mx-auto mb-6 flex w-full max-w-8xl flex-col">
      <PageTitle title="MCP Gateways" />
      <PageHeader
        scope={ProjectType.AgentVault}
        icon={GlobeIcon}
        title="MCP Gateways"
        description="Manage the MCP gateways that apps like Claude and ChatGPT connect to."
      />

      <Card>
        <CardHeader>
          <CardTitle>
            MCP Gateways
            <DocumentationLinkBadge href={AgentVaultDocsUrls.mcpGateways} />
          </CardTitle>
          <CardDescription>
            Members connect apps to your MCP services through one of these.
          </CardDescription>
          {canCreate && (
            <CardAction>
              <Button variant="av" onClick={() => setIsCreateOpen(true)}>
                <PlusIcon />
                Create MCP Gateway
              </Button>
            </CardAction>
          )}
        </CardHeader>

        {!isPending && totalCount === 0 ? (
          <CardContent>
            <Empty className="border">
              <EmptyHeader>
                <EmptyTitle>No MCP gateways yet</EmptyTitle>
                <EmptyDescription>
                  Create an MCP gateway and start it where apps can reach it.
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          </CardContent>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead
                  isTruncatable
                  className="w-1/4"
                  sortDirection={sortColumn === SortColumn.Name ? sortDirection : "none"}
                  onSortChange={(direction) => handleSort(SortColumn.Name, direction)}
                >
                  Name
                  <ChevronDownIcon className={sortIconClassName(SortColumn.Name)} />
                </TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="w-2/5">MCP URL</TableHead>
                {showsSettings && (
                  <TableHead
                    sortDirection={sortColumn === SortColumn.Created ? sortDirection : "none"}
                    onSortChange={(direction) => handleSort(SortColumn.Created, direction)}
                  >
                    Created
                    <ChevronDownIcon className={sortIconClassName(SortColumn.Created)} />
                  </TableHead>
                )}
                <TableHead variant="action" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {isPending &&
                Array.from({ length: 3 }).map((_, index) => (
                  // eslint-disable-next-line react/no-array-index-key
                  <TableRow key={`mcp-gateway-skeleton-${index}`}>
                    {Array.from({ length: showsSettings ? 5 : 4 }).map((__, cell) => (
                      // eslint-disable-next-line react/no-array-index-key
                      <TableCell key={`mcp-gateway-skeleton-${index}-${cell}`}>
                        <Skeleton className="h-4 w-full" />
                      </TableCell>
                    ))}
                  </TableRow>
                ))}
              {!isPending &&
                displayed.map((mcpGateway) => (
                  <TableRow key={mcpGateway.id}>
                    <TableCell isTruncatable className="min-w-48">
                      <div className="flex items-center gap-2.5">
                        <span className="truncate" title={mcpGateway.name}>
                          {mcpGateway.name}
                        </span>
                        {mcpGateway.description && (
                          <span
                            className="min-w-0 flex-1 truncate text-sm text-muted"
                            title={mcpGateway.description}
                          >
                            {mcpGateway.description}
                          </span>
                        )}
                      </div>
                    </TableCell>
                    <TableCell>
                      <ProxyStatusBadge proxy={mcpGateway} />
                    </TableCell>
                    <TableCell isTruncatable>
                      <div className="flex min-w-0 items-center gap-1">
                        <span className="truncate font-mono text-xs" title={mcpGateway.mcpUrl}>
                          {mcpGateway.mcpUrl}
                        </span>
                        <CopyButton
                          value={mcpGateway.mcpUrl}
                          ariaLabel="Copy MCP URL"
                          variant="ghost"
                          size="xs"
                        />
                      </div>
                    </TableCell>
                    {showsSettings && (
                      <TableCell>
                        {mcpGateway.createdAt ? (
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <span className="text-sm">
                                {format(new Date(mcpGateway.createdAt), "MMM d, yyyy")}
                              </span>
                            </TooltipTrigger>
                            <TooltipContent>
                              {format(new Date(mcpGateway.createdAt), "MMM d, yyyy h:mm a")}
                            </TooltipContent>
                          </Tooltip>
                        ) : (
                          <span className="text-muted">&mdash;</span>
                        )}
                      </TableCell>
                    )}
                    <TableCell variant="action">
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <IconButton
                            variant="ghost"
                            size="xs"
                            aria-label="Open MCP gateway actions"
                          >
                            <MoreHorizontalIcon />
                          </IconButton>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent sideOffset={2} align="end">
                          <DropdownMenuItem onClick={() => copyMcpUrl(mcpGateway)}>
                            <CopyIcon />
                            Copy MCP URL
                          </DropdownMenuItem>
                          {hasManageActions && <DropdownMenuSeparator />}
                          {showsSettings && (
                            <DropdownMenuItem onClick={() => setToEdit(mcpGateway)}>
                              <PencilIcon />
                              Edit Settings
                            </DropdownMenuItem>
                          )}
                          {canIssueTokens && (
                            <DropdownMenuItem onClick={() => setToRotate(mcpGateway)}>
                              <RefreshCwIcon />
                              Rotate Token
                            </DropdownMenuItem>
                          )}
                          {canRevoke && (
                            <DropdownMenuItem
                              variant="danger"
                              onClick={() => setToRevoke(mcpGateway)}
                            >
                              <BanIcon />
                              Revoke Access
                            </DropdownMenuItem>
                          )}
                          {canDelete && (
                            <DropdownMenuItem
                              variant="danger"
                              onClick={() => setToDelete(mcpGateway)}
                            >
                              <TrashIcon />
                              Delete
                            </DropdownMenuItem>
                          )}
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </TableCell>
                  </TableRow>
                ))}
            </TableBody>
          </Table>
        )}

        {totalCount > 0 && (
          <CardContent className="-mt-5 pt-0">
            <Pagination
              count={totalCount}
              page={page}
              perPage={perPage}
              onChangePage={setPage}
              onChangePerPage={(newPerPage) => {
                setPerPage(newPerPage);
                setPage(1);
                setUserTablePreference(TABLE, PreferenceKey.PerPage, newPerPage);
              }}
            />
          </CardContent>
        )}
      </Card>

      <McpGatewayFormDialog
        isOpen={isCreateOpen}
        onOpenChange={setIsCreateOpen}
        onCreated={setMcpGatewayToken}
      />

      <McpGatewayFormDialog
        isOpen={Boolean(toEdit)}
        onOpenChange={(isOpen) => {
          if (!isOpen) setToEdit(null);
        }}
        mcpGateway={toEdit ?? undefined}
      />

      <McpGatewayTokenDialog
        mcpGatewayToken={mcpGatewayToken}
        onOpenChange={(isOpen) => {
          if (!isOpen) setMcpGatewayToken(null);
        }}
      />

      <AlertDialog
        open={Boolean(toRotate)}
        onOpenChange={(isOpen) => {
          if (!isOpen) setToRotate(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogMedia>
              <TriangleAlertIcon />
            </AlertDialogMedia>
            <AlertDialogTitle>Rotate Token for &quot;{toRotate?.name}&quot;</AlertDialogTitle>
            <AlertDialogDescription>
              The current token will stop working. Restart the MCP gateway with the new token.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="danger"
              isPending={rotateMcpGatewayToken.isPending}
              onClick={async (event) => {
                event.preventDefault();
                await handleRotate();
              }}
            >
              Rotate
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <ConfirmationAlertDialog
        isOpen={Boolean(toRevoke)}
        onOpenChange={(isOpen) => {
          if (!isOpen) setToRevoke(null);
        }}
        title={`Revoke "${toRevoke?.name}"`}
        description="Apps connected through this MCP gateway stop working. To bring it back, rotate its token."
        confirmKey={toRevoke?.name ?? ""}
        confirmLabel="Revoke Access"
        isPending={revokeMcpGateway.isPending}
        onConfirm={handleRevoke}
      />

      <ConfirmationAlertDialog
        isOpen={Boolean(toDelete)}
        onOpenChange={(isOpen) => {
          if (!isOpen) setToDelete(null);
        }}
        title={`Delete "${toDelete?.name}"`}
        description="Apps connected through this MCP gateway stop working. This cannot be undone."
        confirmKey={toDelete?.name ?? ""}
        isPending={deleteMcpGateway.isPending}
        onConfirm={handleDelete}
      />
    </div>
  );
};
