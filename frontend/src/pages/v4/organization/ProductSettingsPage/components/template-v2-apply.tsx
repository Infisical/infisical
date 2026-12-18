import { useState } from "react";
import { Alert } from "@infisical/cipher/ui/alert";
import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import { DataTable, type DataTableColumn } from "@infisical/cipher/ui/data-table";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@infisical/cipher/ui/dialog";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Inline, Stack } from "@infisical/cipher/ui/layout";
import { NoResultsState } from "@infisical/cipher/ui/no-results";
import { Skeleton } from "@infisical/cipher/ui/skeleton";
import { Text } from "@infisical/cipher/ui/text";

import {
  isTemplateV2ConflictError,
  TemplateV2SyncStatus,
  templateV2SyncStatus,
  TTemplateV2ApplyWatch
} from "@app/helpers/projectTemplateV2";
import type {
  TProjectTemplateV2,
  TProjectTemplateV2ApplyChanges,
  TProjectTemplateV2ApplyPreviewProject,
  TProjectTemplateV2LinkedProject,
  TProjectTemplateV2SyncSummary
} from "@app/hooks/api/projectTemplatesV2";

import { formatDate } from "../../../access/roles";
import { failed } from "../../../access/toast";
import { ListToolbar, usePagedList } from "../../../access/ui";
import { useV4Adapter } from "../../../data/adapters";

import styles from "./product-settings.module.css";

const plural = (count: number, one: string, many = `${one}s`) =>
  `${count} ${count === 1 ? one : many}`;

export const SyncSummaryBadges = ({
  summary,
  linkedProjectCount
}: {
  summary: TProjectTemplateV2SyncSummary;
  linkedProjectCount: number;
}) => {
  if (!linkedProjectCount) return <span className={styles.muted}>-</span>;
  const badges = [
    summary.applying > 0 && (
      <Badge key="applying" tone="info" icon="sync">
        {`${summary.applying} applying`}
      </Badge>
    ),
    summary.failed > 0 && (
      <Badge key="failed" tone="bad" icon="alert">
        {`${summary.failed} failed`}
      </Badge>
    ),
    summary.behind > 0 && (
      <Badge key="behind" tone="warn">
        {`${summary.behind} behind`}
      </Badge>
    )
  ].filter(Boolean);
  if (!badges.length)
    return (
      <Badge tone="ok" icon="check">
        Up to date
      </Badge>
    );
  return (
    <Inline gap={4} wrap={false}>
      {badges}
    </Inline>
  );
};

const STATUS_LABEL: Record<TemplateV2SyncStatus, string> = {
  [TemplateV2SyncStatus.UpToDate]: "Up to date",
  [TemplateV2SyncStatus.Behind]: "Behind",
  [TemplateV2SyncStatus.Applying]: "Applying",
  [TemplateV2SyncStatus.Failed]: "Failed"
};

const SyncStatusBadge = ({ status }: { status: TemplateV2SyncStatus }) => {
  if (status === TemplateV2SyncStatus.UpToDate)
    return (
      <Badge tone="ok" icon="check">
        Up to date
      </Badge>
    );
  if (status === TemplateV2SyncStatus.Applying)
    return (
      <Badge tone="info" icon="sync">
        Applying
      </Badge>
    );
  if (status === TemplateV2SyncStatus.Failed)
    return (
      <Badge tone="bad" icon="alert">
        Failed
      </Badge>
    );
  return <Badge tone="warn">Behind</Badge>;
};

const statusDetail = (
  project: TProjectTemplateV2LinkedProject,
  status: TemplateV2SyncStatus,
  revision: number
) => {
  if (status === TemplateV2SyncStatus.Applying) return "Applying the latest template";
  if (status === TemplateV2SyncStatus.Failed)
    return project.lastError ?? "The last apply didn't finish";
  if (status === TemplateV2SyncStatus.Behind)
    return project.appliedRevision
      ? `On revision ${project.appliedRevision} of ${revision}`
      : "Never applied";
  return "Matches the template";
};

