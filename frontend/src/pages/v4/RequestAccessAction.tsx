import { useState } from "react";
import { Button } from "@infisical/cipher/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@infisical/cipher/ui/dialog";
import { Field } from "@infisical/cipher/ui/field";
import { Textarea } from "@infisical/cipher/ui/textarea";

import {
  OrgPermissionProjectActions,
  OrgPermissionSubjects
} from "@app/context/OrgPermissionContext/types";
import { type Project, ProjectType } from "@app/hooks/api/projects/types";

import { useOrgPermission } from "./access/permissions";
import { failed, saved } from "./access/toast";
import { useV4Adapter } from "./data/adapters";

type RequestableProject = Pick<Project, "id" | "name"> & { type?: ProjectType };

export const RequestAccessDialog = ({
  project,
  onOpenChange,
  onRequested
}: {
  project?: RequestableProject;
  onOpenChange: (open: boolean) => void;
  onRequested?: () => void;
}) => {
  const requestAccess = useV4Adapter("projects").useRequestProjectAccess();
  const [note, setNote] = useState("");
  const [pending, setPending] = useState(false);
  const isNoteRequired = !project?.type || project.type === ProjectType.SecretManager;
  const isNoteMissing = isNoteRequired && !note.trim();
  const close = () => {
    setNote("");
    onOpenChange(false);
  };
  const submit = async () => {
    if (!project || isNoteMissing) return;
    setPending(true);
    try {
      await requestAccess.mutateAsync({ projectId: project.id, comment: note.trim() || undefined });
      saved("Access request sent. Admins will receive an email of your request.");
      onRequested?.();
      close();
    } catch (error) {
      failed("Failed to request project access", error);
    } finally {
      setPending(false);
    }
  };
  return (
    <Dialog open={Boolean(project)} onOpenChange={(open) => (open ? undefined : close())}>
      <DialogContent pending={pending}>
        <DialogHeader>
          <DialogTitle>Confirm access request</DialogTitle>
          <DialogDescription>
            {project?.name
              ? `Admins of ${project.name} review this request.`
              : "Project admins review this request."}
          </DialogDescription>
        </DialogHeader>
        <form
          id="request-project-access"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <Field label="Justification" optional={!isNoteRequired} wide>
            <Textarea
              rows={3}
              maxLength={2500}
              placeholder="Why do you need access?"
              value={note}
              onChange={(event) => setNote(event.target.value)}
            />
          </Field>
        </form>
        <DialogFooter>
          <Button variant="ghost" onClick={close}>
            Cancel
          </Button>
          <Button
            variant="primary"
            type="submit"
            form="request-project-access"
            loading={pending}
            disabledReason={
              isNoteMissing ? "Add a justification explaining why you need access" : undefined
            }
          >
            Submit request
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};

export const RequestAccessAction = ({ projectId, name }: { projectId: string; name?: string }) => {
  const { permission } = useOrgPermission();
  const { data } = useV4Adapter("projects").useSearchProjects({
    projectIds: [projectId],
    options: { enabled: Boolean(projectId) }
  });
  const [requesting, setRequesting] = useState(false);
  const [requested, setRequested] = useState(false);
  if (!permission.can(OrgPermissionProjectActions.RequestAccess, OrgPermissionSubjects.Project))
    return null;
  const project = data?.projects.find((entry) => entry.id === projectId);
  return (
    <>
      <Button
        variant="outline"
        disabledReason={requested ? "Access requested. An admin will review it." : undefined}
        onClick={() => setRequesting(true)}
      >
        {requested ? "Access requested" : "Request access"}
      </Button>
      <RequestAccessDialog
        project={
          requesting
            ? { ...(project ?? { id: projectId }), name: name ?? project?.name ?? "" }
            : undefined
        }
        onOpenChange={() => setRequesting(false)}
        onRequested={() => setRequested(true)}
      />
    </>
  );
};
