import { type LinkOptions } from "@tanstack/react-router";
import { formatDistanceToNow } from "date-fns";
import { LayoutTemplate } from "lucide-react";

import {
  Badge,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  RowLink,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow
} from "@app/components/v3";
import { ProjectType } from "@app/hooks/api/projects/types";
import { InfisicalProjectTemplate, useListProjectTemplates } from "@app/hooks/api/projectTemplates";

type Props = {
  projectType: ProjectType;
  getTemplateLink: (templateId: string) => LinkOptions;
};

export const LegacyProjectTemplatesSection = ({ projectType, getTemplateLink }: Props) => {
  const { data: templates = [] } = useListProjectTemplates({
    select: (all) =>
      all.filter(
        (template) =>
          template.type === projectType && template.name !== InfisicalProjectTemplate.Default
      )
  });

  if (!templates.length) return null;

  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <LayoutTemplate className="size-4 text-accent" />
          Legacy Templates
        </CardTitle>
        <CardDescription>
          Project templates are only available for Secrets Management. These legacy templates are
          still applied when a project is created from them.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Template</TableHead>
              <TableHead>Last Updated</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {templates.map((template) => (
              <TableRow linked key={template.id}>
                <TableCell>
                  <div className="flex flex-col">
                    <div className="flex items-center gap-x-1.5">
                      <RowLink {...getTemplateLink(template.id)}>{template.name}</RowLink>
                      <Badge variant="neutral">Legacy</Badge>
                    </div>
                    {template.description && (
                      <span className="truncate text-xs text-muted">{template.description}</span>
                    )}
                  </div>
                </TableCell>
                <TableCell className="text-muted">
                  {formatDistanceToNow(new Date(template.updatedAt), { addSuffix: true })}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  );
};
