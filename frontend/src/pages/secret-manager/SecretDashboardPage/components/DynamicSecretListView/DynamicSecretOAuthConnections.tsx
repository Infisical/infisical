import { useState } from "react";
import { subject } from "@casl/ability";
import { format, formatDistance } from "date-fns";
import { CheckIcon, CircleXIcon, SearchIcon, Trash2Icon, TriangleAlertIcon } from "lucide-react";

import { createNotification } from "@app/components/notifications";
import { ProjectPermissionCan } from "@app/components/permissions";
import {
  AccessRestrictedNotice,
  Alert,
  AlertAction,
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
  DialogBody,
  DialogFooter,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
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
  ProjectPermissionDynamicSecretActions,
  ProjectPermissionSub,
  useProjectPermission,
  useUser
} from "@app/context";
import { usePagination, useResetPageHelper, useResetPageOnSearch } from "@app/hooks";
import {
  useDeleteDynamicSecretOAuthConnection,
  useListDynamicSecretOAuthConnections
} from "@app/hooks/api";
import { TDynamicSecret } from "@app/hooks/api/dynamicSecret/types";
import {
  DynamicSecretOAuthConnectionStatus,
  TDynamicSecretOAuthConnectionListItem
} from "@app/hooks/api/dynamicSecretOAuthConnection/types";

type Props = {
  dynamicSecret: TDynamicSecret;
  projectSlug: string;
  environment: string;
  secretPath: string;
  onClickNewLease: () => void;
  onClose: () => void;
};

const COLUMN_COUNT = 6;

const formatExact = (date: Date) => format(date, "yyyy-MM-dd, hh:mm aaa");

const unrevokedTokens = (isRefreshTokenRevoked: boolean, isAccessTokenRevoked: boolean) =>
  !isRefreshTokenRevoked && !isAccessTokenRevoked
    ? "the refresh and access tokens, so they may still work until they expire"
    : `the ${isRefreshTokenRevoked ? "access" : "refresh"} token, so it may still work until it expires`;

const Timestamp = ({
  value,
  fallback,
  expiredLabel
}: {
  value: string | null;
  fallback: string;
  expiredLabel?: string;
}) => {
  if (!value) return <span className="text-muted">{fallback}</span>;
  const date = new Date(value);
  const isExpired = Boolean(expiredLabel) && date.getTime() <= Date.now();

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className={isExpired ? "text-muted" : undefined}>
          {isExpired ? expiredLabel : formatDistance(date, new Date(), { addSuffix: true })}
        </span>
      </TooltipTrigger>
      <TooltipContent>{formatExact(date)}</TooltipContent>
    </Tooltip>
  );
};

const ConnectionStatusBadge = ({
  status,
  statusDetails
}: Pick<TDynamicSecretOAuthConnectionListItem, "status" | "statusDetails">) => {
  if (status !== DynamicSecretOAuthConnectionStatus.ReauthorizationRequired) {
    return (
      <Badge variant="success">
        <CheckIcon />
        Active
      </Badge>
    );
  }

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Badge variant="danger">
          <TriangleAlertIcon />
          Needs Reauthorization
        </Badge>
      </TooltipTrigger>
      <TooltipContent className="max-w-sm">
        {statusDetails ||
          "The provider no longer accepts this user's tokens. They have to connect their account again."}
      </TooltipContent>
    </Tooltip>
  );
};

