import { useState } from "react";
import { formatDistanceToNow } from "date-fns";
import { RotateCw, Search } from "lucide-react";

import {
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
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
import { TemplateV2SyncStatus } from "@app/helpers/projectTemplateV2";
import { TProjectTemplateV2LinkedProject } from "@app/hooks/api/projectTemplatesV2";

import { TemplateV2SyncStatusBadge } from "./TemplateV2SyncStatusBadge";

export type TTemplateV2LinkedProjectRow = TProjectTemplateV2LinkedProject & {
  syncStatus: TemplateV2SyncStatus;
};

export const isRetryableSyncStatus = (status: TemplateV2SyncStatus) =>
  status === TemplateV2SyncStatus.Failed || status === TemplateV2SyncStatus.Behind;

type RetryButtonProps = {
  project: TTemplateV2LinkedProjectRow;
  isPending: boolean;
  disabledReason?: string;
  onRetry: (projectId: string) => void;
};

export const TemplateV2RetryButton = ({
  project,
  isPending,
  disabledReason,
  onRetry
}: RetryButtonProps) => {
  const button = (
    <Button
      variant="outline"
      size="xs"
      isPending={isPending}
      isDisabled={Boolean(disabledReason)}
      onClick={() => onRetry(project.projectId)}
    >
      <RotateCw />
      Retry
    </Button>
  );
  if (!disabledReason) return button;

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span>{button}</span>
      </TooltipTrigger>
      <TooltipContent>{disabledReason}</TooltipContent>
    </Tooltip>
  );
};

const describeDetail = (project: TTemplateV2LinkedProjectRow, revision: number) => {
  if (project.syncStatus === TemplateV2SyncStatus.Failed) return project.lastError ?? "";
  if (project.syncStatus === TemplateV2SyncStatus.Behind)
    return project.appliedRevision
      ? `Applied revision ${project.appliedRevision} of ${revision}`
      : "Not applied yet";
  return "";
};

const skeletonRowIds = ["linked-project-skeleton-1", "linked-project-skeleton-2"];
const tableColumnKeys = ["project", "status", "detail", "applied", "actions"];

type Props = {
  projects: TTemplateV2LinkedProjectRow[];
  revision: number;
  isLoading: boolean;
  // Set when the list couldn't be loaded, so it isn't mistaken for a template with no projects.
  hasLoadError: boolean;
  onReload: () => void;
  retryingProjectId?: string;
  retryDisabledReason?: string;
  canRetry: boolean;
  onRetry: (projectId: string) => void;
};

export const TemplateV2LinkedProjects = ({
  projects,
  revision,
  isLoading,
  hasLoadError,
  onReload,
  retryingProjectId,
  retryDisabledReason,
  canRetry,
  onRetry
}: Props) => {
  const [search, setSearch] = useState("");
  const term = search.trim().toLowerCase();
  const filtered = term
    ? projects.filter(
        (project) =>
          project.projectName.toLowerCase().includes(term) ||
          project.projectSlug.toLowerCase().includes(term)
      )
    : projects;

  return (
    <Card>
      <CardHeader>
        <CardTitle>Linked Projects</CardTitle>
        <CardDescription>
          Projects created from this template, with the result of each one&apos;s latest apply.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <InputGroup className="mb-4">
          <InputGroupAddon>
            <Search className="size-4" />
          </InputGroupAddon>
          <InputGroupInput
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search projects..."
          />
        </InputGroup>
        {hasLoadError && (
          <Empty className="border border-dashed">
            <EmptyHeader>
              <EmptyTitle>Couldn&apos;t load the linked projects</EmptyTitle>
              <EmptyDescription>Try again in a moment.</EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <Button variant="outline" onClick={onReload}>
                <RotateCw className="size-4" />
                Try Again
              </Button>
            </EmptyContent>
          </Empty>
        )}
        {!hasLoadError &&
          (!isLoading && filtered.length === 0 ? (
            <Empty className="border border-dashed">
              <EmptyHeader>
                <EmptyTitle>
                  {term
                    ? "No linked projects match search"
                    : "No projects have been created from this template yet"}
                </EmptyTitle>
              </EmptyHeader>
            </Empty>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Project</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Detail</TableHead>
                  <TableHead>Last Applied</TableHead>
                  <TableHead />
                </TableRow>
              </TableHeader>
              <TableBody>
                {isLoading &&
                  skeletonRowIds.map((rowId) => (
                    <TableRow key={rowId}>
                      {tableColumnKeys.map((columnKey) => (
                        <TableCell key={`${rowId}-${columnKey}`}>
                          <Skeleton className="h-5 w-full" />
                        </TableCell>
                      ))}
                    </TableRow>
                  ))}
                {filtered.map((project) => {
                  const isApplied =
                    project.syncStatus === TemplateV2SyncStatus.UpToDate ||
                    project.syncStatus === TemplateV2SyncStatus.Behind;
                  return (
                    <TableRow key={project.projectId}>
                      <TableCell className="max-w-0 truncate">{project.projectName}</TableCell>
                      <TableCell>
                        <TemplateV2SyncStatusBadge status={project.syncStatus} />
                      </TableCell>
                      <TableCell className="max-w-0 text-muted">
                        <span className="line-clamp-2 break-words">
                          {describeDetail(project, revision)}
                        </span>
                      </TableCell>
                      <TableCell className="text-muted">
                        {isApplied
                          ? formatDistanceToNow(new Date(project.updatedAt), { addSuffix: true })
                          : "-"}
                      </TableCell>
                      <TableCell className="w-5">
                        {canRetry && isRetryableSyncStatus(project.syncStatus) && (
                          <TemplateV2RetryButton
                            project={project}
                            isPending={retryingProjectId === project.projectId}
                            disabledReason={retryDisabledReason}
                            onRetry={onRetry}
                          />
                        )}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          ))}
      </CardContent>
    </Card>
  );
};
