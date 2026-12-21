import { useMemo } from "react";
import { Alert } from "@infisical/cipher/ui/alert";
import { Badge } from "@infisical/cipher/ui/badge";
import type { DataTableColumn, DataTableRowActions } from "@infisical/cipher/ui/data-table";
import { Link } from "@infisical/cipher/ui/link";
import { RowActions } from "@infisical/cipher/ui/table";
import { Tooltip } from "@infisical/cipher/ui/tooltip";

import { OrgPermissionProjectTemplateActions, OrgPermissionSubjects } from "@app/context";
import type { TProjectTemplateLink } from "@app/hooks/api/projectTemplatesV2";
import { timeAgo } from "@app/lib/fn/date";

import { useOrgId, useOrgPermission } from "../access/permissions";
import { useV4Adapter } from "../data/adapters";
import { orgHref, useGo } from "../links";

export enum ManagedResourceType {
  Membership = "membership",
  Role = "role",
  Environment = "environment",
  Project = "project" // note(daniel): generic/fits-all. should not be used except for on the project settings general page.
}

export const getManagedByText = (resourceType: ManagedResourceType) => {
  return `This ${resourceType.replaceAll("-", " ")} is managed by a project template and cannot be edited from within the project. Modify the project template to modify this ${resourceType.replaceAll("-", " ")}`;
};

// What a linked project's template created is read-only in the project; the server refuses changes to it too.
export const useTemplateManaged = (projectId: string, resourceType: ManagedResourceType) => {
  const { data } = useV4Adapter("productSettings").useProjectTemplateLink(projectId, {
    enabled: Boolean(projectId)
  });
  return useMemo(() => {
    const link = data ?? null;
    const isIn = (ids: string[] | undefined) => (id: string | undefined) =>
      Boolean(id && ids?.includes(id));
    return {
      link,
      isProjectManaged: Boolean(link),
      isManagedEnvironment: isIn(link?.environmentIds),
      isManagedRole: isIn(link?.roleIds),
      isManagedMembership: isIn(link?.membershipIds),
      isManagedIdentity: isIn(link?.identityIds),
      reason: link ? getManagedByText(resourceType) : undefined
    };
  }, [data]);
};

export type TTemplateManaged = ReturnType<typeof useTemplateManaged>;

export const ManagedBadge = ({ resourceType }: { resourceType: ManagedResourceType }) => (
  <div className="relative z-50">
    <Tooltip content={getManagedByText(resourceType)}>
      <Badge tone="info" icon="lock">
        Managed
      </Badge>
    </Tooltip>
  </div>
);

// A table's row actions while its project is linked to a template: a row the template manages shows a lock where
// its menu would be, when every action in that menu is blocked for it. Pass the table no rowActions while it's used.
export const managedActionsColumn = <Row,>({
  actions,
  isLocked,
  reason,
  label
}: {
  actions: DataTableRowActions<Row>;
  isLocked: (row: Row) => boolean;
  reason: string;
  label: (row: Row) => string;
}): DataTableColumn<Row> => ({
  id: "actions",
  header: "Actions",
  hideHeader: true,
  actions: true,
  pin: true,
  align: "end",
  stack: "hidden",
  render: (row) =>
    isLocked(row) ? (
      <RowActions
        label={label(row)}
        inline={[
          {
            label: "Managed by a project template",
            icon: "lock",
            disabledReason: reason,
            onSelect: () => {}
          }
        ]}
      />
    ) : (
      <RowActions
        label={label(row)}
        menu={actions.renderMenu?.(row)}
        menuLabel={actions.menuLabel}
        menuDisabledReason={actions.menuDisabledReason?.(row)}
      />
    )
});

export const TemplateManagedBanner = ({ link }: { link: TProjectTemplateLink | null }) => {
  const orgId = useOrgId();
  const go = useGo();
  const { permission } = useOrgPermission();
  if (!link) return null;
  const canReadTemplates = permission.can(
    OrgPermissionProjectTemplateActions.Read,
    OrgPermissionSubjects.ProjectTemplates
  );
  return (
    <Alert
      tone="info"
      title={
        <div className="flex flex-col">
          <div>
            Project is managed by template{" "}
            {canReadTemplates ? (
              <Link
                link={go.link(
                  orgHref(
                    orgId,
                    `/projects/secret-management/product-settings/project-templates-v2/${link.templateId}`
                  )
                )}
              >
                {link.templateName}
              </Link>
            ) : (
              link.templateName
            )}
          </div>
          <div className="text-xs opacity-70">
            Last updated {timeAgo(new Date(link.appliedAt), new Date())}
          </div>
        </div>
      }
    >
      Template-managed project resources cannot be edited from within the project and must be
      modified directly from the project template.
    </Alert>
  );
};
