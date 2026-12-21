import { Alert } from "@infisical/cipher/ui/alert";
import { Badge, type BadgeTone } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import { DataTable, type DataTableColumn } from "@infisical/cipher/ui/data-table";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Inline, Stack } from "@infisical/cipher/ui/layout";
import { PageHeader } from "@infisical/cipher/ui/page-header";
import { SettingsCard } from "@infisical/cipher/ui/settings-card";

import {
  ProjectTemplateV2LinkStatus,
  type TProjectTemplateV2,
  type TProjectTemplateV2ApplyOperation,
  type TProjectTemplateV2ApplySection,
  type TProjectTemplateV2LinkedProject
} from "@app/hooks/api/projectTemplatesV2";

import { formatDate } from "../../../access/roles";
import { failed, saved } from "../../../access/toast";
import { useV4Adapter } from "../../../data/adapters";
import { useGo } from "../../../links";
import { PageLoader } from "../../../shell/project-gate";

import styles from "./product-settings.module.css";

const plural = (count: number, one: string, many = `${one}s`) =>
  `${count} ${count === 1 ? one : many}`;

const SKIPPED_DETAIL =
  "The template was saved again before the apply reached this project. Apply the new changes to update it.";

const SECTION_LABELS: Record<TProjectTemplateV2ApplySection, string> = {
  environments: "Environments",
  roles: "Roles",
  users: "Users",
  groups: "Groups",
  identities: "Machine identities"
};

const ACTION_LABELS: Record<TProjectTemplateV2ApplyOperation["action"], string> = {
  create: "Added",
  update: "Updated",
  manage: "Taken over from the project",
  unlink: "No longer managed, projects keep it"
};

// How long after a run starts a project it hasn't reached yet still counts as applying.
const APPLY_QUEUE_WINDOW_MS = 5 * 60 * 1000;

// Pending, or not reached yet by the template's latest run: the run queues projects in the background, so for a few
// seconds after it starts a project still shows its previous apply.
export const isTemplateV2ProjectApplying = (
  project: TProjectTemplateV2LinkedProject,
  template: TProjectTemplateV2,
  now = Date.now()
) => {
  if (project.status === ProjectTemplateV2LinkStatus.Pending) return true;
  const { lastAppliedAt, lastAppliedRevision } = template;
  if (!lastAppliedAt || lastAppliedRevision !== template.revision) return false;
  if (project.status !== ProjectTemplateV2LinkStatus.Applied) return false;
  if (project.appliedRevision === lastAppliedRevision) return false;
  const startedAt = new Date(lastAppliedAt).getTime();
  return (
    new Date(project.appliedAt).getTime() < startedAt && now - startedAt < APPLY_QUEUE_WINDOW_MS
  );
};

// Up to date means the project has the template's current revision, not just that its last apply worked.
const projectStatus = (
  project: TProjectTemplateV2LinkedProject,
  template: TProjectTemplateV2
): { label: string; tone: BadgeTone; detail?: string } => {
  const { revision } = template;
  if (isTemplateV2ProjectApplying(project, template)) return { label: "Applying", tone: "info" };
  if (project.status === ProjectTemplateV2LinkStatus.Failed)
    return { label: "Failed", tone: "bad", detail: project.lastError ?? undefined };
  if (project.status === ProjectTemplateV2LinkStatus.Skipped)
    return { label: "Skipped", tone: "warn", detail: SKIPPED_DETAIL };
  if (project.appliedRevision !== revision) return { label: "Behind", tone: "warn" };
  return { label: "Up to date", tone: "ok" };
};

export const isTemplateV2Behind = (
  template: TProjectTemplateV2,
  projects: TProjectTemplateV2LinkedProject[]
) => projects.some((project) => project.appliedRevision !== template.revision);

