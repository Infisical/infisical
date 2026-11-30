import { useState } from "react";
import { AlertCircleIcon, InfoIcon, MoreHorizontal, Search, UnplugIcon } from "lucide-react";

import { createNotification } from "@app/components/notifications";
import { OrgPermissionCan, PermissionDeniedBanner } from "@app/components/permissions";
import {
  Alert,
  AlertDescription,
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogMedia,
  AlertDialogTitle,
  AlertTitle,
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  FieldContent,
  FieldDescription,
  FieldTitle,
  IconButton,
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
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
  OrgPermissionActions,
  OrgPermissionSubjects,
  useOrganization,
  useOrgPermission
} from "@app/context";
import { usePagination, useResetPageHelper } from "@app/hooks";
import { TMcpConnection, useListMcpConnections, useRevokeMcpConnection } from "@app/hooks/api";
import { timeAgo } from "@app/lib/fn/date";

// The same levels, names and colors as the consent page, worked out from the scopes the member granted.
const getAccessLevel = (scopes: string[]) => {
  if (scopes.includes("secrets:write"))
    return { label: "Full Access", variant: "warning" } as const;
  if (scopes.includes("secrets:read")) return { label: "Read Only", variant: "info" } as const;
  return { label: "Describe Only", variant: "neutral" } as const;
};

const getMemberName = ({ firstName, lastName, username, email }: TMcpConnection["user"]) =>
  [firstName, lastName].filter(Boolean).join(" ") || username || email || "Unknown member";

const RelativeTime = ({ date }: { date: string }) => {
  const value = new Date(date);
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <time dateTime={value.toISOString()} className="cursor-help">
          {timeAgo(value, new Date())}
        </time>
      </TooltipTrigger>
      <TooltipContent>{value.toLocaleString()}</TooltipContent>
    </Tooltip>
  );
};

