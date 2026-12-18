import { CircleAlert, TriangleAlert } from "lucide-react";

import {
  Alert,
  AlertAction,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Empty,
  EmptyHeader,
  EmptyTitle,
  PageLoader,
  Sheet,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle
} from "@app/components/v3";
import { isTemplateV2ConflictError } from "@app/helpers/projectTemplateV2";
import {
  TProjectTemplateV2ApplyChanges,
  TProjectTemplateV2ApplyPreviewProject,
  usePreviewProjectTemplateV2Apply
} from "@app/hooks/api/projectTemplatesV2";

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

const describeChanges = ({
  environments,
  roles,
  members,
  unlinked
}: TProjectTemplateV2ApplyChanges) =>
  [
    environments.created && `Adds ${count(environments.created, "environment")}`,
    environments.updated && `Renames ${count(environments.updated, "environment")}`,
    environments.adopted &&
      `Takes over ${count(environments.adopted, "existing environment")} with the same slug`,
    environments.reordered && "Reorders environments",
    roles.created && `Adds ${count(roles.created, "role")}`,
    roles.updated && `Updates ${count(roles.updated, "role")}`,
    roles.adopted && `Replaces ${count(roles.adopted, "existing role")} with the same slug`,
    members.added && `Adds ${count(members.added, "member")}`,
    members.updated && `Changes the roles of ${count(members.updated, "member")}`,
    members.adopted && `Sets the roles of ${count(members.adopted, "existing member")}`,
    unlinked && `Hands ${count(unlinked, "item")} removed from the template over to the project`
  ].filter((change): change is string => Boolean(change));

const PreviewProject = ({ project }: { project: TProjectTemplateV2ApplyPreviewProject }) => {
  const changes = describeChanges(project.changes);
  const hasProblems = project.problems.length > 0;

  return (
    <div className="flex flex-col gap-2 rounded-md border border-border p-3">
      <div className="flex items-center justify-between gap-2">
        <span className="truncate text-sm font-medium text-foreground">{project.projectName}</span>
        {hasProblems && <Badge variant="danger">Will fail</Badge>}
        {!hasProblems && !project.hasChanges && <Badge variant="neutral">No changes</Badge>}
      </div>
      {changes.length > 0 && (
        <ul className="list-disc pl-5 text-sm text-label">
          {changes.map((change) => (
            <li key={change}>{change}</li>
          ))}
        </ul>
      )}
      {project.problems.map((problem) => (
        <div key={problem} className="flex gap-2 text-sm text-danger">
          <CircleAlert className="mt-0.5 size-4 shrink-0" />
          <span>{problem}</span>
        </div>
      ))}
      {project.warnings.map((warning) => (
        <div key={warning} className="flex gap-2 text-sm text-warning">
          <TriangleAlert className="mt-0.5 size-4 shrink-0" />
          <span>{warning}</span>
        </div>
      ))}
    </div>
  );
};

type Props = {
  isOpen: boolean;
  onOpenChange: (isOpen: boolean) => void;
  templateId: string;
  templateName: string;
  revision: number;
  isApplying: boolean;
  hasApplyConflict: boolean;
  onApply: () => void;
  onReload: () => void;
};

export const TemplateV2ApplySheet = ({
  isOpen,
  onOpenChange,
  templateId,
  templateName,
  revision,
  isApplying,
  hasApplyConflict,
  onApply,
  onReload
}: Props) => {
  const preview = usePreviewProjectTemplateV2Apply({ templateId, revision }, { enabled: isOpen });
  const projects = preview.data?.projects ?? [];
  const failing = projects.filter((project) => project.problems.length > 0).length;
  const changing = projects.filter(
    (project) => project.hasChanges && project.problems.length === 0
  ).length;
  const hasConflict = hasApplyConflict || isTemplateV2ConflictError(preview.error);

  let body;
  if (hasConflict)
    body = (
      <Alert variant="warning">
        <AlertTitle>This template changed</AlertTitle>
        <AlertDescription>
          It was saved again after you loaded it. Reload it, review the changes, then apply again.
        </AlertDescription>
        <AlertAction>
          <Button variant="outline" onClick={onReload}>
            Reload
          </Button>
        </AlertAction>
      </Alert>
    );
  else if (preview.isPending)
    body = (
      <div className="flex h-48 items-center justify-center">
        <PageLoader />
      </div>
    );
  else if (preview.isError)
    body = (
      <Alert variant="danger">
        <AlertDescription>
          Couldn&apos;t load what applying would change. Close this panel and try again.
        </AlertDescription>
      </Alert>
    );
  else if (!projects.length)
    body = (
      <Empty className="border border-dashed">
        <EmptyHeader>
          <EmptyTitle>No projects have been created from this template yet</EmptyTitle>
        </EmptyHeader>
      </Empty>
    );
  else
    body = (
      <>
        <p className="text-sm text-label">
          {count(changing, "project")} will change
          {failing > 0 && `, ${count(failing, "project")} will fail`}, and{" "}
          {count(projects.length - changing - failing, "project")} already{" "}
          {projects.length - changing - failing === 1 ? "matches" : "match"} the template.
        </p>
        {projects.map((project) => (
          <PreviewProject key={project.projectId} project={project} />
        ))}
      </>
    );

  return (
    <Sheet open={isOpen} onOpenChange={onOpenChange}>
      <SheetContent size="form" className="gap-0" isPending={isApplying}>
        <SheetHeader>
          <SheetTitle>Review and Apply {templateName}</SheetTitle>
          <SheetDescription>
            Applying updates each linked project to match this template. Items removed from the
            template stay in projects as their own, and removing a user from the template
            doesn&apos;t revoke their project access.
          </SheetDescription>
        </SheetHeader>
        <div className="flex flex-1 flex-col gap-3 overflow-y-auto p-4">{body}</div>
        <SheetFooter className="justify-end border-t">
          <SheetClose asChild>
            <Button variant="ghost">Cancel</Button>
          </SheetClose>
          <Button
            variant="project"
            isPending={isApplying}
            isDisabled={hasConflict || !preview.isSuccess || !projects.length}
            onClick={onApply}
          >
            Apply to All Linked Projects
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
};
