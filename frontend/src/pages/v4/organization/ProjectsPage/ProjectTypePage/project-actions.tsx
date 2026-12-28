import { useState } from "react";
import { useDiscardChangesGuard } from "@infisical/cipher/hooks/use-discard-changes-guard";
import { DiscardChangesAlertDialog } from "@infisical/cipher/ui/alert-dialog";
import { Button } from "@infisical/cipher/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from "@infisical/cipher/ui/dropdown-menu";
import { Field } from "@infisical/cipher/ui/field";
import { Icon } from "@infisical/cipher/ui/icon";
import { Input } from "@infisical/cipher/ui/input";
import { MultiStep } from "@infisical/cipher/ui/multi-step";
import { Link } from "@tanstack/react-router";

import {
  ProjectPermissionActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import { projectTypeToUrlSlug } from "@app/helpers/project";
import type { Project } from "@app/hooks/api/projects/types";

import { useProjectPermission } from "../../../access/permissions";
import { readableFailure, saved } from "../../../access/toast";
import { RESTRICTED } from "../../../access/ui";
import { useV4Adapter } from "../../../data/adapters";
import { orgHref, useGo } from "../../../links";
import { deleteBlockedReason } from "../../../project/SettingsPage/delete-project-dialog";
import { projectNameSchema } from "../../../project/SettingsPage/project-name";

const CHECKING_ACCESS = "Checking your access to this project";

export type ProjectActionHandlers = {
  onRename: (project: Project) => void;
  onDelete: (project: Project) => void;
};

export const ProjectActionItems = ({
  orgId,
  project,
  onRename,
  onDelete
}: ProjectActionHandlers & { orgId: string; project: Project }) => {
  const go = useGo();
  const { permission, isPending } = useProjectPermission(project.id);
  const editBlocked = permission.can(ProjectPermissionActions.Edit, ProjectPermissionSub.Project)
    ? undefined
    : RESTRICTED;
  const deleteBlocked = deleteBlockedReason(
    project,
    permission.can(ProjectPermissionActions.Delete, ProjectPermissionSub.Project)
  );
  return (
    <>
      <DropdownMenuItem
        disabledReason={isPending ? CHECKING_ACCESS : editBlocked}
        onSelect={() => onRename(project)}
      >
        <Icon name="pencil" />
        Rename
      </DropdownMenuItem>
      <DropdownMenuItem asChild>
        <Link
          {...go.link(
            orgHref(orgId, `/projects/${projectTypeToUrlSlug(project.type)}/${project.id}/settings`)
          )}
        >
          <Icon name="settings" />
          Settings
        </Link>
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuItem
        variant="destructive"
        disabledReason={isPending ? CHECKING_ACCESS : deleteBlocked}
        onSelect={() => onDelete(project)}
      >
        <Icon name="trash" />
        Delete project
      </DropdownMenuItem>
    </>
  );
};

export const ProjectActionsMenu = ({
  orgId,
  project,
  ...handlers
}: ProjectActionHandlers & { orgId: string; project: Project }) => (
  <DropdownMenu>
    <DropdownMenuTrigger asChild>
      <Button variant="ghost" size="icon-row" icon="more" iconOnly>
        {`More actions for ${project.name}`}
      </Button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="end">
      <ProjectActionItems orgId={orgId} project={project} {...handlers} />
    </DropdownMenuContent>
  </DropdownMenu>
);

const RenameProjectForm = ({ project, onClose }: { project: Project; onClose: () => void }) => {
  const updateProject = useV4Adapter("projectSettings").useUpdateProject();
  const [name, setName] = useState(project.name);
  const [completed, setCompleted] = useState(false);
  const { requestDiscard, discardDialogProps } = useDiscardChangesGuard({
    isDirty: !completed && name.trim() !== project.name,
    onDiscard: onClose
  });
  return (
    <>
      <MultiStep
        variant="dialog"
        open
        title={`Rename ${project.name}`}
        completeLabel="Save"
        onOpenChange={(open) => !open && requestDiscard()}
        onComplete={async () => {
          if (name.trim() !== project.name) {
            await updateProject
              .mutateAsync({ projectId: project.id, newProjectName: name.trim() })
              .catch(readableFailure("Couldn't rename project"));
            saved("Project renamed");
          }
          setCompleted(true);
          onClose();
        }}
        steps={[
          {
            title: "Name",
            validate: () => {
              const error = projectNameSchema.safeParse(name.trim()).error?.issues[0]?.message;
              return error ? { fields: { name: error } } : true;
            },
            content: (
              <Field label="Project name" name="name">
                <Input
                  autoComplete="off"
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                />
              </Field>
            )
          }
        ]}
      />
      <DiscardChangesAlertDialog {...discardDialogProps} title="Discard the new name?" />
    </>
  );
};

export const RenameProjectDialog = ({
  project,
  onClose
}: {
  project?: Project;
  onClose: () => void;
}) => (project ? <RenameProjectForm key={project.id} project={project} onClose={onClose} /> : null);