export type RetryControl = {
  disabledReason?: string;
  pendingProjectId?: string;
  onRetry: (project: TProjectTemplateV2LinkedProject) => void;
};

type StatusRow = TProjectTemplateV2LinkedProject & { syncStatus: TemplateV2SyncStatus };

const STATUS_ORDER: TemplateV2SyncStatus[] = [
  TemplateV2SyncStatus.Failed,
  TemplateV2SyncStatus.Applying,
  TemplateV2SyncStatus.Behind,
  TemplateV2SyncStatus.UpToDate
];

export const withSyncStatus = (
  projects: TProjectTemplateV2LinkedProject[],
  revision: number,
  applyWatch: TTemplateV2ApplyWatch
): StatusRow[] =>
  projects.map((project) => ({
    ...project,
    syncStatus: templateV2SyncStatus(project, revision, applyWatch)
  }));

export const TemplateV2LinkedProjectsTable = ({
  rows,
  loading,
  onReload,
  revision,
  retry
}: {
  rows: StatusRow[];
  loading: boolean;
  // Set when the list couldn't be loaded, so it isn't mistaken for a template with no projects.
  onReload?: () => void;
  revision: number;
  retry: RetryControl;
}) => {
  const list = usePagedList<StatusRow>({
    table: "projectTemplateV2LinkedProjectsTable",
    rows,
    initialSort: { columnId: "status", direction: "asc" },
    matches: (row, needle) =>
      row.projectName.toLowerCase().includes(needle) ||
      row.projectSlug.toLowerCase().includes(needle),
    compare: (a, b, column) => {
      if (column === "status")
        return STATUS_ORDER.indexOf(a.syncStatus) - STATUS_ORDER.indexOf(b.syncStatus);
      return a.projectName.localeCompare(b.projectName);
    }
  });

  const columns: DataTableColumn<StatusRow>[] = [
    {
      id: "project",
      header: "Project",
      primary: true,
      grow: true,
      sortable: true,
      minWidth: 200,
      text: (row) => row.projectName
    },
    {
      id: "status",
      header: "Status",
      width: 140,
      sortable: true,
      text: (row) => STATUS_LABEL[row.syncStatus],
      render: (row) => <SyncStatusBadge status={row.syncStatus} />
    },
    {
      id: "detail",
      header: "Detail",
      grow: true,
      minWidth: 220,
      text: (row) => statusDetail(row, row.syncStatus, revision)
    },
    {
      id: "applied",
      header: "Last applied",
      width: 140,
      text: (row) => (row.appliedRevision ? formatDate(row.updatedAt) : "Never"),
      render: (row) =>
        row.appliedRevision ? (
          formatDate(row.updatedAt)
        ) : (
          <span className={styles.muted}>Never</span>
        )
    },
    {
      id: "retry",
      header: "",
      width: 96,
      render: (row) =>
        row.syncStatus === TemplateV2SyncStatus.Failed ||
        row.syncStatus === TemplateV2SyncStatus.Behind ? (
          <Button
            variant="outline"
            size="xs"
            icon="sync"
            loading={retry.pendingProjectId === row.projectId}
            disabledReason={retry.disabledReason}
            onClick={() => retry.onRetry(row)}
          >
            Retry
          </Button>
        ) : null
    }
  ];

  return (
    <Stack gap={12}>
      <Inline gap={8}>
        <ListToolbar search={list.search} onSearch={list.setSearch} placeholder="Search projects" />
      </Inline>
      {onReload && (
        <Alert
          tone="bad"
          title="Couldn't load the linked projects"
          actions={
            <Button variant="outline" size="sm" onClick={onReload}>
              Retry
            </Button>
          }
        />
      )}
      {!onReload && (loading || list.filtered.length > 0) && (
        <DataTable
          label="Linked projects"
          rows={list.pageRows}
          columns={columns}
          loading={loading}
          loadingRows={3}
          sort={list.sort}
          onSortChange={list.setSort}
          getRowId={(row) => row.projectId}
          rowLabel={(row) => row.projectName}
          pagination={loading ? undefined : list.pagination}
        />
      )}
      {!onReload &&
        !loading &&
        list.filtered.length === 0 &&
        ((rows.length > 0 && <NoResultsState onClear={() => list.setSearch("")} />) || (
          <EmptyState
            size="sm"
            icon="layout-grid"
            title="No linked projects"
            description="Projects created from this template show up here."
          />
        ))}
    </Stack>
  );
};

