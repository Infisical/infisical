import { useState } from "react";
import { Button } from "@infisical/cipher/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@infisical/cipher/ui/dialog";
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
import { Link } from "@tanstack/react-router";

import {
  ProjectPermissionActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import { projectTypeToUrlSlug } from "@app/helpers/project";
import type { Project } from "@app/hooks/api/projects/types";

import { useProjectPermission } from "../../../access/permissions";
import { failed, saved } from "../../../access/toast";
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
  const [submitted, setSubmitted] = useState(false);
  const [pending, setPending] = useState(false);
  const nameError = projectNameSchema.safeParse(name.trim()).error?.issues[0]?.message;
  const unchanged = name.trim() === project.name;

  const submit = async () => {
    setSubmitted(true);
    if (nameError) return;
    if (unchanged) {
      onClose();
      return;
    }
    setPending(true);
    try {
      await updateProject.mutateAsync({ projectId: project.id, newProjectName: name.trim() });
      saved("Project renamed");
      onClose();
    } catch (error) {
      failed("Failed to rename project", error);
    } finally {
      setPending(false);
    }
  };

  return (
    <DialogContent pending={pending}>
      <DialogHeader>
        <DialogTitle>{`Rename ${project.name}`}</DialogTitle>
      </DialogHeader>
      <form
        id="rename-project-form"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <Field label="Project name" error={submitted ? nameError : undefined} wide>
          <Input
            autoFocus
            autoComplete="off"
            value={name}
            invalid={submitted && Boolean(nameError)}
            onChange={(event) => setName(event.target.value)}
          />
        </Field>
      </form>
      <DialogFooter>
        <Button variant="ghost" onClick={onClose}>
          Cancel
        </Button>
        <Button variant="primary" type="submit" form="rename-project-form" loading={pending}>
          Save
        </Button>
      </DialogFooter>
    </DialogContent>
  );
};

export const RenameProjectDialog = ({
  project,
  onClose
}: {
  project?: Project;
  onClose: () => void;
}) => (
  <Dialog open={Boolean(project)} onOpenChange={(open) => !open && onClose()}>
    {project && <RenameProjectForm key={project.id} project={project} onClose={onClose} />}
  </Dialog>
);
