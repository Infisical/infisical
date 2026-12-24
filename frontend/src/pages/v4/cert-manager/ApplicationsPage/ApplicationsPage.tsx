import { useState } from "react";
import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import { DataTable, type DataTableColumn } from "@infisical/cipher/ui/data-table";
import { DocumentationLink } from "@infisical/cipher/ui/documentation-link";
import { DropdownMenuItem } from "@infisical/cipher/ui/dropdown-menu";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Icon } from "@infisical/cipher/ui/icon";
import { Input } from "@infisical/cipher/ui/input";
import { Inline, InlineGrow, InlineItem, Stack } from "@infisical/cipher/ui/layout";
import { Loader } from "@infisical/cipher/ui/loader";
import { NoResultsState } from "@infisical/cipher/ui/no-results";
import { PageHeader } from "@infisical/cipher/ui/page-header";
import { Pagination } from "@infisical/cipher/ui/pagination";
import { RowLink } from "@infisical/cipher/ui/row-link";
import { Tabs } from "@infisical/cipher/ui/tabs";
import { TooltipProvider } from "@infisical/cipher/ui/tooltip";
import { useNavigate, useParams, useSearch } from "@tanstack/react-router";

import { PageTitle } from "@app/components/PageTitle";
import { OrderByDirection } from "@app/hooks/api/generic/types";
import {
  PkiApplicationOrderBy,
  type TPkiApplicationListItem
} from "@app/hooks/api/pkiApplications/types";

import { formatDate } from "../../access/roles";
import { failed, saved } from "../../access/toast";
import { RESTRICTED, type Sort } from "../../access/ui";
import { copyText } from "../../clipboard";
import { usePageSize } from "../../components/use-page-size";
import { useV4Adapter } from "../../data/adapters";
import { v4Path } from "../../links";
import { APPLICATION_DOCS } from "../ApplicationDetailsByIDPage/shared";
import { CertManagerNotSetUp, useCertManagerProjectId } from "../components/certificate";
import { ApplicationDialog, ConfigureProfilesDialog } from "./application-dialogs";

const routeId = v4Path("/organizations/$orgId/cert-manager/applications/");
const detailPath = v4Path("/organizations/$orgId/cert-manager/applications/$applicationName");

