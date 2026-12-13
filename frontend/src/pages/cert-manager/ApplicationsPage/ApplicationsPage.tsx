import { useState } from "react";
import { useNavigate, useSearch } from "@tanstack/react-router";
import {
  CheckIcon,
  ChevronDownIcon,
  InfoIcon,
  MoreHorizontalIcon,
  PlusIcon,
  SearchIcon,
  SlidersHorizontalIcon
} from "lucide-react";
import { twMerge } from "tailwind-merge";

import { createNotification } from "@app/components/notifications";
import { PageTitle } from "@app/components/PageTitle";
import {
  Badge,
  Button,
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  DocumentationLinkBadge,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  IconButton,
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
  PageHeader,
  PageLoader,
  Pagination,
  ResourceIcon,
  RowLink,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  TableSortDirection,
  Tabs,
  TabsList,
  TabsTrigger,
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from "@app/components/v3";
import { useProject, useProjectPermission, useUser } from "@app/context";
import { getInstancePinningLink } from "@app/helpers/project";
import {
  getUserTablePreference,
  PreferenceKey,
  setUserTablePreference
} from "@app/helpers/userTablePreferences";
import { OrderByDirection } from "@app/hooks/api/generic/types";
import {
  PkiApplicationOrderBy,
  TPkiApplication,
  useAddPkiApplicationUserMembers,
  useListPkiApplications
} from "@app/hooks/api/pkiApplications";
import { ProjectType } from "@app/hooks/api/projects/types";
import { useDebounce } from "@app/hooks/useDebounce";
import { usePopUp } from "@app/hooks/usePopUp";
import { useResetPageHelper } from "@app/hooks/useResetPageHelper";

import { PkiDocsUrls } from "../pki-docs-urls";
import { ConfigureProfilesModal } from "./components/ConfigureProfilesModal";
import { PkiApplicationModal } from "./components/PkiApplicationModal";

const APPLICATIONS_TABLE = "pkiApplicationsTable";

enum ApplicationListView {
  MyApplications = "my-applications",
  AllApplications = "all-applications"
}

export const ApplicationsPage = () => {
  const { currentProject } = useProject();
  const { user } = useUser();
  const initialSearch = useSearch({
    from: "/_authenticate/_inject-org-details/_org-layout/organizations/$orgId/cert-manager/_cert-manager-layout/applications/",
    select: (params) => params.search
  });
  const [page, setPage] = useState(1);
  const [perPage, setPerPage] = useState(() =>
    getUserTablePreference(APPLICATIONS_TABLE, PreferenceKey.PerPage, 20)
  );
  const [search, setSearch] = useState(initialSearch ?? "");
  const [listView, setListView] = useState(ApplicationListView.AllApplications);
  const [debouncedSearch] = useDebounce(search, 300);
  const [orderBy, setOrderBy] = useState(PkiApplicationOrderBy.CreatedAt);
  const [orderDirection, setOrderDirection] = useState(OrderByDirection.DESC);
  const offset = (page - 1) * perPage;
  const { data, isPending } = useListPkiApplications({
    limit: perPage,
    offset,
    search: debouncedSearch || undefined,
    orderBy,
    orderDirection,
    isMember: listView === ApplicationListView.MyApplications || undefined
  });
  const applications = data?.applications;
  const totalCount = data?.total ?? 0;

  useResetPageHelper({ totalCount, offset, setPage });

  const handlePerPageChange = (newPerPage: number) => {
    setPerPage(newPerPage);
    setUserTablePreference(APPLICATIONS_TABLE, PreferenceKey.PerPage, newPerPage);
  };

  const getSortDirection = (column: PkiApplicationOrderBy): TableSortDirection => {
    if (orderBy !== column) return "none";
    return orderDirection === OrderByDirection.ASC ? "ascending" : "descending";
  };

  const handleSortChange = (column: PkiApplicationOrderBy, direction: TableSortDirection) => {
    setOrderBy(column);
    setOrderDirection(direction === "descending" ? OrderByDirection.DESC : OrderByDirection.ASC);
    setPage(1);
  };

  const renderSortableHead = (column: PkiApplicationOrderBy, label: string, className: string) => (
    <TableHead
      className={className}
      sortDirection={getSortDirection(column)}
      onSortChange={(direction) => handleSortChange(column, direction)}
    >
      {label}
      <ChevronDownIcon
        className={twMerge(
          "size-3 transition-transform",
          getSortDirection(column) === "descending" && "rotate-180",
          orderBy !== column && "opacity-30"
        )}
      />
    </TableHead>
  );

  const { hasProjectRole } = useProjectPermission();
  const canCreateApplication = hasProjectRole("admin");
  const canConfigureProfiles = canCreateApplication;
  const navigate = useNavigate();
  const joinApplication = useAddPkiApplicationUserMembers();

  const handleJoinAsAdmin = (app: TPkiApplication) =>
    joinApplication.mutate(
      { applicationId: app.id, userIds: [user.id], role: "admin" },
      {
        onSuccess: () => {
          createNotification({ type: "success", text: `Joined ${app.name} as Admin` });
          navigate({
            to: "/organizations/$orgId/cert-manager/applications/$applicationName",
            params: { orgId: currentProject.orgId, applicationName: app.name }
          });
        }
      }
    );
  const [configureProfilesApp, setConfigureProfilesApp] = useState<TPkiApplication | null>(null);

  const { popUp, handlePopUpOpen, handlePopUpToggle } = usePopUp(["application"] as const);

  const renderApplications = () => {
    if (isPending) {
      return <PageLoader />;
    }
    if (!applications || applications.length === 0) {
      const isMyView = listView === ApplicationListView.MyApplications;
      let emptyTitle = "No existing applications";
      let emptyDescription = "Create an application to issue certificates for a workload";
      if (debouncedSearch) {
        emptyTitle = "No applications match search";
        emptyDescription = "Try adjusting your search";
      } else if (isMyView) {
        emptyTitle = "You are not a member of any application";
        emptyDescription = "Join one from All Applications or create a new one";
      }
      return (
        <Empty className="border">
          <EmptyHeader>
            <EmptyTitle>{emptyTitle}</EmptyTitle>
            <EmptyDescription>{emptyDescription}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      );
    }
    return (
      <Table>
        <TableHeader>
          <TableRow>
            {renderSortableHead(PkiApplicationOrderBy.Name, "Name", "w-full")}
            {renderSortableHead(
              PkiApplicationOrderBy.ProfileCount,
              "Profiles",
              "whitespace-nowrap"
            )}
            {renderSortableHead(PkiApplicationOrderBy.MemberCount, "Members", "whitespace-nowrap")}
            {renderSortableHead(
              PkiApplicationOrderBy.CertificateCount,
              "Certificates",
              "whitespace-nowrap"
            )}
            {renderSortableHead(PkiApplicationOrderBy.CreatedAt, "Created", "whitespace-nowrap")}
            {canCreateApplication ? <TableHead className="w-0">Status</TableHead> : null}
            <TableHead className="w-5" />
          </TableRow>
        </TableHeader>
        <TableBody>
          {applications.map((app) => (
            <TableRow key={app.id} linked={app.isMember}>
              <TableCell className="w-full">
                <div className="flex items-center gap-x-2 font-mono">
                  <ResourceIcon className="size-4 shrink-0 text-project" />
                  <RowLink
                    disabled={!app.isMember}
                    {...getInstancePinningLink(
                      currentProject.orgId,
                      currentProject,
                      `applications/${app.name}`
                    )!}
                  >
                    {app.name}
                  </RowLink>
                  {app.description?.length ? (
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <InfoIcon className="size-3.5 shrink-0 text-accent" />
                      </TooltipTrigger>
                      <TooltipContent side="right" className="max-w-xs">
                        {app.description}
                      </TooltipContent>
                    </Tooltip>
                  ) : null}
                </div>
              </TableCell>
              <TableCell className="whitespace-nowrap">{app.profileCount}</TableCell>
              <TableCell className="whitespace-nowrap">{app.memberCount}</TableCell>
              <TableCell className="whitespace-nowrap">{app.certificateCount}</TableCell>
              <TableCell className="whitespace-nowrap text-accent">
                {new Date(app.createdAt).toLocaleDateString()}
              </TableCell>
              {canCreateApplication ? (
                <TableCell data-row-interactive className="w-0 text-right whitespace-nowrap">
                  {app.isMember ? (
                    <Badge variant="info">
                      <CheckIcon />
                      Joined
                    </Badge>
                  ) : (
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => handleJoinAsAdmin(app)}
                      isDisabled={
                        joinApplication.isPending &&
                        joinApplication.variables?.applicationId === app.id
                      }
                    >
                      Join as Admin
                    </Button>
                  )}
                </TableCell>
              ) : null}
              <TableCell>
                {canConfigureProfiles ? (
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <IconButton variant="ghost" size="xs" onClick={(e) => e.stopPropagation()}>
                        <MoreHorizontalIcon />
                      </IconButton>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent className="min-w-40" align="end" sideOffset={2}>
                      <DropdownMenuItem
                        onClick={(e) => {
                          e.stopPropagation();
                          setConfigureProfilesApp(app);
                        }}
                      >
                        <SlidersHorizontalIcon />
                        Configure Profiles
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                ) : null}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    );
  };

  return (
    <>
      <PageTitle title="Applications" />
      <div className="h-full bg-page">
        <div className="mx-auto flex flex-col text-foreground-inverse">
          <div className="mx-auto mb-6 flex w-full max-w-8xl flex-col">
            <PageHeader
              scope={ProjectType.CertificateManager}
              icon={ResourceIcon}
              title="Applications"
              description="Issue certificates and manage lifecycle automation for your services."
            />

            <Card>
              <CardHeader className="gap-x-6">
                <CardTitle>
                  Applications
                  <DocumentationLinkBadge href={PkiDocsUrls.applications.overview} />
                </CardTitle>
                <CardDescription>
                  Each Application represents a service or workload that issues and manages its own
                  certificates.
                </CardDescription>
                {canCreateApplication ? (
                  <CardAction className="@xs:self-center">
                    <Button variant="project" onClick={() => handlePopUpOpen("application")}>
                      <PlusIcon />
                      Create Application
                    </Button>
                  </CardAction>
                ) : null}
              </CardHeader>
              <CardContent>
                <div className="mb-4 flex items-center gap-2">
                  <InputGroup className="flex-1">
                    <InputGroupAddon>
                      <SearchIcon />
                    </InputGroupAddon>
                    <InputGroupInput
                      value={search}
                      onChange={(e) => {
                        setSearch(e.target.value);
                        setPage(1);
                      }}
                      placeholder="Search applications..."
                      aria-label="Search applications"
                      maxLength={255}
                    />
                  </InputGroup>
                  {canCreateApplication ? (
                    <Tabs
                      value={listView}
                      onValueChange={(value) => {
                        setListView(value as ApplicationListView);
                        setPage(1);
                      }}
                    >
                      <TabsList variant="filled" aria-label="Application list views">
                        <TabsTrigger value={ApplicationListView.MyApplications}>
                          My Applications
                        </TabsTrigger>
                        <TabsTrigger value={ApplicationListView.AllApplications}>
                          All Applications
                        </TabsTrigger>
                      </TabsList>
                    </Tabs>
                  ) : null}
                </div>
                {renderApplications()}
                {totalCount > 0 ? (
                  <Pagination
                    count={totalCount}
                    page={page}
                    perPage={perPage}
                    onChangePage={setPage}
                    onChangePerPage={handlePerPageChange}
                  />
                ) : null}
              </CardContent>
            </Card>
          </div>
        </div>
      </div>

      <PkiApplicationModal popUp={popUp} handlePopUpToggle={handlePopUpToggle} />

      <ConfigureProfilesModal
        application={configureProfilesApp}
        isOpen={Boolean(configureProfilesApp)}
        onOpenChange={(open) => {
          if (!open) setConfigureProfilesApp(null);
        }}
      />
    </>
  );
};