export const DynamicSecretOAuthConnections = ({
  dynamicSecret,
  projectSlug,
  environment,
  secretPath,
  onClickNewLease,
  onClose
}: Props) => {
  const { user } = useUser();
  const { permission } = useProjectPermission();
  const permissionSubject = subject(ProjectPermissionSub.DynamicSecrets, {
    environment,
    secretPath,
    metadata: dynamicSecret.metadata
  });
  // The API returns every user's connection to those who manage user credentials, and only their
  // own to anyone else who can lease.
  const canSeeConnections =
    permission.can(
      ProjectPermissionDynamicSecretActions.ManageUserCredentials,
      permissionSubject
    ) || permission.can(ProjectPermissionDynamicSecretActions.Lease, permissionSubject);

  const { page, setPage, perPage, setPerPage, offset, search, setSearch, debouncedSearch } =
    usePagination("ownerName", { initPerPage: 10 });
  useResetPageOnSearch({ debouncedSearch, setPage });

  const location = {
    dynamicSecretName: dynamicSecret.name,
    projectSlug,
    environmentSlug: environment,
    path: secretPath
  };
  const { data, isPending, isPlaceholderData, isError, refetch } =
    useListDynamicSecretOAuthConnections(
      { ...location, offset, limit: perPage, search: debouncedSearch },
      { enabled: canSeeConnections }
    );
  const { connections = [], totalCount = 0 } = data ?? {};
  useResetPageHelper({ totalCount, offset, setPage });

  const deleteConnection = useDeleteDynamicSecretOAuthConnection();
  // Kept after the dialog closes so its text doesn't empty out while it animates away.
  const [connectionToDelete, setConnectionToDelete] =
    useState<TDynamicSecretOAuthConnectionListItem | null>(null);
  const [isDeleteOpen, setIsDeleteOpen] = useState(false);

  // A page past the end, such as after deleting the last connection on it, comes back empty and
  // stays on screen as placeholder data while the first page loads.
  const isLoading = isPending || (connections.length === 0 && (offset > 0 || isPlaceholderData));
  const hasNoConnections = !isLoading && !isError && totalCount === 0 && !debouncedSearch;

  const handleDelete = () => {
    if (!connectionToDelete || deleteConnection.isPending) return;
    const { id, ownerName } = connectionToDelete;
    deleteConnection.mutate(
      { ...location, connectionId: id },
      {
        onSuccess: ({ isRefreshTokenRevoked, isAccessTokenRevoked }) =>
          createNotification(
            isRefreshTokenRevoked && isAccessTokenRevoked
              ? { type: "success", text: `Tokens for ${ownerName} deleted` }
              : {
                  type: "warning",
                  text: `Tokens for ${ownerName} deleted from Infisical, but the provider didn't confirm it revoked ${unrevokedTokens(isRefreshTokenRevoked, isAccessTokenRevoked)}. Revoke the app's access at the provider to be sure.`
                }
          ),
        // The global handler reports a failure, and the usual one, a connection another admin
        // already deleted, leaves nothing to retry.
        onSettled: () => setIsDeleteOpen(false)
      }
    );
  };

  const newLeaseButton = (
    <ProjectPermissionCan I={ProjectPermissionDynamicSecretActions.Lease} a={permissionSubject}>
      {(isAllowed) => (
        <Button variant="project" size="sm" onClick={onClickNewLease} isDisabled={!isAllowed}>
          New Lease
        </Button>
      )}
    </ProjectPermissionCan>
  );

  const renderConnections = () => {
    if (!canSeeConnections) {
      return (
        <AccessRestrictedNotice
          description={
            <>
              Each user connects their own account and gets leases that act as them.
              <br />
              Your role doesn&apos;t include permission to lease this dynamic secret or to view
              users&apos; connections.
            </>
          }
        />
      );
    }

    if (isError) {
      return (
        <Alert variant="danger">
          <CircleXIcon />
          <AlertTitle>Could not load connected users.</AlertTitle>
          <AlertDescription>
            Try loading the users connected to this dynamic secret again.
            <AlertAction>
              <Button variant="outline" size="xs" onClick={() => refetch().catch(() => undefined)}>
                Retry
              </Button>
            </AlertAction>
          </AlertDescription>
        </Alert>
      );
    }

    if (hasNoConnections) {
      return (
        <Empty className="border">
          <EmptyHeader>
            <EmptyTitle>No connected users</EmptyTitle>
            <EmptyDescription>
              Users appear here after they connect their account. Create a lease to connect yours.
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>{newLeaseButton}</EmptyContent>
        </Empty>
      );
    }

    return (
      <>
        <InputGroup>
          <InputGroupAddon>
            <SearchIcon />
          </InputGroupAddon>
          <InputGroupInput
            placeholder="Search users..."
            aria-label="Search connected users"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </InputGroup>
        {!isLoading && connections.length === 0 ? (
          <Empty className="border">
            <EmptyHeader>
              <EmptyTitle>No users match &quot;{debouncedSearch}&quot;</EmptyTitle>
              <EmptyDescription>Search by username or identity name.</EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>User</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Active Leases</TableHead>
                  <TableHead>Access Token Expires</TableHead>
                  <TableHead>Last Refreshed</TableHead>
                  <TableHead variant="action" aria-label="Actions" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {isLoading &&
                  Array.from({ length: 3 }).map((_, index) => (
                    <TableRow key={`oauth-connection-loading-${index + 1}`}>
                      <TableCell colSpan={COLUMN_COUNT}>
                        <Skeleton className="h-5 w-full" />
                      </TableCell>
                    </TableRow>
                  ))}
                {!isLoading &&
                  connections.map((connection) => (
                    <TableRow key={connection.id}>
                      <TableCell className="max-w-56">
                        <div className="flex min-w-0 items-center gap-2">
                          <span className="truncate">{connection.ownerName}</span>
                          {connection.userId === user.id && <Badge variant="neutral">You</Badge>}
                        </div>
                      </TableCell>
                      <TableCell>
                        <ConnectionStatusBadge
                          status={connection.status}
                          statusDetails={connection.statusDetails}
                        />
                      </TableCell>
                      <TableCell className={connection.activeLeaseCount ? undefined : "text-muted"}>
                        {connection.activeLeaseCount}
                      </TableCell>
                      <TableCell className="whitespace-nowrap">
                        <Timestamp
                          value={connection.accessTokenExpiresAt}
                          fallback="Unknown"
                          expiredLabel="Expired"
                        />
                      </TableCell>
                      <TableCell className="whitespace-nowrap">
                        <Timestamp value={connection.lastRefreshedAt} fallback="Never" />
                      </TableCell>
                      <TableCell variant="action">
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <IconButton
                              aria-label={`Delete tokens for ${connection.ownerName}`}
                              variant="ghost-muted"
                              size="xs"
                              onClick={() => {
                                setConnectionToDelete(connection);
                                setIsDeleteOpen(true);
                              }}
                            >
                              <Trash2Icon />
                            </IconButton>
                          </TooltipTrigger>
                          <TooltipContent>Delete tokens</TooltipContent>
                        </Tooltip>
                      </TableCell>
                    </TableRow>
                  ))}
              </TableBody>
            </Table>
            {totalCount > 0 && (
              <Pagination
                count={totalCount}
                page={page}
                perPage={perPage}
                onChangePage={setPage}
                onChangePerPage={(newPerPage) => {
                  setPerPage(newPerPage);
                  setPage(1);
                }}
              />
            )}
          </>
        )}
      </>
    );
  };

  const activeLeaseCount = connectionToDelete?.activeLeaseCount ?? 0;
  const isOwnConnection = connectionToDelete?.userId === user.id;
  const their = isOwnConnection ? "your" : "their";
  let deleteConsequence = `and deletes ${their} connection`;
  if (activeLeaseCount === 1) deleteConsequence = `and ends ${their} active lease`;
  else if (activeLeaseCount > 1)
    deleteConsequence = `and ends ${their} ${activeLeaseCount} active leases`;

  return (
    <>
      <DialogBody className="flex flex-col gap-4">{renderConnections()}</DialogBody>

      {!hasNoConnections && (
        <DialogFooter>
          <Button onClick={onClose} variant="ghost" size="sm">
            Close
          </Button>
          {newLeaseButton}
        </DialogFooter>
      )}

      <AlertDialog
        isPending={deleteConnection.isPending}
        open={isDeleteOpen}
        onOpenChange={setIsDeleteOpen}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogMedia>
              <Trash2Icon />
            </AlertDialogMedia>
            <AlertDialogTitle>
              {isOwnConnection
                ? "Delete Your Tokens?"
                : `Delete Tokens for ${connectionToDelete?.ownerName}?`}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {isOwnConnection
                ? `Infisical revokes your tokens at the provider ${deleteConsequence}. You have to connect your account again before you can create new leases. This cannot be undone.`
                : `Infisical revokes their tokens at the provider ${deleteConsequence}. They have to connect their account again before they can create new leases. This cannot be undone.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="danger"
              onClick={(event) => {
                event.preventDefault();
                handleDelete();
              }}
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
};
