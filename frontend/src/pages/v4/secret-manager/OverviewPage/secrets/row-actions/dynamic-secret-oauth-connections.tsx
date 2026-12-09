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
import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import { DataTable, type DataTableColumn } from "@infisical/cipher/ui/data-table";
import { DropdownMenuItem } from "@infisical/cipher/ui/dropdown-menu";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Icon } from "@infisical/cipher/ui/icon";
import { Stack } from "@infisical/cipher/ui/layout";
import { NoResultsState } from "@infisical/cipher/ui/no-results";
import { Pagination } from "@infisical/cipher/ui/pagination";
import { Meta } from "@infisical/cipher/ui/text";
import { Tooltip } from "@infisical/cipher/ui/tooltip";
import { formatDistance } from "date-fns";

import {
  DynamicSecretOAuthConnectionStatus,
  type TDynamicSecretOAuthConnectionListItem,
  type TDynamicSecretOAuthConnectionLocation
} from "@app/hooks/api/dynamicSecretOAuthConnection/types";

import { useDebounced } from "../../../../access/org/use-debounced";
import { formatDateTime } from "../../../../access/roles";
import { failed, saved, warned } from "../../../../access/toast";
import { ListToolbar } from "../../../../access/ui";
import { usePageSize } from "../../../../components/use-page-size";
import { useV4Adapter } from "../../../../data/adapters";
import { useV4Session } from "../../../../data/session/contract";

const PAGE_SIZES = [10, 20, 50];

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
  if (!value) return <Meta>{fallback}</Meta>;
  const date = new Date(value);
  const isExpired = Boolean(expiredLabel) && date.getTime() <= Date.now();
  return (
    <Tooltip content={formatDateTime(value)}>
      <time dateTime={value} className="w-fit cursor-help">
        {isExpired ? expiredLabel : formatDistance(date, new Date(), { addSuffix: true })}
      </time>
    </Tooltip>
  );
};

const columnsFor = (
  currentUserId: string
): DataTableColumn<TDynamicSecretOAuthConnectionListItem>[] => [
  {
    id: "user",
    header: "User",
    primary: true,
    grow: true,
    minWidth: 180,
    text: (row) => row.ownerName,
    render: (row) => row.ownerName,
    badges: (row) => row.userId === currentUserId && <Badge tone="outline">You</Badge>
  },
  {
    id: "status",
    header: "Status",
    width: 190,
    render: (row) =>
      row.status === DynamicSecretOAuthConnectionStatus.ReauthorizationRequired ? (
        <Badge
          tone="bad"
          reason={
            row.statusDetails ||
            "The provider no longer accepts this user's tokens. They have to connect their account again."
          }
        >
          <Icon name="alert" />
          Needs reauthorization
        </Badge>
      ) : (
        <Badge tone="ok">Active</Badge>
      )
  },
  {
    id: "leases",
    header: "Active leases",
    width: 120,
    render: (row) => row.activeLeaseCount
  },
  {
    id: "expires",
    header: "Access token expires",
    width: 170,
    render: (row) => (
      <Timestamp value={row.accessTokenExpiresAt} fallback="Not reported" expiredLabel="Expired" />
    )
  },
  {
    id: "refreshed",
    header: "Last refreshed",
    width: 140,
    render: (row) => <Timestamp value={row.lastRefreshedAt} fallback="Never" />
  }
];

