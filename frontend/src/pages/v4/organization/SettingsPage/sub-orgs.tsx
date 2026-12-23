import { type ComponentProps, useState } from "react";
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
import { Card } from "@infisical/cipher/ui/card";
import { DataTable, type DataTableColumn } from "@infisical/cipher/ui/data-table";
import { DropdownMenuItem } from "@infisical/cipher/ui/dropdown-menu";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Icon } from "@infisical/cipher/ui/icon";
import { Inline, Stack } from "@infisical/cipher/ui/layout";
import { NoResultsState } from "@infisical/cipher/ui/no-results";
import { PageHeader } from "@infisical/cipher/ui/page-header";
import { Pagination } from "@infisical/cipher/ui/pagination";
import { RowLink } from "@infisical/cipher/ui/row-link";

import {
  OrgPermissionSubjects,
  OrgPermissionSubOrgActions
} from "@app/context/OrgPermissionContext/types";
import { OrderByDirection } from "@app/hooks/api/generic/types";
import { SubOrgOrderBy, type TSubOrganization } from "@app/hooks/api/subOrganizations/types";

import { useDebounced } from "../../access/org/use-debounced";
import { useOrgPermission } from "../../access/permissions";
import { formatDate } from "../../access/roles";
import { failed, saved } from "../../access/toast";
import { ListToolbar, RESTRICTED } from "../../access/ui";
import { usePageSize } from "../../components/use-page-size";
import { useSearchPending } from "../../components/use-search-pending";
import { useV4Adapter } from "../../data/adapters";
import { orgHref, useGo } from "../../links";
import { type Editing, SubOrgDialog } from "./sub-org-dialog";

const PAGE_SIZES = [10, 20, 50, 100];

const JoinButton = ({ subOrg }: { subOrg: TSubOrganization }) => {
  const join = useV4Adapter("orgSettings").useJoinSubOrganization();
  const [pending, setPending] = useState(false);
  return (
    <Button
      variant="outline"
      size="sm"
      loading={pending}
      onClick={async (event) => {
        event.stopPropagation();
        setPending(true);
        try {
          await join.mutateAsync({ subOrgId: subOrg.id });
          saved(`Joined ${subOrg.name}`);
        } catch (error) {
          failed(`Failed to join ${subOrg.name}`, error);
        } finally {
          setPending(false);
        }
      }}
    >
      Join
    </Button>
  );
};

