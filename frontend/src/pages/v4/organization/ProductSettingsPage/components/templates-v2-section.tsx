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
import { Button } from "@infisical/cipher/ui/button";
import { DataTable, type DataTableColumn } from "@infisical/cipher/ui/data-table";
import { DropdownMenuItem, DropdownMenuSeparator } from "@infisical/cipher/ui/dropdown-menu";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Icon } from "@infisical/cipher/ui/icon";
import { Inline } from "@infisical/cipher/ui/layout";
import { NoResultsState } from "@infisical/cipher/ui/no-results";
import { RowLink } from "@infisical/cipher/ui/row-link";
import { SettingsCard } from "@infisical/cipher/ui/settings-card";

import { ProjectTemplatesUpgradeIntent } from "@app/components/license/UpgradeGate/capability-upgrade-intents";
import {
  OrgPermissionActions,
  OrgPermissionSubjects
} from "@app/context/OrgPermissionContext/types";
import type { ProjectType } from "@app/hooks/api/projects/types";
import type { TProjectTemplateV2Summary } from "@app/hooks/api/projectTemplatesV2";

import { useOrgId, useOrgPermission } from "../../../access/permissions";
import { formatDate } from "../../../access/roles";
import { duplicateNameMessage, failed, readableFailure, saved } from "../../../access/toast";
import { ListToolbar, RESTRICTED, usePagedList } from "../../../access/ui";
import { useV4Adapter } from "../../../data/adapters";
import { useUpgradeGate } from "../../../license";
import { useGo } from "../../../links";
import { SyncSummaryBadges } from "./template-v2-apply";
import { TemplateV2DetailsDialog } from "./template-v2-details-dialog";

import styles from "./product-settings.module.css";

