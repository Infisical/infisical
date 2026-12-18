import { Badge } from "@infisical/cipher/ui/badge";
import { DataTable, type DataTableColumn } from "@infisical/cipher/ui/data-table";
import { Inline } from "@infisical/cipher/ui/layout";
import { RowLink } from "@infisical/cipher/ui/row-link";
import { SettingsCard } from "@infisical/cipher/ui/settings-card";

import type { ProjectType } from "@app/hooks/api/projects/types";
import { InfisicalProjectTemplate, type TProjectTemplate } from "@app/hooks/api/projectTemplates";

import { formatDate } from "../../../access/roles";
import { useV4Adapter } from "../../../data/adapters";
import { useGo } from "../../../links";

export const LegacyTemplatesSection = ({
  projectType,
  templateHref
}: {
  projectType: ProjectType;
  templateHref: (templateId: string) => string;
}) => {
  const go = useGo();
  const { data } = useV4Adapter("productSettings").useProjectTemplates();
  const templates = (data ?? []).filter(
    (template) =>
      template.type === projectType && template.name !== InfisicalProjectTemplate.Default
  );
  if (!templates.length) return null;

  const columns: DataTableColumn<TProjectTemplate>[] = [
    {
      id: "name",
      header: "Template",
      primary: true,
      grow: true,
      minWidth: 240,
      text: (template) => template.name,
      render: (template) => (
        <RowLink link={go.link(templateHref(template.id))}>
          <Inline gap={8} wrap={false}>
            {template.name}
            <Badge tone="soft">Legacy</Badge>
          </Inline>
        </RowLink>
      ),
      secondary: (template) => template.description || undefined
    },
    {
      id: "updated",
      header: "Last updated",
      width: 140,
      text: (template) => formatDate(template.updatedAt)
    }
  ];

  return (
    <SettingsCard
      flush
      title="Legacy project templates"
      description="Project templates are only available for Secrets Management. These templates still apply when a project is created from them."
    >
      <DataTable
        label="Legacy project templates"
        rows={templates}
        columns={columns}
        getRowId={(template) => template.id}
        rowLabel={(template) => template.name}
      />
    </SettingsCard>
  );
};