export function DynamicSecretOAuthConnections({
  location,
  manageBlock,
  leaseBlock
}: {
  location: TDynamicSecretOAuthConnectionLocation;
  manageBlock?: string;
  leaseBlock?: string;
}) {
  // The API returns every user's connection to those who manage user credentials, and only their
  // own to anyone else who can lease.
  const isRestricted = Boolean(manageBlock && leaseBlock);
  const adapter = useV4Adapter("secrets");
  const { user } = useV4Session();
  const [search, setSearch] = useState("");
  const debounced = useDebounced(search.trim());
  const [page, setPage] = useState(1);
  const [perPage, setPerPage] = usePageSize("dynamicSecretOAuthConnections", 10);
  const { data, isPending, error, refetch } = adapter.useDynamicSecretOAuthConnections({
    ...location,
    offset: (page - 1) * perPage,
    limit: perPage,
    search: debounced || undefined,
    enabled: !isRestricted
  });
  const deleteConnection = adapter.useDeleteDynamicSecretOAuthConnection();
  const [deleting, setDeleting] = useState<TDynamicSecretOAuthConnectionListItem>();
  const [confirming, setConfirming] = useState(false);

  const rows = data?.connections ?? [];
  const total = data?.totalCount ?? 0;
  const pageCount = Math.max(1, Math.ceil(total / perPage));
  if (page > pageCount && !isPending) setPage(pageCount);
  const searching = Boolean(debounced);

  if (isRestricted)
    return (
      <EmptyState
        icon="lock"
        ghost={false}
        title="Access restricted"
        description="Each user connects their own account and gets leases that act as them. Your role doesn't include permission to lease this dynamic secret or to view users' connections."
      />
    );

  if (error)
    return (
      <EmptyState
        icon="alert"
        ghost={false}
        title="Connected users could not be loaded"
        description="Check your network and try again."
        actions={
          <Button variant="outline" size="sm" onClick={() => refetch()}>
            Retry
          </Button>
        }
      />
    );

  if (!isPending && total === 0 && !searching)
    return (
      <EmptyState
        icon="users"
        ghost={false}
        title="No connected users"
        description="Users appear here after they connect their account when they generate a lease."
      />
    );

  const removeConnection = async (connection: TDynamicSecretOAuthConnectionListItem) => {
    try {
      const result = await deleteConnection.mutateAsync({
        ...location,
        connectionId: connection.id
      });
      if (result.isRefreshTokenRevoked && result.isAccessTokenRevoked)
        saved(`Tokens for ${connection.ownerName} deleted`);
      else
        warned(
          `Tokens for ${connection.ownerName} deleted from Infisical`,
          `The provider didn't confirm it revoked ${unrevokedTokens(result.isRefreshTokenRevoked, result.isAccessTokenRevoked)}. Revoke the app's access at the provider to be sure.`
        );
    } catch (deleteError) {
      failed(`Failed to delete tokens for ${connection.ownerName}`, deleteError);
    }
    setConfirming(false);
  };

  const activeLeases = deleting?.activeLeaseCount ?? 0;
  const isOwnConnection = deleting?.userId === user.id;
  const their = isOwnConnection ? "your" : "their";
  return (
    <Stack gap={12}>
      <ListToolbar
        search={search}
        onSearch={(value) => {
          setSearch(value);
          setPage(1);
        }}
        placeholder="Search by username or identity name"
      />
      <DataTable
        label="Connected users"
        rows={rows}
        columns={columnsFor(user.id)}
        loading={isPending}
        ghost={false}
        empty={
          <NoResultsState
            ghost={false}
            onClear={() => {
              setSearch("");
              setPage(1);
            }}
          />
        }
        getRowId={(row) => row.id}
        rowLabel={(row) => row.ownerName}
        rowActions={{
          renderMenu: (row) => (
            <DropdownMenuItem
              variant="destructive"
              onSelect={() => {
                setDeleting(row);
                setConfirming(true);
              }}
            >
              <Icon name="trash" />
              Delete tokens
            </DropdownMenuItem>
          )
        }}
        pagination={
          total > 0 ? (
            <Pagination
              variant="compact"
              page={page}
              pageCount={pageCount}
              total={total}
              pageSize={perPage}
              pageSizeOptions={PAGE_SIZES}
              onPageChange={setPage}
              onPageSizeChange={(size) => {
                setPerPage(size);
                setPage(1);
              }}
            />
          ) : undefined
        }
      />
      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogContent tone="danger" pending={deleteConnection.isPending}>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {isOwnConnection
                ? "Delete your tokens?"
                : `Delete tokens for ${deleting?.ownerName}?`}
            </AlertDialogTitle>
            <AlertDialogDescription>
              Infisical revokes {their} tokens at the provider
              {activeLeases > 0
                ? ` and ends ${their} ${activeLeases} active ${activeLeases === 1 ? "lease" : "leases"}`
                : ""}
              .{" "}
              {isOwnConnection
                ? "You can connect your account again the next time you generate a lease."
                : "They can connect their account again the next time they generate a lease."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              loading={deleteConnection.isPending}
              onClick={(event) => {
                event.preventDefault();
                if (deleting) removeConnection(deleting);
              }}
            >
              Delete tokens
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Stack>
  );
}
