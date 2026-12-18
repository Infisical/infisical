import { useState } from "react";
import { AlertCircleIcon, InfoIcon, MoreHorizontal, Search, UnplugIcon } from "lucide-react";

import { createNotification } from "@app/components/notifications";
import { PermissionDeniedBanner } from "@app/components/permissions";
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
import { formatDateTime } from "@app/helpers/datetime";
import {
  getCertificateManagerAccessLevel,
  getSecretsManagementAccessLevel
} from "@app/helpers/oauthAccessLevels";
import { usePagination, useResetPageHelper } from "@app/hooks";
import { TMcpConnection, useListMcpConnections, useRevokeMcpConnection } from "@app/hooks/api";
import { timeAgo } from "@app/lib/fn/date";

const getMemberName = ({ firstName, lastName, username, email }: TMcpConnection["user"]) =>
  [firstName, lastName].filter(Boolean).join(" ") || username || email || "Unknown member";

const RelativeTime = ({ date }: { date: string }) => (
  <Tooltip>
    <TooltipTrigger asChild>
      <button
        type="button"
        className="w-fit cursor-help rounded-sm bg-transparent p-0 text-left focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
      >
        <time dateTime={date}>{timeAgo(new Date(date), new Date())}</time>
      </button>
    </TooltipTrigger>
    <TooltipContent>{formatDateTime({ timestamp: date })}</TooltipContent>
  </Tooltip>
);

const AccessLevelBadge = ({
  accessLevel
}: {
  accessLevel: ReturnType<
    typeof getSecretsManagementAccessLevel | typeof getCertificateManagerAccessLevel
  >;
}) =>
  accessLevel ? (
    <Badge variant={accessLevel.badge.variant}>{accessLevel.title}</Badge>
  ) : (
    <Badge variant="neutral">No Access</Badge>
  );

export const OrgMcpConnections = () => {
  const { currentOrg } = useOrganization();
  const { permission } = useOrgPermission();
  const canManageConnections = permission.can(
    OrgPermissionActions.Edit,
    OrgPermissionSubjects.Settings
  );
  const { page, setPage, perPage, setPerPage, offset, search, setSearch, debouncedSearch } =
    usePagination("lastUsedAt", { initPerPage: 10 });
  // Kept after the dialog closes so its text doesn't empty out while it animates away.
  const [connectionToRevoke, setConnectionToRevoke] = useState<TMcpConnection | null>(null);
  const [isRevokeOpen, setIsRevokeOpen] = useState(false);

  const { data, isPending, isPlaceholderData, isError, refetch } = useListMcpConnections(
    { orgId: currentOrg.id, offset, limit: perPage, search: debouncedSearch },
    { enabled: canManageConnections }
  );
  const { mutate: revokeConnection, isPending: isRevoking } = useRevokeMcpConnection();

  const { connections = [], totalCount = 0 } = data ?? {};
  useResetPageHelper({ totalCount, offset, setPage });

  // A page past the end, such as after revoking the last connection on it, comes back empty with a count of 0, and stays
  // on screen as placeholder data while the first page loads. Both show as loading, not as an organization with no
  // connections.
  const isLoading = isPending || (connections.length === 0 && (offset > 0 || isPlaceholderData));
  const hasNoConnections = !isLoading && totalCount === 0 && !debouncedSearch;

  const revokeMemberName = connectionToRevoke ? getMemberName(connectionToRevoke.user) : "";

  const openRevokeDialog = (connection: TMcpConnection) => {
    setConnectionToRevoke(connection);
    setIsRevokeOpen(true);
  };

  // The dialog closes on failure too: the app-wide handler shows the error, and the usual one, a connection another
  // admin already revoked, leaves nothing to retry.
  const onRevoke = (connection: TMcpConnection) =>
    revokeConnection(
      { orgId: currentOrg.id, connectionId: connection.id },
      {
        onSuccess: () =>
          createNotification({
            text: `Revoked ${connection.clientName} for ${getMemberName(connection.user)}`,
            type: "success"
          }),
        onSettled: () => setIsRevokeOpen(false)
      }
    );

  const renderConnections = () => {
    if (!canManageConnections)
      return (
        <PermissionDeniedBanner
          missing={[
            {
              action: OrgPermissionActions.Edit,
              subject: OrgPermissionSubjects.Settings,
              scope: "org"
            }
          ]}
        />
      );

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
                  <TableHead>Secrets Management</TableHead>
                  <TableHead>Certificate Manager</TableHead>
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
                      <TableCell colSpan={7}>
                        <Skeleton className="h-5 w-full" />
                      </TableCell>
                    </TableRow>
                  ))}
                {!isLoading &&
                  connections.map((connection) => {
                    const memberName = getMemberName(connection.user);
                    return (
                      <TableRow key={connection.id}>
                        <TableCell>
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
                        <TableCell>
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
                          <AccessLevelBadge
                            accessLevel={getSecretsManagementAccessLevel(connection.scopes)}
                          />
                        </TableCell>
                        <TableCell>
                          <AccessLevelBadge
                            accessLevel={getCertificateManagerAccessLevel(connection.scopes)}
                          />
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
                              <DropdownMenuItem
                                variant="danger"
                                onClick={() => openRevokeDialog(connection)}
                              >
                                <UnplugIcon />
                                Revoke Connection
                              </DropdownMenuItem>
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
          {canManageConnections && !isLoading && !isError && (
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
              Revoke {connectionToRevoke?.clientName} for {revokeMemberName}?
            </AlertDialogTitle>
            <AlertDialogDescription>
              {connectionToRevoke?.clientName} stops working for {revokeMemberName} right away. Its
              next tool call and its next token refresh fail. They can connect it again while MCP
              access is on.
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