// What the template page shows about applying: saved changes waiting, an apply still running, and the projects the
// last apply didn't reach.
export const TemplateV2ApplyAlerts = ({
  template,
  projects,
  hasUnsavedChanges,
  applyDisabledReason,
  onReview
}: {
  template: TProjectTemplateV2;
  projects: TProjectTemplateV2LinkedProject[];
  hasUnsavedChanges: boolean;
  applyDisabledReason?: string;
  onReview: () => void;
}) => {
  const pending = projects.filter((project) => isTemplateV2ProjectApplying(project, template));
  const unreached = projects.filter(
    (project) =>
      project.status === ProjectTemplateV2LinkStatus.Failed ||
      project.status === ProjectTemplateV2LinkStatus.Skipped
  );
  const isBehind = !pending.length && isTemplateV2Behind(template, projects);
  const reviewButton = (label: string) => (
    <Button
      variant="accent"
      size="xs"
      disabledReason={
        applyDisabledReason ?? (hasUnsavedChanges ? "Save your changes first" : undefined)
      }
      onClick={onReview}
    >
      {label}
    </Button>
  );

  return (
    <>
      {pending.length > 0 && (
        <Alert tone="info" title={`Applying changes to ${plural(pending.length, "project")}`}>
          Each project is updated on its own. Statuses below update as they finish.
        </Alert>
      )}
      {unreached.length > 0 && !pending.length && (
        <Alert
          tone="bad"
          title={`The last apply didn't reach ${plural(unreached.length, "project")}`}
          actions={reviewButton("Review and retry")}
        >
          <Stack gap={4}>
            <span>Those projects were left as they were. Fix the cause, then apply again.</span>
            {unreached.map((project) => (
              <span key={project.projectId}>
                <strong>{project.projectName}</strong>
                {`: ${project.status === ProjectTemplateV2LinkStatus.Skipped ? SKIPPED_DETAIL : (project.lastError ?? "Unknown error")}`}
              </span>
            ))}
          </Stack>
        </Alert>
      )}
      {isBehind && !unreached.length && (
        <Alert
          tone="info"
          title="Saved changes not applied yet"
          actions={reviewButton("Review and apply")}
        >
          Linked projects keep their current setup, still read-only, until you apply. Applying
          always reaches every linked project.
        </Alert>
      )}
    </>
  );
};

export const TemplateV2LinkedProjectsCard = ({
  template,
  projects,
  loading
}: {
  template: TProjectTemplateV2;
  projects: TProjectTemplateV2LinkedProject[];
  loading: boolean;
}) => {
  const columns: DataTableColumn<TProjectTemplateV2LinkedProject>[] = [
    {
      id: "project",
      header: "Project",
      primary: true,
      grow: true,
      minWidth: 200,
      text: (project) => project.projectName
    },
    {
      id: "status",
      header: "Status",
      width: 140,
      text: (project) => projectStatus(project, template).label,
      render: (project) => {
        const { label, tone } = projectStatus(project, template);
        return (
          <Badge tone={tone} dot>
            {label}
          </Badge>
        );
      }
    },
    {
      id: "detail",
      header: "Detail",
      grow: true,
      minWidth: 200,
      text: (project) => projectStatus(project, template).detail ?? "",
      render: (project) => {
        const { detail } = projectStatus(project, template);
        return detail ? <span className={styles.muted}>{detail}</span> : null;
      }
    },
    {
      id: "applied",
      header: "Last applied",
      width: 140,
      text: (project) => formatDate(project.appliedAt)
    }
  ];

  return (
    <SettingsCard
      flush
      title="Linked projects"
      description={
        template.lastAppliedAt
          ? `Projects created from this template. Last applied ${formatDate(template.lastAppliedAt)}.`
          : "Projects created from this template. They get its saved changes when you apply them."
      }
    >
      {loading || projects.length > 0 ? (
        <DataTable
          label="Linked projects"
          rows={projects}
          columns={columns}
          loading={loading}
          loadingRows={2}
          getRowId={(project) => project.projectId}
          rowLabel={(project) => project.projectName}
        />
      ) : (
        <EmptyState
          size="sm"
          icon="layout-grid"
          title="No linked projects yet"
          description="Create a project from this template and it stays linked."
        />
      )}
    </SettingsCard>
  );
};

type TChangeRow = TProjectTemplateV2ApplyOperation & { key: string; projectCount: number };

