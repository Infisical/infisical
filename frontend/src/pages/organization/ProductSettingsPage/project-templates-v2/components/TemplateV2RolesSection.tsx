import { useState } from "react";
import { Lock, Plus, Trash2 } from "lucide-react";

import { createNotification } from "@app/components/notifications";
import {
  Badge,
  Button,
  IconButton,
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
import {
  newDraftKey,
  platformTemplateRoles,
  TProjectTemplateV2Draft,
  templateV2RoleUsage
} from "@app/helpers/projectTemplateV2";
import { ProjectType } from "@app/hooks/api/projects/types";

import {
  ProjectTemplateEditRoleForm,
  TProjectTemplateRoleInput
} from "../../project-templates/EditProjectTemplateSection/components/ProjectTemplateEditRoleForm";
import { TemplateV2SectionCard } from "./TemplateV2SectionCard";

type Section = TProjectTemplateV2Draft["roles"];

type Props = {
  draft: TProjectTemplateV2Draft;
  projectType: ProjectType;
  onChange: (section: Section) => void;
  isEditable: boolean;
};

// `null` closes the editor; an empty key opens it for a new role.
type EditingRole = { key: string } | null;

export const TemplateV2RolesSection = ({ draft, projectType, onChange, isEditable }: Props) => {
  const [editing, setEditing] = useState<EditingRole>(null);
  const section = draft.roles;
  const platformRoles = platformTemplateRoles(projectType);

  if (editing) {
    const role = section.items.find((item) => item.key === editing.key);
    const usage = role ? templateV2RoleUsage(draft, role.slug) : [];

    const handleSubmit = (input: TProjectTemplateRoleInput) => {
      const taken = [...platformRoles, ...section.items.filter((item) => item.key !== role?.key)];
      if (taken.some(({ slug }) => slug === input.slug)) {
        createNotification({
          text: `A role with slug "${input.slug}" already exists`,
          type: "error"
        });
        return;
      }
      if (taken.some(({ name }) => name.toLowerCase() === input.name.trim().toLowerCase())) {
        createNotification({ text: `A role named "${input.name}" already exists`, type: "error" });
        return;
      }

      onChange({
        ...section,
        items: role
          ? section.items.map((item) => (item.key === role.key ? { ...item, ...input } : item))
          : [...section.items, { key: newDraftKey(), ...input }]
      });
      setEditing(null);
    };

    return (
      <ProjectTemplateEditRoleForm
        projectType={projectType}
        role={role}
        isDisabled={!isEditable}
        slugLockedReason={
          usage.length
            ? `Assigned to ${usage.join(", ")}. Remove it from them to change the slug.`
            : undefined
        }
        onGoBack={() => setEditing(null)}
        onSubmit={handleSubmit}
      />
    );
  }

  return (
    <TemplateV2SectionCard
      title="Roles"
      description="Who can reach linked projects and what they can do."
      count={platformRoles.length + section.items.length}
      emptyText="No roles yet. Add one to give linked projects the same permissions."
      action={
        isEditable && (
          <Button variant="project" onClick={() => setEditing({ key: "" })}>
            <Plus className="size-4" />
            Add Role
          </Button>
        )
      }
    >
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Name</TableHead>
            <TableHead>Slug</TableHead>
            <TableHead>Source</TableHead>
            <TableHead />
          </TableRow>
        </TableHeader>
        <TableBody>
          {platformRoles.map((role) => (
            <TableRow key={role.slug} className="hover:bg-transparent">
              <TableCell>{role.name}</TableCell>
              <TableCell className="font-mono text-muted">{role.slug}</TableCell>
              <TableCell>
                <Badge variant="neutral">Platform</Badge>
              </TableCell>
              <TableCell>
                <div className="flex justify-end">
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <span className="flex size-7 items-center justify-center">
                        <Lock className="size-4 text-muted" />
                      </span>
                    </TooltipTrigger>
                    <TooltipContent>
                      Platform role. It can&apos;t be edited or deleted.
                    </TooltipContent>
                  </Tooltip>
                </div>
              </TableCell>
            </TableRow>
          ))}
          {section.items.map((role) => {
            const usage = templateV2RoleUsage(draft, role.slug);
            return (
              <TableRow
                key={role.key}
                role="button"
                tabIndex={0}
                className="cursor-pointer"
                onKeyDown={(evt) => {
                  if (evt.key === "Enter") setEditing({ key: role.key });
                }}
                onClick={() => setEditing({ key: role.key })}
              >
                <TableCell>{role.name}</TableCell>
                <TableCell className="font-mono text-muted">{role.slug}</TableCell>
                <TableCell>
                  <Badge variant="project">Template</Badge>
                </TableCell>
                <TableCell>
                  {isEditable && (
                    <div className="flex justify-end">
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <span className="flex">
                            <IconButton
                              variant="ghost-muted"
                              size="xs"
                              aria-label={`Delete ${role.name}`}
                              isDisabled={usage.length > 0}
                              onClick={(e) => {
                                e.stopPropagation();
                                onChange({
                                  ...section,
                                  items: section.items.filter(({ key }) => key !== role.key)
                                });
                              }}
                            >
                              <Trash2 className="size-4" />
                            </IconButton>
                          </span>
                        </TooltipTrigger>
                        <TooltipContent>
                          {usage.length
                            ? `Assigned to ${usage.join(", ")}. Remove it from them first.`
                            : "Delete role"}
                        </TooltipContent>
                      </Tooltip>
                    </div>
                  )}
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </TemplateV2SectionCard>
  );
};