const DeleteSubOrgDialog = ({
  subOrg,
  onClose
}: {
  subOrg?: TSubOrganization;
  onClose: () => void;
}) => {
  const remove = useV4Adapter("orgSettings").useDeleteSubOrganization();
  const [pending, setPending] = useState(false);
  return (
    <AlertDialog open={Boolean(subOrg)} onOpenChange={(open) => !open && onClose()}>
      <AlertDialogContent tone="danger" confirmText="delete" pending={pending}>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete {subOrg?.name}?</AlertDialogTitle>
          <AlertDialogDescription>
            This permanently removes the sub-organization and all of its data. This cannot be
            undone.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            onClick={async (event) => {
              event.preventDefault();
              if (!subOrg) return;
              setPending(true);
              try {
                await remove.mutateAsync({ subOrgId: subOrg.id });
                saved("Sub-organization deleted");
                onClose();
              } catch (error) {
                failed("Failed to delete sub-organization", error);
              } finally {
                setPending(false);
              }
            }}
          >
            Delete sub-organization
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};

const subOrgColumns = ({
  memberIds,
  canJoin,
  linkOf
}: {
  memberIds: Set<string>;
  canJoin: boolean;
  linkOf: (subOrg: TSubOrganization) => ComponentProps<typeof RowLink>["link"];
}): DataTableColumn<TSubOrganization>[] => [
  {
    id: "name",
    header: "Name",
    primary: true,
    sortable: true,
    text: (row) => row.name,
    render: (row) =>
      memberIds.has(row.id) ? <RowLink link={linkOf(row)}>{row.name}</RowLink> : row.name
  },
  {
    id: "slug",
    header: "Slug",
    width: 240,
    mono: true,
    text: (row) => row.slug,
    render: (row) => row.slug
  },
  { id: "created", header: "Created", width: 140, render: (row) => formatDate(row.createdAt) },
  {
    id: "status",
    header: "Status",
    width: 120,
    render: (row) => {
      if (memberIds.has(row.id))
        return (
          <Badge tone="info" icon="check">
            Joined
          </Badge>
        );
      return canJoin ? <JoinButton subOrg={row} /> : false;
    }
  }
];

const subOrgActions = ({
  canEdit,
  canDelete,
  onEdit,
  onDelete
}: {
  canEdit: boolean;
  canDelete: boolean;
  onEdit: (subOrg: TSubOrganization) => void;
  onDelete: (subOrg: TSubOrganization) => void;
}) => {
  if (!canEdit && !canDelete) return undefined;
  return {
    renderMenu: (row: TSubOrganization) => (
      <>
        {canEdit && (
          <DropdownMenuItem onSelect={() => onEdit(row)}>
            <Icon name="pencil" />
            Edit
          </DropdownMenuItem>
        )}
        {canDelete && (
          <DropdownMenuItem variant="destructive" onSelect={() => onDelete(row)}>
            <Icon name="trash" />
            Delete
          </DropdownMenuItem>
        )}
      </>
    )
  };
};

export const SubOrgsTab = () => {
  const go = useGo();
  const { permission } = useOrgPermission();
  const adapter = useV4Adapter("orgSettings");
  const [search, setSearch] = useState("");
  const debounced = useDebounced(search.trim());
  const [page, setPage] = useState(1);
  const [perPage, setPerPage] = usePageSize("subOrgsTable", 20);
  const [direction, setDirection] = useState<"asc" | "desc">("asc");
  const { data, isPending, isPlaceholderData } = adapter.useSubOrganizations({
    search: debounced || undefined,
    orderBy: SubOrgOrderBy.Name,
    orderDirection: direction === "asc" ? OrderByDirection.ASC : OrderByDirection.DESC,
    limit: perPage,
    offset: (page - 1) * perPage
  });
  const searchPending = useSearchPending(debounced, isPlaceholderData);
  const { data: accessible } = adapter.useSubOrganizations({ isAccessible: true });
  const [editing, setEditing] = useState<Editing>();
  const [removing, setRemoving] = useState<TSubOrganization>();

  const canCreate = permission.can(
    OrgPermissionSubOrgActions.Create,
    OrgPermissionSubjects.SubOrganization
  );
  const canEdit = permission.can(
    OrgPermissionSubOrgActions.Edit,
    OrgPermissionSubjects.SubOrganization
  );
  const canDelete = permission.can(
    OrgPermissionSubOrgActions.Delete,
    OrgPermissionSubjects.SubOrganization
  );
  const canJoin = permission.can(
    OrgPermissionSubOrgActions.DirectAccess,
    OrgPermissionSubjects.SubOrganization
  );
  const memberIds = new Set((accessible?.organizations ?? []).map((entry) => entry.id));
  const rows = data?.organizations ?? [];
  const total = data?.totalCount ?? 0;
  const pageCount = Math.max(1, Math.ceil(total / perPage));
  if (page > pageCount && !isPending) setPage(pageCount);

  const columns = subOrgColumns({
    memberIds,
    canJoin,
    linkOf: (subOrg) => go.link(orgHref(subOrg.id, "/projects"))
  });

  const searching = Boolean(debounced);
  const hasRows = isPending || rows.length > 0;

  return (
    <Stack gap={24}>
      <PageHeader title="Sub-organizations" />
      <Card
        variant="framed"
        title="Sub-organizations"
        action={
          <Inline gap={8} wrap={false}>
            <ListToolbar
              search={search}
              pending={searchPending.search}
              onSearch={(value) => {
                setSearch(value);
                setPage(1);
              }}
              placeholder="Search sub-organizations"
            />
            <Button
              variant="accent"
              icon="plus"
              disabledReason={canCreate ? undefined : RESTRICTED}
              onClick={() => setEditing({ mode: "create" })}
            >
              Add sub-organization
            </Button>
          </Inline>
        }
      >
        {hasRows ? (
          <DataTable
            label="Sub-organizations"
            rows={rows}
            columns={columns}
            loading={isPending}
            refreshing={searchPending.results}
            getRowId={(row) => row.id}
            rowLabel={(row) => row.name}
            sort={{ columnId: "name", direction }}
            onSortChange={(next) => setDirection(next.direction)}
            rowActions={subOrgActions({
              canEdit,
              canDelete,
              onEdit: (subOrg) => setEditing({ mode: "edit", subOrg }),
              onDelete: setRemoving
            })}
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
        ) : (
          (searching && (
            <NoResultsState
              onClear={() => {
                setSearch("");
                setPage(1);
              }}
            />
          )) || <EmptyState size="sm" icon="building" title="No sub-organizations" />
        )}
      </Card>
      {editing && (
        <SubOrgDialog
          key={editing.mode === "edit" ? editing.subOrg.id : "create"}
          editing={editing}
          onClose={() => setEditing(undefined)}
        />
      )}
      <DeleteSubOrgDialog subOrg={removing} onClose={() => setRemoving(undefined)} />
    </Stack>
  );
};
