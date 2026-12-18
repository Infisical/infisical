import { useCallback, useState } from "react";
import { Lock, Plus, Trash2 } from "lucide-react";

import { createNotification } from "@app/components/notifications";
import {
  Badge,
  Button,
  DiscardChangesAlertDialog,
  IconButton,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Sheet,
  SheetContent,
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from "@app/components/v3";
import {
  newDraftKey,
  platformTemplateRoles,
  TProjectTemplateV2Draft,
  templateV2RoleProblem,
  templateV2RoleSlugLock,
  templateV2RoleUsage
} from "@app/helpers/projectTemplateV2";
import { useDiscardChangesGuard } from "@app/hooks";
import { ProjectType } from "@app/hooks/api/projects/types";

import {
  ProjectTemplateEditRoleForm,
  TProjectTemplateRoleInput
} from "../../project-templates/EditProjectTemplateSection/components/ProjectTemplateEditRoleForm";
import { TemplateV2SectionCard } from "./TemplateV2SectionCard";

type Section = TProjectTemplateV2Draft["roles"];

type Props = {
  draft: TProjectTemplateV2Draft;
  // The template as last saved: its members keep a role's slug locked until their removal is saved.
  saved: TProjectTemplateV2Draft;
  projectType: ProjectType;
  onChange: (section: Section) => void;
  isEditable: boolean;
  // Set when the actor may edit but the plan doesn't include project templates: the add button opens the upgrade prompt.
  onUpgrade?: () => void;
};

// `null` closes the editor; an empty key opens it for a new role.
type EditingRole = { key: string } | null;

export const TemplateV2RolesSection = ({
  draft,
  saved,
  projectType,
  onChange,
  isEditable,
  onUpgrade
}: Props) => {
  const [editing, setEditing] = useState<EditingRole>(null);
  const [isEditorDirty, setIsEditorDirty] = useState(false);
  const section = draft.roles;
  const platformRoles = platformTemplateRoles(projectType);
  const closeEditor = useCallback(() => setEditing(null), []);
  const { confirmDiscard, isDiscardDialogOpen, requestDiscard, setIsDiscardDialogOpen } =
    useDiscardChangesGuard({ isDirty: isEditorDirty, onDiscard: closeEditor });

  const editingRole = editing ? section.items.find((item) => item.key === editing.key) : undefined;
  const slugLock = editingRole ? templateV2RoleSlugLock(draft, saved, editingRole) : undefined;
  let slugLockedReason: string | undefined;
  if (slugLock?.isInSavedTemplate)
    slugLockedReason = `The saved template still assigns it to ${slugLock.usage.join(", ")}. Save the removals first, then change the slug.`;
  else if (slugLock)
    slugLockedReason = `Assigned to ${slugLock.usage.join(", ")}. Remove it from them to change the slug.`;

  const handleSubmit = (input: TProjectTemplateRoleInput) => {
    const problem = templateV2RoleProblem(
      projectType,
      draft,
      { key: editingRole?.key, name: input.name, slug: input.slug },
      saved
    );
    if (problem) {
      createNotification({ text: problem.message, type: "error" });
      return;
    }

    onChange({
      ...section,
      items: editingRole
        ? section.items.map((item) => (item.key === editingRole.key ? { ...item, ...input } : item))
        : [...section.items, { key: newDraftKey(), ...input }]
    });
    closeEditor();
  };

  return (
    <>
      <TemplateV2SectionCard
        title="Roles"
        description="Who can reach linked projects and what they can do."
        count={platformRoles.length + section.items.length}
        emptyText="No roles yet. Add one to give linked projects the same permissions."
        action={
          (isEditable || onUpgrade) && (
            <Button variant="project" onClick={onUpgrade ?? (() => setEditing({ key: "" }))}>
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
      <Sheet open={Boolean(editing)} onOpenChange={(open) => !open && requestDiscard()}>
        <SheetContent size="form" className="gap-0">
          {editing && (
            <ProjectTemplateEditRoleForm
              key={editing.key}
              layout="sheet"
              projectType={projectType}
              role={editingRole}
              isDisabled={!isEditable}
              slugLockedReason={slugLockedReason}
              onGoBack={closeEditor}
              onSubmit={handleSubmit}
              onDirtyChange={setIsEditorDirty}
            />
          )}
        </SheetContent>
      </Sheet>
      <DiscardChangesAlertDialog
        open={isDiscardDialogOpen}
        onOpenChange={setIsDiscardDialogOpen}
        onDiscard={confirmDiscard}
        title="Discard Changes?"
        description="Your changes to this role will be lost."
      />
    </>
  );
};