export const TemplateV2FailuresPanel = ({
  rows,
  retry
}: {
  rows: StatusRow[];
  retry: RetryControl;
}) => {
  const failures = rows.filter((row) => row.syncStatus === TemplateV2SyncStatus.Failed);
  if (!failures.length) return null;
  return (
    <Alert tone="bad" title={`${plural(failures.length, "project")} failed to apply`}>
      <ul className={styles.applyList}>
        {failures.map((row) => (
          <li key={row.projectId} className={styles.applyRow}>
            <div className={styles.grow}>
              <strong>{row.projectName}</strong>
              <Text muted className="break-words">
                {row.lastError ?? "The last apply didn't finish."}
              </Text>
            </div>
            <Button
              variant="outline"
              size="xs"
              icon="sync"
              loading={retry.pendingProjectId === row.projectId}
              disabledReason={retry.disabledReason}
              onClick={() => retry.onRetry(row)}
            >
              Retry
            </Button>
          </li>
        ))}
      </ul>
    </Alert>
  );
};

const changePhrases = ({
  environments,
  roles,
  members,
  unlinked
}: TProjectTemplateV2ApplyChanges) =>
  [
    environments.created && `adds ${plural(environments.created, "environment")}`,
    environments.updated && `renames ${plural(environments.updated, "environment")}`,
    environments.adopted &&
      `takes over ${plural(environments.adopted, "existing environment")} with the same slug`,
    environments.reordered && "reorders environments",
    roles.created && `adds ${plural(roles.created, "role")}`,
    roles.updated && `updates ${plural(roles.updated, "role")}`,
    roles.adopted && `takes over ${plural(roles.adopted, "existing role")} with the same slug`,
    members.added && `adds ${plural(members.added, "member")}`,
    members.updated && `changes the roles of ${plural(members.updated, "member")}`,
    members.adopted && `takes over ${plural(members.adopted, "existing member")}`,
    unlinked && `stops managing ${plural(unlinked, "item")} removed from the template`
  ].filter((phrase): phrase is string => Boolean(phrase));

const sentence = (phrases: string[]) => {
  const text = phrases.join(", ");
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;
};

const PreviewRow = ({ project }: { project: TProjectTemplateV2ApplyPreviewProject }) => {
  const phrases = changePhrases(project.changes);
  return (
    <li className={styles.applyRow}>
      <div className={styles.grow}>
        <Inline gap={8}>
          <strong>{project.projectName}</strong>
          {project.problems.length > 0 && (
            <Badge tone="bad" icon="alert">
              Will fail
            </Badge>
          )}
        </Inline>
        {project.problems.map((problem) => (
          <Text key={problem} className="break-words">
            {problem}
          </Text>
        ))}
        {phrases.length > 0 && <Text muted>{sentence(phrases)}</Text>}
        {!phrases.length && !project.problems.length && <Text muted>No changes.</Text>}
        {project.warnings.map((warning) => (
          <Text key={warning} muted className="break-words">
            {warning}
          </Text>
        ))}
      </div>
    </li>
  );
};

