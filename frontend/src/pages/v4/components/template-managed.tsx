import { useMemo } from "react";
import { Alert } from "@infisical/cipher/ui/alert";
import { Badge } from "@infisical/cipher/ui/badge";
import type { DataTableColumn, DataTableRowActions } from "@infisical/cipher/ui/data-table";
import { Link } from "@infisical/cipher/ui/link";
import { RowActions } from "@infisical/cipher/ui/table";

import { OrgPermissionProjectTemplateActions, OrgPermissionSubjects } from "@app/context";
import { ProjectType } from "@app/hooks/api/projects/types";
import type { TProjectTemplateLink } from "@app/hooks/api/projectTemplatesV2";
import { timeAgo } from "@app/lib/fn/date";

import { useOrgId, useOrgPermission } from "../access/permissions";
import { useV4Adapter } from "../data/adapters";
import { orgHref, useGo } from "../links";
import { productOf } from "../shell/navigation";

export const managedReasonFor = (templateName: string) =>
  `Managed by ${templateName}. It's read-only here; ask a template admin to change it, or add your own.`;

// What a linked project's template created is read-only in the project; the server refuses changes to it too.
export const useTemplateManaged = (projectId: string) => {
  const { data } = useV4Adapter("productSettings").useProjectTemplateLink(projectId, {
    enabled: Boolean(projectId)
  });
  return useMemo(() => {
    const link = data ?? null;
    const isIn = (ids: string[] | undefined) => (id: string | undefined) =>
      Boolean(id && ids?.includes(id));
    return {
      link,
      isEnvironment: isIn(link?.environmentIds),
      isRole: isIn(link?.roleIds),
      isMembership: isIn(link?.membershipIds),
      isIdentity: isIn(link?.identityIds),
      reason: link ? managedReasonFor(link.templateName) : undefined
    };
  }, [data]);
};

export type TTemplateManaged = ReturnType<typeof useTemplateManaged>;

export const ManagedBadge = () => (
  <Badge tone="soft" icon="lock">
    Managed
  </Badge>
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

// Project templates are for Secrets Management only, so a linked project is always one.
const templateHref = (orgId: string, type: ProjectType, templateId: string) =>
  orgHref(
    orgId,
    `/projects/${productOf(type).slug}/product-settings/project-templates-v2/${templateId}`
  );

export const TemplateManagedBanner = ({
  link,
  projectType
}: {
  link: TProjectTemplateLink | null;
  projectType: ProjectType;
}) => {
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
        <>
          Managed by{" "}
          {canReadTemplates ? (
            <Link link={go.link(templateHref(orgId, projectType, link.templateId))}>
              {link.templateName}
            </Link>
          ) : (
            link.templateName
          )}
          , applied {timeAgo(new Date(link.appliedAt), new Date())}
        </>
      }
    >
      Template items are read-only here. Anything you add is yours.
    </Alert>
  );
};