export const OrgMcpConnections = () => {
  const { currentOrg } = useOrganization();
  const { permission } = useOrgPermission();
  const canReadSettings = permission.can(OrgPermissionActions.Read, OrgPermissionSubjects.Settings);
  const { page, setPage, perPage, setPerPage, offset, search, setSearch, debouncedSearch } =
    usePagination("lastUsedAt", { initPerPage: 10 });
  // Kept after the dialog closes so its text doesn't empty out while it animates away.
  const [connectionToRevoke, setConnectionToRevoke] = useState<TMcpConnection | null>(null);
  const [isRevokeOpen, setIsRevokeOpen] = useState(false);

  const { data, isPending, isPlaceholderData, isError, refetch } = useListMcpConnections(
    { orgId: currentOrg.id, offset, limit: perPage, search: debouncedSearch },
    { enabled: canReadSettings }
  );
  const { mutateAsync: revokeConnection, isPending: isRevoking } = useRevokeMcpConnection();

  const { connections = [], totalCount = 0 } = data ?? {};
  useResetPageHelper({ totalCount, offset, setPage });

  // A page past the end, such as after revoking the last connection on it, comes back empty with a count of 0, and stays
  // on screen as placeholder data while the first page loads. Both show as loading, not as an organization with no
  // connections.
  const isLoading = isPending || (connections.length === 0 && (offset > 0 || isPlaceholderData));
  const hasNoConnections = !isLoading && totalCount === 0 && !debouncedSearch;

  const openRevokeDialog = (connection: TMcpConnection) => {
    setConnectionToRevoke(connection);
    setIsRevokeOpen(true);
  };

  const onRevoke = async (connection: TMcpConnection) => {
    await revokeConnection({ orgId: currentOrg.id, connectionId: connection.id });
    setIsRevokeOpen(false);
    createNotification({
      text: `Revoked ${connection.clientName} for ${getMemberName(connection.user)}`,
      type: "success"
    });
  };

  const renderConnections = () => {
    if (!canReadSettings) return <PermissionDeniedBanner />;

    if (isError) {
      return (
        <Alert variant="danger">
          <AlertCircleIcon />
          <AlertTitle>Connections could not be loaded</AlertTitle>
          <AlertDescription>
            <p>Check your network and try again.</p>
            <Button variant="outline" size="sm" onClick={() => refetch()}>
              Retry
            </Button>
          </AlertDescription>
        </Alert>
      );
    }

    if (hasNoConnections) {
      return (
        <Empty className="border">
          <EmptyHeader>
            <EmptyTitle>No MCP connections</EmptyTitle>
            <EmptyDescription>
              Connections appear here after a member authorizes an MCP client.
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      );
    }

    return (
      <>
        {!currentOrg.mcpEnabled && !isLoading && (
          <Alert variant="info">
            <InfoIcon />
            <AlertDescription>
              MCP access is turned off, so these clients can&apos;t run tools. The connections are
              kept and work again when you turn MCP access back on.
            </AlertDescription>
          </Alert>
        )}
        <InputGroup>
          <InputGroupAddon>
            <Search />
          </InputGroupAddon>
          <InputGroupInput
            placeholder="Search by member, email or client"
            aria-label="Search MCP connections"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </InputGroup>
        {!isLoading && connections.length === 0 ? (
          <Empty className="border">
            <EmptyHeader>
              <EmptyTitle>No connections found</EmptyTitle>
              <EmptyDescription>Try another member name, email or client.</EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Member</TableHead>
                  <TableHead>Client</TableHead>
                  <TableHead>Access Level</TableHead>
                  <TableHead>Authorized</TableHead>
                  <TableHead>Last Used</TableHead>
                  <TableHead className="w-px">
                    <span className="sr-only">Actions</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {isLoading &&
                  Array.from({ length: 3 }).map((_, index) => (
                    <TableRow key={`mcp-connection-skeleton-${index + 1}`}>
                      <TableCell colSpan={6}>
                        <Skeleton className="h-5 w-full" />
                      </TableCell>
                    </TableRow>
                  ))}
                {!isLoading &&
                  connections.map((connection) => {
                    const memberName = getMemberName(connection.user);
                    const accessLevel = getAccessLevel(connection.scopes);
                    return (
                      <TableRow key={connection.id}>
                        <TableCell className="h-auto py-2">
                          <div className="flex min-w-40 flex-col">
                            <span className="flex items-center gap-1.5 leading-5 font-medium">
                              {memberName}
                              {!connection.isOrgMember && (
                                <Tooltip>
                                  <TooltipTrigger asChild>
                                    <Badge variant="neutral">Not a Member</Badge>
                                  </TooltipTrigger>
                                  <TooltipContent className="max-w-xs">
                                    This member was removed from the organization. Their client
                                    can&apos;t run tools, but works again if they&apos;re added
                                    back. Revoke the connection to end it.
                                  </TooltipContent>
                                </Tooltip>
                              )}
                            </span>
                            {connection.user.email && connection.user.email !== memberName && (
                              <span className="text-xs leading-4 text-muted">
                                {connection.user.email}
                              </span>
                            )}
                          </div>
                        </TableCell>
                        <TableCell className="h-auto py-2">
                          <div className="flex min-w-40 flex-col">
                            <span className="leading-5">{connection.clientName}</span>
                            {connection.clientId && (
                              <span
                                className="max-w-64 truncate font-mono text-xs leading-4 text-muted"
                                title={connection.clientId}
                              >
                                {connection.clientId}
                              </span>
                            )}
                          </div>
                        </TableCell>
                        <TableCell>
                          <Badge variant={accessLevel.variant}>{accessLevel.label}</Badge>
                        </TableCell>
                        <TableCell className="whitespace-nowrap">
                          <RelativeTime date={connection.createdAt} />
                        </TableCell>
                        <TableCell className="whitespace-nowrap">
                          <RelativeTime date={connection.lastUsedAt} />
                        </TableCell>
                        <TableCell className="text-right">
                          <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                              <IconButton
                                variant="ghost"
                                size="xs"
                                aria-label={`Actions for ${connection.clientName}, ${memberName}`}
                              >
                                <MoreHorizontal />
                              </IconButton>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end" className="w-48">
                              <OrgPermissionCan
                                I={OrgPermissionActions.Edit}
                                a={OrgPermissionSubjects.Settings}
                              >
                                {(isAllowed) => (
                                  <DropdownMenuItem
                                    variant="danger"
                                    isDisabled={!isAllowed}
                                    onClick={() => openRevokeDialog(connection)}
                                  >
                                    <UnplugIcon />
                                    Revoke Connection
                                  </DropdownMenuItem>
                                )}
                              </OrgPermissionCan>
                            </DropdownMenuContent>
                          </DropdownMenu>
                        </TableCell>
                      </TableRow>
                    );
                  })}
              </TableBody>
            </Table>
            {totalCount > 0 && (
              <Pagination
                count={totalCount}
                page={page}
                perPage={perPage}
                onChangePage={setPage}
                onChangePerPage={setPerPage}
              />
            )}
          </>
        )}
      </>
    );
  };

  return (
    <div className="flex flex-col gap-3">
      <FieldContent>
        <FieldTitle>
          Connections
          {canReadSettings && !isLoading && !isError && (
            <Badge variant="neutral">{totalCount}</Badge>
          )}
        </FieldTitle>
        <FieldDescription>
          MCP clients that members have authorized in this organization, most recently used first.
          Revoking one signs that client out right away.
        </FieldDescription>
      </FieldContent>

      {renderConnections()}

      <AlertDialog isPending={isRevoking} open={isRevokeOpen} onOpenChange={setIsRevokeOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogMedia>
              <UnplugIcon />
            </AlertDialogMedia>
            <AlertDialogTitle>
              Revoke {connectionToRevoke?.clientName} for{" "}
              {connectionToRevoke && getMemberName(connectionToRevoke.user)}?
            </AlertDialogTitle>
            <AlertDialogDescription>
              {connectionToRevoke?.clientName} stops working for{" "}
              {connectionToRevoke && getMemberName(connectionToRevoke.user)} right away. Its next
              tool call and its next token refresh fail. They can connect it again while MCP access
              is on.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="danger"
              onClick={(event) => {
                event.preventDefault();
                if (connectionToRevoke) onRevoke(connectionToRevoke);
              }}
            >
              Revoke
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
};