// The same change in several projects is listed once, with how many projects get it.
const groupChanges = (operations: TProjectTemplateV2ApplyOperation[]) => {
  const rows = new Map<string, TChangeRow>();
  operations.forEach((operation) => {
    const key = `${operation.section}:${operation.action}:${operation.name}`;
    const row = rows.get(key);
    rows.set(key, { ...operation, key, projectCount: (row?.projectCount ?? 0) + 1 });
  });
  return (Object.keys(SECTION_LABELS) as TProjectTemplateV2ApplySection[]).flatMap((section) => {
    const items = [...rows.values()].filter((row) => row.section === section);
    return items.length ? [{ section, items }] : [];
  });
};

export const TemplateV2ReviewApply = ({
  template,
  backHref,
  canApply,
  applyDisabledReason,
  onApplied
}: {
  template: TProjectTemplateV2;
  backHref: string;
  canApply: boolean;
  applyDisabledReason?: string;
  onApplied: () => void;
}) => {
  const go = useGo();
  const productSettings = useV4Adapter("productSettings");
  const { data: preview, isPending } = productSettings.useProjectTemplateV2ApplyPreview(
    template.id,
    template.revision
  );
  const apply = productSettings.useApplyProjectTemplateV2();

  if (isPending || !preview) return <PageLoader label="Reviewing changes" />;

  const blocked = preview.projects.filter((project) => project.error);
  const ready = preview.projects.filter((project) => !project.error);
  const changing = ready.filter((project) => project.operations.length);
  const changeGroups = groupChanges(ready.flatMap((project) => project.operations));

  const submit = async () => {
    try {
      const run = await apply.mutateAsync({ templateId: template.id, revision: template.revision });
      saved(`Applying "${template.name}" to ${plural(run.projectCount, "project")}`);
      onApplied();
    } catch (error) {
      failed("Couldn't apply the project template", error);
    }
  };

  return (
    <Stack gap={24}>
      <PageHeader
        breadcrumb={[{ label: template.name, link: go.link(backHref) }]}
        title="Review and apply"
        description="Every linked project gets the saved changes. Each project applies fully or not at all, on its own."
      />
      {blocked.map((project) => (
        <Alert key={project.projectId} tone="bad" title={`Can't apply to ${project.projectName}`}>
          {`${project.error} The project is left as it is, and the other projects still get the changes.`}
        </Alert>
      ))}
      <SettingsCard
        title="Changes"
        description={
          changing.length
            ? `What ${plural(changing.length, "linked project")} ${changing.length === 1 ? "gets" : "get"}.`
            : "Every linked project already matches the template."
        }
      >
        {changeGroups.length ? (
          <Stack gap={16}>
            {changeGroups.map(({ section, items }) => (
              <Stack key={section} gap={8}>
                <strong>{SECTION_LABELS[section]}</strong>
                {items.map((item) => (
                  <Inline key={item.key} gap={8}>
                    <span>{item.name}</span>
                    <Badge tone="soft">{ACTION_LABELS[item.action]}</Badge>
                    {preview.projects.length > 1 && (
                      <span className={styles.muted}>{plural(item.projectCount, "project")}</span>
                    )}
                  </Inline>
                ))}
              </Stack>
            ))}
          </Stack>
        ) : (
          <span className={styles.muted}>Nothing to change.</span>
        )}
      </SettingsCard>
      <Inline gap={8} justify="end">
        <span className={styles.muted} aria-live="polite">
          {blocked.length
            ? `${plural(ready.length, "project")} will be updated. ${plural(blocked.length, "project")} can't be and ${blocked.length === 1 ? "stays" : "stay"} as ${blocked.length === 1 ? "it is" : "they are"}.`
            : `${plural(ready.length, "project")} will be updated.`}
        </span>
        <Button variant="outline" asChild>
          <a href={backHref}>Cancel</a>
        </Button>
        <Button
          variant="accent"
          loading={apply.isPending}
          disabledReason={
            applyDisabledReason ||
            (!canApply && "You don't have permission to apply this template") ||
            (!preview.projects.length && "No linked projects to apply to") ||
            (!ready.length && "Fix the projects above first: none of them can be updated") ||
            undefined
          }
          onClick={submit}
        >
          {`Apply to ${plural(ready.length, "project")}`}
        </Button>
      </Inline>
    </Stack>
  );
};