export const TemplateV2ReviewApplyDialog = ({
  template,
  onOpenChange,
  captureApplyWatch,
  onApplied,
  onReload
}: {
  template: TProjectTemplateV2;
  onOpenChange: (open: boolean) => void;
  // Called before the request, which refreshes the linked projects; onApplied gets what it captured.
  captureApplyWatch: () => TTemplateV2ApplyWatch;
  onApplied: (applyWatch: TTemplateV2ApplyWatch) => void;
  onReload: () => Promise<void>;
}) => {
  const productSettings = useV4Adapter("productSettings");
  const apply = productSettings.useApplyProjectTemplateV2();
  const [conflict, setConflict] = useState(false);
  const [reloading, setReloading] = useState(false);
  const {
    data: preview,
    isPending,
    error: previewError
  } = productSettings.useProjectTemplateV2ApplyPreview(
    { templateId: template.id, revision: template.revision },
    { enabled: !conflict }
  );
  const isConflict = conflict || isTemplateV2ConflictError(previewError);
  const projects = preview?.projects ?? [];
  // A project with nothing to change still gets its own row when it has problems or warnings to show.
  const hasDetails = (project: TProjectTemplateV2ApplyPreviewProject) =>
    project.hasChanges || project.problems.length > 0 || project.warnings.length > 0;
  const changing = projects.filter(hasDetails);
  const unchanged = projects.filter((project) => !hasDetails(project));
  const failing = projects.filter((project) => project.problems.length > 0).length;

  const submit = async () => {
    const applyWatch = captureApplyWatch();
    try {
      await apply.mutateAsync({ templateId: template.id, revision: template.revision });
      onApplied(applyWatch);
      onOpenChange(false);
    } catch (error) {
      if (isTemplateV2ConflictError(error)) {
        setConflict(true);
        return;
      }
      failed("Couldn't start applying the template", error);
    }
  };

  const reload = async () => {
    setReloading(true);
    try {
      await onReload();
      onOpenChange(false);
    } finally {
      setReloading(false);
    }
  };

  let body;
  if (isConflict)
    body = (
      <Alert
        tone="warn"
        title="This template changed"
        actions={
          <Button variant="outline" size="xs" icon="sync" loading={reloading} onClick={reload}>
            Reload
          </Button>
        }
      >
        {`Project template "${template.name}" was changed after you opened this review. Reload it, review the changes, then apply again.`}
      </Alert>
    );
  else if (previewError)
    body = (
      <Alert tone="danger" title="Couldn't load the review">
        Close this and try again. Nothing has been applied.
      </Alert>
    );
  else if (isPending) body = <Skeleton lines={4} />;
  else if (!projects.length)
    body = (
      <Text muted>No projects are linked to this template yet, so there is nothing to apply.</Text>
    );
  else
    body = (
      <Stack gap={16}>
        {failing > 0 && (
          <Alert tone="warn" title={`${plural(failing, "project")} will fail`}>
            They stay as they are. Fix the problems listed below, then retry them.
          </Alert>
        )}
        {changing.length > 0 && (
          <ul className={styles.applyList}>
            {changing.map((project) => (
              <PreviewRow key={project.projectId} project={project} />
            ))}
          </ul>
        )}
        {unchanged.length > 0 && (
          <Text muted>
            {`No changes in ${unchanged.map((project) => project.projectName).join(", ")}.`}
          </Text>
        )}
      </Stack>
    );

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent pending={apply.isPending} size="lg">
        <DialogHeader>
          <DialogTitle>Review and apply</DialogTitle>
          <DialogDescription>
            {`Brings every project linked to "${template.name}" up to revision ${template.revision}. Items you removed from the template stay in the projects, and removing a user from the template doesn't revoke their project access.`}
          </DialogDescription>
        </DialogHeader>
        <DialogBody>{body}</DialogBody>
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            variant="primary"
            icon="check"
            loading={apply.isPending}
            disabledReason={
              (isConflict && "Reload the template first") ||
              (previewError && "Couldn't load the review") ||
              (isPending && "Loading what will change") ||
              (!projects.length && "No linked projects") ||
              undefined
            }
            onClick={submit}
          >
            Apply to all linked projects
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