export const ProjectTemplatesV2Section = ({
  projectType,
  templateHref
}: {
  projectType: ProjectType;
  templateHref: (templateId: string) => string;
}) => {
  const orgId = useOrgId();
  const go = useGo();
  const productSettings = useV4Adapter("productSettings");
  const { permission } = useOrgPermission();
  const { data: subscription } = productSettings.useSubscription(orgId);
  const licensed = Boolean(subscription?.projectTemplates);
  // Not gated on the plan: after a downgrade, saved templates stay listed so they can still be deleted.
  const { data, isPending } = productSettings.useProjectTemplatesV2({ type: projectType });
  const templates = data?.projectTemplates ?? [];
  const createTemplate = productSettings.useCreateProjectTemplateV2();
  const deleteTemplate = productSettings.useDeleteProjectTemplateV2();
  const { openUpgradeGate, upgradeGate } = useUpgradeGate();
  const [creating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState<TProjectTemplateV2Summary>();
  const [deletePending, setDeletePending] = useState(false);
  const canCreate = permission.can(
    OrgPermissionActions.Create,
    OrgPermissionSubjects.ProjectTemplates
  );
  const canDelete = permission.can(
    OrgPermissionActions.Delete,
    OrgPermissionSubjects.ProjectTemplates
  );
  const list = usePagedList<TProjectTemplateV2Summary>({
    table: "projectTemplatesV2Table",
    rows: templates,
    initialSort: { columnId: "name", direction: "asc" },
    matches: (template, needle) => template.name.toLowerCase().includes(needle),
    compare: (a, b, column) => {
      if (column === "linked") return a.linkedProjectCount - b.linkedProjectCount;
      return a.name.localeCompare(b.name);
    }
  });

  const columns: DataTableColumn<TProjectTemplateV2Summary>[] = [
    {
      id: "name",
      header: "Name",
      primary: true,
      grow: true,
      sortable: true,
      minWidth: 240,
      text: (template) => template.name,
      render: (template) => (
        <RowLink link={go.link(templateHref(template.id))}>{template.name}</RowLink>
      ),
      secondary: (template) => template.description || undefined
    },
    {
      id: "linked",
      header: "Linked projects",
      width: 140,
      sortable: true,
      render: (template) => <span className={styles.count}>{template.linkedProjectCount}</span>
    },
    {
      id: "sync",
      header: "Sync status",
      width: 200,
      render: (template) => (
        <SyncSummaryBadges
          summary={template.syncSummary}
          linkedProjectCount={template.linkedProjectCount}
        />
      )
    },
    {
      id: "applied",
      header: "Last applied",
      width: 140,
      text: (template) => (template.lastAppliedAt ? formatDate(template.lastAppliedAt) : "Never"),
      render: (template) =>
        template.lastAppliedAt ? (
          formatDate(template.lastAppliedAt)
        ) : (
          <span className={styles.muted}>Never</span>
        )
    }
  ];

  const add = () => {
    if (!licensed) {
      openUpgradeGate({
        intent: { ...ProjectTemplatesUpgradeIntent, isEnterpriseFeature: true },
        paywallKey: "organization.project-templates"
      });
      return;
    }
    setCreating(true);
  };

  // Closes only once the template is gone, so a failed delete can be retried from the same dialog.
  const remove = async (template: TProjectTemplateV2Summary) => {
    setDeletePending(true);
    try {
      await deleteTemplate.mutateAsync({ templateId: template.id });
      saved(`Project template "${template.name}" deleted`);
      setDeleting(undefined);
    } catch (error) {
      failed("Failed to delete project template", error);
    } finally {
      setDeletePending(false);
    }
  };

  const loading = isPending;
  return (
    <>
      <SettingsCard
        flush
        title="Project templates"
        description="Start new projects from a shared setup. Projects stay linked to their template, so changes reach them when you apply."
        action={
          <Inline gap={8} wrap={false}>
            <ListToolbar
              search={list.search}
              onSearch={list.setSearch}
              placeholder="Search templates"
            />
            <Button
              variant="accent"
              icon="plus"
              disabledReason={canCreate ? undefined : RESTRICTED}
              onClick={add}
            >
              Create template
            </Button>
          </Inline>
        }
      >
        {loading || list.filtered.length > 0 ? (
          <DataTable
            label="Project templates"
            rows={list.pageRows}
            columns={columns}
            loading={loading}
            loadingRows={3}
            sort={list.sort}
            onSortChange={list.setSort}
            getRowId={(template) => template.id}
            rowLabel={(template) => template.name}
            pagination={loading ? undefined : list.pagination}
            rowActions={{
              renderMenu: (template) => (
                <>
                  <DropdownMenuItem onSelect={() => go(templateHref(template.id))}>
                    <Icon name="pencil" />
                    Edit template
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    variant="destructive"
                    disabledReason={canDelete ? undefined : RESTRICTED}
                    onSelect={() => setDeleting(template)}
                  >
                    <Icon name="trash" />
                    Delete template
                  </DropdownMenuItem>
                </>
              )
            }}
          />
        ) : (
          (templates.length > 0 && <NoResultsState onClear={() => list.setSearch("")} />) || (
            <EmptyState size="sm" icon="layout-grid" title="No project templates" />
          )
        )}
      </SettingsCard>
      {creating && (
        <TemplateV2DetailsDialog
          title="Create project template"
          completeLabel="Create template"
          initial={{ name: "", description: "" }}
          onOpenChange={setCreating}
          onSubmit={async ({ name, description }) => {
            try {
              const created = await createTemplate.mutateAsync({
                name,
                description: description || undefined,
                type: projectType
              });
              saved(`Project template "${created.name}" created`);
              go(templateHref(created.id));
              return true;
            } catch (error) {
              const conflict = duplicateNameMessage(error, name);
              if (conflict) return { fields: { name: conflict } };
              return readableFailure("Couldn't create project template")(error);
            }
          }}
        />
      )}
      <AlertDialog
        open={Boolean(deleting)}
        onOpenChange={(open) => !open && setDeleting(undefined)}
      >
        <AlertDialogContent tone="danger" confirmText="delete" pending={deletePending}>
          <AlertDialogHeader>
            <AlertDialogTitle>{`Delete "${deleting?.name ?? "template"}"?`}</AlertDialogTitle>
            <AlertDialogDescription>
              Linked projects keep everything the template created. This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={async (event) => {
                event.preventDefault();
                if (deleting) await remove(deleting);
              }}
            >
              Delete template
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      {upgradeGate}
    </>
  );
};