enum ApplicationListView {
  MyApplications = "my-applications",
  AllApplications = "all-applications"
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

const Page = () => {
  const { orgId } = useParams({ from: routeId });
  const initialSearch = useSearch({
    from: routeId,
    select: (params) => params.search
  });
  const navigate = useNavigate();
  const { projectId, isPending: isResolving } = useCertManagerProjectId(orgId);
  const access = useV4Adapter("certificates").useProjectPermission({ projectId: projectId ?? "" });
  const [search, setSearch] = useState(initialSearch ?? "");
  const [listView, setListView] = useState(ApplicationListView.AllApplications);
  const [joining, setJoining] = useState<string>();
  const joinApplication = useV4Adapter("pkiApplications").useJoinApplication();
  const [page, setPage] = useState(1);
  const [sort, setSort] = useState<Sort>();
  const [pageSize, setPageSize, showPagination] = usePageSize("pkiApplicationsTable", 20);
  const [creating, setCreating] = useState(false);
  const [configuring, setConfiguring] = useState<TPkiApplicationListItem>();
  const { data, isPending, error } = useV4Adapter("pkiApplications").useApplications({
    search: search.trim() || undefined,
    limit: pageSize,
    offset: (page - 1) * pageSize,
    isMember: listView === ApplicationListView.MyApplications || undefined,
    orderBy:
      (sort?.columnId as PkiApplicationOrderBy | undefined) ?? PkiApplicationOrderBy.CreatedAt,
    orderDirection: sort?.direction === "asc" ? OrderByDirection.ASC : OrderByDirection.DESC
  });

  if (isResolving) return <Loader size="page" label="Loading applications" />;
  if (!projectId) return <CertManagerNotSetUp orgId={orgId} />;

  const isAdmin = Boolean(
    access.data?.memberships.some((membership) =>
      membership.roles.some((role) => role.role === "admin")
    )
  );
  const rows = data?.applications ?? [];
  const total = data?.total ?? 0;
  const searching = Boolean(search.trim());

  const join = async (application: TPkiApplicationListItem) => {
    setJoining(application.id);
    try {
      await joinApplication.mutateAsync({ applicationId: application.id });
      saved(`Joined ${application.name} as admin`);
      await navigate({ to: detailPath, params: { orgId, applicationName: application.name } });
    } catch (joinError) {
      failed("Failed to join application", joinError);
    } finally {
      setJoining(undefined);
    }
  };

  const columns: DataTableColumn<TPkiApplicationListItem>[] = [
    {
      id: PkiApplicationOrderBy.Name,
      header: "Name",
      sortable: true,
      primary: true,
      grow: true,
      text: (application) => application.name,
      secondary: (application) => application.description || undefined,
      render: (application) => (
        <RowLink
          link={{
            to: detailPath,
            params: { orgId, applicationName: application.name }
          }}
          disabled={!application.isMember}
        >
          {application.name}
        </RowLink>
      )
    },
    {
      id: PkiApplicationOrderBy.ProfileCount,
      header: "Profiles",
      sortable: true,
      width: 112,
      align: "end",
      render: (application) => application.profileCount
    },
    {
      id: PkiApplicationOrderBy.MemberCount,
      header: "Members",
      sortable: true,
      width: 112,
      align: "end",
      render: (application) => application.memberCount
    },
    {
      id: PkiApplicationOrderBy.CertificateCount,
      header: "Certificates",
      sortable: true,
      width: 128,
      align: "end",
      render: (application) => application.certificateCount
    },
    {
      id: PkiApplicationOrderBy.CreatedAt,
      header: "Created",
      sortable: true,
      width: 140,
      render: (application) => formatDate(application.createdAt)
    },
    ...(isAdmin
      ? [
          {
            id: "status",
            header: "Status",
            width: 160,
            align: "end",
            render: (application) =>
              application.isMember ? (
                <Badge tone="info" icon="check">
                  Joined
                </Badge>
              ) : (
                <Button
                  variant="outline"
                  size="xs"
                  loading={joining === application.id}
                  onClick={(event) => {
                    event.stopPropagation();
                    join(application);
                  }}
                >
                  Join as admin
                </Button>
              )
          } satisfies DataTableColumn<TPkiApplicationListItem>
        ]
      : [])
  ];

  let empty = (
    <EmptyState
      size="sm"
      icon="app-window"
      title="No applications yet"
      description="Create an application to issue certificates for a workload."
      actions={
        isAdmin ? (
          <Button variant="outline" icon="plus" onClick={() => setCreating(true)}>
            Create application
          </Button>
        ) : undefined
      }
    />
  );
  if (error)
    empty = (
      <EmptyState
        ghost={false}
        size="sm"
        icon="alert-c"
        title="Couldn't load applications"
        description={error instanceof Error ? error.message : undefined}
      />
    );
  else if (searching) empty = <NoResultsState onClear={() => setSearch("")} />;
  else if (listView === ApplicationListView.MyApplications)
    empty = (
      <EmptyState
        size="sm"
        icon="app-window"
        title="You are not a member of any application"
        description="Join one from All applications or create a new one."
      />
    );

  return (
    <TooltipProvider>
      <Stack gap={24}>
        <PageHeader
          title="Applications"
          description="Each application is a service or workload with its own certificates, enrollment methods, and members."
          badges={<DocumentationLink href={APPLICATION_DOCS.overview} subject="Applications" />}
          actions={
            <Button
              variant="accent"
              icon="plus"
              disabledReason={isAdmin ? undefined : RESTRICTED}
              onClick={() => setCreating(true)}
            >
              Create application
            </Button>
          }
        />
        <Inline gap={8} align="center" wrap={false}>
          <InlineGrow>
            <Input
              icon="search"
              aria-label="Search applications"
              placeholder="Search applications by name"
              slashShortcut
              value={search}
              onChange={(event) => {
                setSearch(event.target.value);
                setPage(1);
              }}
            />
          </InlineGrow>
          {isAdmin && (
            <InlineItem shrink={false}>
              <Tabs
                variant="segmented"
                label="Application list views"
                value={listView}
                onChange={(value) => {
                  setListView(value as ApplicationListView);
                  setPage(1);
                }}
                tabs={[
                  {
                    value: ApplicationListView.MyApplications,
                    label: "My applications"
                  },
                  {
                    value: ApplicationListView.AllApplications,
                    label: "All applications"
                  }
                ]}
              />
            </InlineItem>
          )}
        </Inline>
        <DataTable
          label="Applications"
          rows={rows}
          columns={columns}
          loading={isPending && !error}
          sort={sort}
          onSortChange={(next) => {
            setSort(next);
            setPage(1);
          }}
          getRowId={(application) => application.id}
          rowLabel={(application) => application.name}
          empty={empty}
          persistentStatus={total ? plural(total, "application", "applications") : undefined}
          rowActions={{
            renderMenu: (application) => (
              <>
                <DropdownMenuItem
                  onSelect={async () => {
                    if (await copyText(application.id)) saved("Application ID copied");
                  }}
                >
                  <Icon name="copy" />
                  Copy application ID
                </DropdownMenuItem>
                <DropdownMenuItem
                  disabledReason={isAdmin ? undefined : RESTRICTED}
                  onSelect={() => setConfiguring(application)}
                >
                  <Icon name="settings" />
                  Configure profiles
                </DropdownMenuItem>
              </>
            )
          }}
          pagination={
            showPagination(total) ? (
              <Pagination
                label="Application pages"
                variant="compact"
                page={page}
                onPageChange={setPage}
                total={total}
                pageSize={pageSize}
                pageSizeOptions={[20, 50, 100]}
                onPageSizeChange={(next) => {
                  setPageSize(next);
                  setPage(1);
                }}
              />
            ) : undefined
          }
        />
      </Stack>
      <ApplicationDialog
        open={creating}
        onClose={() => setCreating(false)}
        onCreated={(created) =>
          navigate({
            to: detailPath,
            params: { orgId, applicationName: created.name },
            search: { selectedTab: "settings" }
          })
        }
      />
      <ConfigureProfilesDialog
        application={configuring}
        onClose={() => setConfiguring(undefined)}
      />
    </TooltipProvider>
  );
};

export const ApplicationsPage = () => (
  <>
    <PageTitle title="Applications" />
    <Page />
  </>
);
