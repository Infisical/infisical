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
import { DropdownMenuItem, DropdownMenuSeparator } from "@infisical/cipher/ui/dropdown-menu";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Icon } from "@infisical/cipher/ui/icon";
import { Inline } from "@infisical/cipher/ui/layout";
import { NoResultsState } from "@infisical/cipher/ui/no-results";
import { RowLink } from "@infisical/cipher/ui/row-link";
import { SettingsCard } from "@infisical/cipher/ui/settings-card";

import { ProjectTemplatesUpgradeIntent } from "@app/components/license/UpgradeGate/capability-upgrade-intents";
import {
  OrgPermissionProjectTemplateActions,
  OrgPermissionSubjects
} from "@app/context/OrgPermissionContext/types";
import type { TProjectTemplateV2Summary } from "@app/hooks/api/projectTemplatesV2";

import { useOrgId, useOrgPermission } from "../../../access/permissions";
import { formatDate } from "../../../access/roles";
import { duplicateNameMessage, failed, readableFailure, saved } from "../../../access/toast";
import { ListToolbar, RESTRICTED, usePagedList } from "../../../access/ui";
import { useV4Adapter } from "../../../data/adapters";
import { useUpgradeGate } from "../../../license";
import { useGo } from "../../../links";
import { TemplateDetailsDialog } from "./template-details-dialog";

import styles from "./product-settings.module.css";

const BUILT_IN_REASON = "Infisical's built-in template can't be changed";

const isLegacy = (template: TProjectTemplateV2Summary) => template.version === 1;

export const ProjectTemplatesSection = ({
  templateHref,
  legacyTemplateHref
}: {
  templateHref: (templateId: string) => string;
  legacyTemplateHref: (templateId: string) => string;
}) => {
  const orgId = useOrgId();
  const go = useGo();
  const productSettings = useV4Adapter("productSettings");
  const { permission } = useOrgPermission();
  const { data: subscription } = productSettings.useSubscription(orgId);
  const licensed = Boolean(subscription?.projectTemplates);
  // Not gated on the plan: after a downgrade, saved templates stay listed so they can still be deleted.
  const { data, isPending } = productSettings.useProjectTemplatesV2({});
  const templates = data?.projectTemplates ?? [];
  const createTemplate = productSettings.useCreateProjectTemplateV2();
  const deleteTemplate = productSettings.useDeleteProjectTemplateV2();
  const deleteLegacyTemplate = productSettings.useDeleteProjectTemplate();
  const { openUpgradeGate, upgradeGate } = useUpgradeGate();
  const [creating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState<TProjectTemplateV2Summary>();
  const canCreate = permission.can(
    OrgPermissionProjectTemplateActions.Create,
    OrgPermissionSubjects.ProjectTemplates
  );
  const canDelete = permission.can(
    OrgPermissionProjectTemplateActions.Delete,
    OrgPermissionSubjects.ProjectTemplates
  );
  const hrefOf = (template: TProjectTemplateV2Summary) =>
    isLegacy(template) ? legacyTemplateHref(template.id) : templateHref(template.id);
  const list = usePagedList<TProjectTemplateV2Summary>({
    table: "projectTemplatesV2Table",
    rows: templates,
    initialSort: { columnId: "name", direction: "asc" },
    matches: (template, needle) => template.name.toLowerCase().includes(needle),
    compare: (a, b, column) => {
      if (column === "linked") return a.linkedProjectCount - b.linkedProjectCount;
      return (
        Number(b.isDefault) - Number(a.isDefault) ||
        Number(isLegacy(a)) - Number(isLegacy(b)) ||
        a.name.localeCompare(b.name)
      );
    }
  });

  const columns: DataTableColumn<TProjectTemplateV2Summary>[] = [
    {
      id: "name",
      header: "Template",
      primary: true,
      grow: true,
      sortable: true,
      minWidth: 240,
      text: (template) => template.name,
      render: (template) => (
        // Inside the link: it fills the cell, so badges after it would sit at the far edge.
        <RowLink link={go.link(hrefOf(template))}>
          <Inline gap={8} wrap={false}>
            {template.name}
            {template.isDefault && <Badge tone="soft">Built-in</Badge>}
            {isLegacy(template) && <Badge tone="warn">Legacy</Badge>}
          </Inline>
        </RowLink>
      ),
      secondary: (template) => template.description || undefined
    },
    {
      id: "linked",
      header: "Linked projects",
      width: 140,
      sortable: true,
      render: (template) =>
        isLegacy(template) || template.isDefault ? (
          <span className={styles.muted}>-</span>
        ) : (
          <span className={styles.count}>{template.linkedProjectCount}</span>
        )
    },
    {
      id: "applied",
      header: "Last applied",
      width: 140,
      text: (template) => {
        if (isLegacy(template) || template.isDefault) return "-";
        return template.lastAppliedAt ? formatDate(template.lastAppliedAt) : "Never";
      },
      render: (template) => {
        if (isLegacy(template) || template.isDefault)
          return <span className={styles.muted}>-</span>;
        return template.lastAppliedAt ? (
          formatDate(template.lastAppliedAt)
        ) : (
          <span className={styles.muted}>Never</span>
        );
      }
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

  const remove = async (template: TProjectTemplateV2Summary) => {
    try {
      if (isLegacy(template)) await deleteLegacyTemplate.mutateAsync({ templateId: template.id });
      else await deleteTemplate.mutateAsync({ templateId: template.id });
      saved(`Project template "${template.name}" deleted`);
      setDeleting(undefined);
    } catch (error) {
      failed("Failed to delete project template", error);
    }
  };

  const loading = isPending;
  return (
    <>
      <SettingsCard
        flush
        title="Project templates"
        description="Start new projects from a shared setup. Projects stay linked to their template."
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
                  <DropdownMenuItem onSelect={() => go(hrefOf(template))}>
                    <Icon name={template.isDefault ? "eye" : "pencil"} />
                    {template.isDefault ? "View template" : "Edit template"}
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    variant="destructive"
                    disabledReason={
                      (template.isDefault && BUILT_IN_REASON) ||
                      (canDelete ? undefined : RESTRICTED)
                    }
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
        <TemplateDetailsDialog
          title="Create project template"
          completeLabel="Create template"
          initial={{ name: "", description: "" }}
          onOpenChange={setCreating}
          onSubmit={async ({ name, description }) => {
            try {
              const created = await createTemplate.mutateAsync({
                name,
                description: description || undefined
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
      {deleting && (
        <AlertDialog open onOpenChange={(open) => !open && setDeleting(undefined)}>
          <AlertDialogContent
            tone="danger"
            confirmText="delete"
            pending={deleteTemplate.isPending || deleteLegacyTemplate.isPending}
          >
            <AlertDialogHeader>
              <AlertDialogTitle>{`Delete "${deleting.name}"?`}</AlertDialogTitle>
              <AlertDialogDescription>
                {isLegacy(deleting)
                  ? "Projects already created from it keep their settings. This cannot be undone."
                  : "Linked projects keep everything the template created. This cannot be undone."}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction
                variant="destructive"
                loading={deleteTemplate.isPending || deleteLegacyTemplate.isPending}
                onClick={(event) => {
                  event.preventDefault();
                  remove(deleting);
                }}
              >
                Delete template
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
      {upgradeGate}
    </>
  );
};
