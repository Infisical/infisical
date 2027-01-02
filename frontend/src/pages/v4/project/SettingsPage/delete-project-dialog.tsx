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
import { useQueryClient } from "@tanstack/react-query";
import { addDays, format } from "date-fns";

import type { Project } from "@app/hooks/api/projects/types";
import { secretScanningV2Keys } from "@app/hooks/api/secretScanningV2/queries";

import { saved } from "../../access/toast";
import { useV4Adapter } from "../../data/adapters";
import { DELETE_CONSEQUENCES, type DeleteProjectStep, isRestorableProject } from "./delete-project";

export const DeleteProjectDialogs = ({
  project,
  step,
  onStepChange,
  onDeleted
}: {
  project?: Project;
  step?: DeleteProjectStep;
  onStepChange: (step?: DeleteProjectStep) => void;
  onDeleted?: (project: Project) => void;
}) => {
  const queryClient = useQueryClient();
  const deleteProject = useV4Adapter("projectSettings").useDeleteProject();
  const [pending, setPending] = useState(false);
  const isRestorable = project ? isRestorableProject(project) : false;
  const consequence = project ? DELETE_CONSEQUENCES[project.type] : undefined;

  const run = async (hardDelete: boolean) => {
    if (!project) return;
    setPending(true);
    try {
      await deleteProject.mutateAsync({ projectID: project.id, hardDelete });
      saved(isRestorable && !hardDelete ? "Project scheduled for deletion" : "Project deleted");
      queryClient.removeQueries({ queryKey: secretScanningV2Keys.all });
      onStepChange(undefined);
      onDeleted?.(project);
    } finally {
      setPending(false);
    }
  };

  return (
    <>
      <AlertDialog
        open={Boolean(project) && step === "schedule"}
        onOpenChange={(open) => !open && onStepChange(undefined)}
      >
        <AlertDialogContent tone="danger" pending={pending}>
          <AlertDialogHeader>
            <AlertDialogTitle>Schedule deletion of {project?.name}?</AlertDialogTitle>
            <AlertDialogDescription>
              It becomes inaccessible now and is permanently deleted on{" "}
              {format(addDays(new Date(), 14), "MMM d, yyyy")}. Org admins can restore it with its
              secrets, environments, and history until then.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <Button
              variant="danger-ghost"
              size="sm"
              disabledReason={pending ? "Wait for the deletion to be scheduled" : undefined}
              onClick={() => onStepChange("delete")}
            >
              Delete now
            </Button>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={(event) => {
                event.preventDefault();
                run(false);
              }}
            >
              Schedule deletion
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <AlertDialog
        open={Boolean(project) && step === "delete"}
        onOpenChange={(open) => !open && onStepChange(undefined)}
      >
        <AlertDialogContent tone="danger" confirmText="delete" pending={pending}>
          <AlertDialogHeader>
            <AlertDialogTitle>Permanently delete {project?.name}?</AlertDialogTitle>
            <AlertDialogDescription>
              All of its data is deleted and can&apos;t be recovered.
              {consequence ? ` ${consequence}` : ""}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={(event) => {
                event.preventDefault();
                run(isRestorable);
              }}
            >
              Delete project
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
};
