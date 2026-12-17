import { useEffect, useMemo, useRef, useState } from "react";
import { useBlocker } from "@tanstack/react-router";
import { formatDistanceToNow } from "date-fns";
import { ChevronLeft, Pencil, Trash2 } from "lucide-react";

import { createNotification } from "@app/components/notifications";
import {
  Alert,
  AlertAction,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  ConfirmationAlertDialog,
  DiscardChangesAlertDialog,
  Empty,
  EmptyHeader,
  EmptyTitle,
  PageLoader,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from "@app/components/v3";
import { PageHeader } from "@app/components/v3/platform";
import {
  OrgPermissionActions,
  OrgPermissionProjectTemplateActions,
  OrgPermissionSubjects,
  useOrgPermission,
  useSubscription
} from "@app/context";
import { getProjectTitle } from "@app/helpers/project";
import {
  countTemplateV2Changes,
  draftToTemplateV2Input,
  isTemplateV2ConflictError,
  templateV2EnvironmentErrors,
  platformTemplateRoles,
  TEMPLATE_V2_APPLY_START_WINDOW_MS,
  TemplateV2SyncStatus,
  templateV2SyncStatus,
  templateV2ToDraft,
  TProjectTemplateV2Draft,
  TSectionUpdate,
  TTemplateV2SectionKey
} from "@app/helpers/projectTemplateV2";
import { usePopUp } from "@app/hooks";
import { ProjectType } from "@app/hooks/api/projects/types";
import {
  TProjectTemplateV2,
  useApplyProjectTemplateV2,
  useDeleteProjectTemplateV2,
  useGetProjectTemplateV2ById,
  useListProjectTemplateV2LinkedProjects,
  useUpdateProjectTemplateV2
} from "@app/hooks/api/projectTemplatesV2";

import { TemplateV2ApplySheet } from "./components/TemplateV2ApplySheet";
import { TemplateV2EnvironmentsSection } from "./components/TemplateV2EnvironmentsSection";
import { TemplateV2IdentitiesSection } from "./components/TemplateV2IdentitiesSection";
import {
  isRetryableSyncStatus,
  TemplateV2LinkedProjects,
  TemplateV2RetryButton
} from "./components/TemplateV2LinkedProjects";
import {
  TemplateV2GroupsSection,
  TemplateV2UsersSection
} from "./components/TemplateV2MembersSections";
import { TemplateV2RolesSection } from "./components/TemplateV2RolesSection";
import { ProjectTemplateV2DetailsModal } from "./ProjectTemplateV2DetailsModal";

type EditorProps = {
  template: TProjectTemplateV2;
  onBack: () => void;
  onReload: () => void;
};

const findBlockingProblem = (draft: TProjectTemplateV2Draft, withEnvironments: boolean) => {
  if (
    withEnvironments &&
    draft.environments.items.some((env) =>
      Object.values(templateV2EnvironmentErrors(draft.environments.items, env)).some(Boolean)
    )
  )
    return "Fix the environment names and slugs first";
  const members = [...draft.users.items, ...draft.groups.items, ...draft.identities.items];
  if (members.some((member) => !member.missing && member.roles.length === 0))
    return "Give every user, group and machine identity at least one role";
  return undefined;
};

// When this page last started an apply, overall and per retried project. Statuses read it to show those projects as
// applying until the background run picks them up, and it re-renders the page once that window ends.
const useApplyRequests = () => {
  const [requests, setRequests] = useState<{
    all: number | null;
    byProject: Record<string, number>;
  }>({ all: null, byProject: {} });
  const [, setWindowEnded] = useState(0);
  const latest = Math.max(requests.all ?? 0, ...Object.values(requests.byProject));

  useEffect(() => {
    if (!latest) return undefined;
    const timer = setTimeout(
      () => setWindowEnded((tick) => tick + 1),
      latest + TEMPLATE_V2_APPLY_START_WINDOW_MS - Date.now()
    );
    return () => clearTimeout(timer);
  }, [latest]);

  return {
    requestedAtFor: (projectId: string) =>
      Math.max(requests.all ?? 0, requests.byProject[projectId] ?? 0) || null,
    isWithinStartWindow: Boolean(latest) && Date.now() - latest < TEMPLATE_V2_APPLY_START_WINDOW_MS,
    markAll: () => setRequests((prev) => ({ ...prev, all: Date.now() })),
    markProject: (projectId: string) =>
      setRequests((prev) => ({
        ...prev,
        byProject: { ...prev.byProject, [projectId]: Date.now() }
      }))
  };
};

const ProjectTemplateV2Editor = ({ template, onBack, onReload }: EditorProps) => {
  const { permission } = useOrgPermission();
  const { subscription } = useSubscription();
  const savedDraft = useMemo(() => templateV2ToDraft(template), [template]);
  const [draft, setDraft] = useState(savedDraft);
  const [hasConflict, setHasConflict] = useState(false);
  const [hasTriedSaving, setHasTriedSaving] = useState(false);
  const [hasApplyConflict, setHasApplyConflict] = useState(false);
  const [retryingProjectId, setRetryingProjectId] = useState<string>();
  const leaving = useRef(false);
  const updateTemplate = useUpdateProjectTemplateV2();
  const deleteTemplate = useDeleteProjectTemplateV2();
  const applyTemplate = useApplyProjectTemplateV2();
  const applyRequests = useApplyRequests();
  const { data: linkedProjectsData, isPending: isLoadingLinkedProjects } =
    useListProjectTemplateV2LinkedProjects(
      { templateId: template.id },
      { keepPolling: applyRequests.isWithinStartWindow }
    );
  const { popUp, handlePopUpOpen, handlePopUpToggle, handlePopUpClose } = usePopUp([
    "editDetails",
    "deleteTemplate",
    "reviewApply"
  ] as const);

  // After a downgrade the template stays readable and deletable; only editing needs the plan.
  const canEdit =
    Boolean(subscription?.projectTemplates) &&
    permission.can(OrgPermissionActions.Edit, OrgPermissionSubjects.ProjectTemplates);
  const canDelete = permission.can(
    OrgPermissionActions.Delete,
    OrgPermissionSubjects.ProjectTemplates
  );
  // A save resets the draft to the saved template, so edits made while it runs would be lost.
  const canEditSections = canEdit && !updateTemplate.isPending;
  const withEnvironments = template.type === ProjectType.SecretManager;
  const changeCount = countTemplateV2Changes(savedDraft, draft);
  const blockingProblem = findBlockingProblem(draft, withEnvironments);

  const blocker = useBlocker({
    shouldBlockFn: ({ current, next }) =>
      !leaving.current && changeCount > 0 && current.pathname !== next.pathname,
    enableBeforeUnload: changeCount > 0,
    withResolver: true
  });

  // Applying reaches every linked project, so it needs its own permission on top of the plan.
  const canApply =
    Boolean(subscription?.projectTemplates) &&
    permission.can(
      OrgPermissionProjectTemplateActions.Apply,
      OrgPermissionSubjects.ProjectTemplates
    );
  const applyDisabledReason = changeCount > 0 ? "Save your changes before applying" : undefined;
  const linkedProjects = (linkedProjectsData?.projects ?? []).map((project) => ({
    ...project,
    syncStatus: templateV2SyncStatus(
      project,
      template.revision,
      applyRequests.requestedAtFor(project.projectId)
    )
  }));
  const behindCount = linkedProjects.filter(
    (project) => project.syncStatus === TemplateV2SyncStatus.Behind
  ).length;
  const failedProjects = linkedProjects.filter(
    (project) => project.syncStatus === TemplateV2SyncStatus.Failed
  );
  const { upToDate, behind, applying, failed } = template.syncSummary;
  const linkedCount = linkedProjectsData?.totalCount ?? upToDate + behind + applying + failed;
  const draftRoles = draft.roles.items;
  const roleOptions = useMemo(
    () => [
      ...platformTemplateRoles(template.type),
      ...draftRoles.map(({ slug, name }) => ({ slug, name }))
    ],
    [template.type, draftRoles]
  );

  // Stable per section, so memoized rows don't re-render when another part of the draft changes.
  const sectionChange = useMemo(() => {
    const forSection =
      <K extends TTemplateV2SectionKey>(key: K) =>
      (next: TSectionUpdate<K>) =>
        setDraft((prev) => ({
          ...prev,
          [key]: typeof next === "function" ? next(prev[key]) : next
        }));
    return {
      environments: forSection("environments"),
      roles: forSection("roles"),
      users: forSection("users"),
      groups: forSection("groups"),
      identities: forSection("identities")
    };
  }, []);

  const handleSave = async () => {
    if (blockingProblem) {
      setHasTriedSaving(true);
      return;
    }
    try {
      await updateTemplate.mutateAsync({
        templateId: template.id,
        revision: template.revision,
        name: draft.name,
        description: draft.description.trim() || null,
        ...draftToTemplateV2Input(draft, { withEnvironments })
      });
      createNotification({ text: `Saved project template "${draft.name}"`, type: "success" });
    } catch (error) {
      if (isTemplateV2ConflictError(error)) setHasConflict(true);
    }
  };

  const handleDelete = async () => {
    await deleteTemplate.mutateAsync({ templateId: template.id });
    createNotification({ text: `Deleted project template "${template.name}"`, type: "success" });
    leaving.current = true;
    onBack();
  };

  const handleApply = async () => {
    try {
      await applyTemplate.mutateAsync({ templateId: template.id, revision: template.revision });
      applyRequests.markAll();
      handlePopUpClose("reviewApply");
      createNotification({
        text: `Applying "${template.name}" to its linked projects`,
        type: "success"
      });
    } catch (error) {
      if (isTemplateV2ConflictError(error)) setHasApplyConflict(true);
    }
  };

  const handleRetry = async (projectId: string) => {
    setRetryingProjectId(projectId);
    try {
      await applyTemplate.mutateAsync({
        templateId: template.id,
        revision: template.revision,
        projectId
      });
      applyRequests.markProject(projectId);
    } catch (error) {
      if (isTemplateV2ConflictError(error)) setHasApplyConflict(true);
    } finally {
      setRetryingProjectId(undefined);
    }
  };

  const reviewButton = (
    <Button
      variant="outline"
      isDisabled={Boolean(applyDisabledReason)}
      onClick={() => handlePopUpOpen("reviewApply")}
    >
      Review and Apply
    </Button>
  );
  const reviewAction = applyDisabledReason ? (
    <Tooltip>
      <TooltipTrigger asChild>
        <span>{reviewButton}</span>
      </TooltipTrigger>
      <TooltipContent>{applyDisabledReason}</TooltipContent>
    </Tooltip>
  ) : (
    reviewButton
  );

  return (
    <>
      <Button
        variant="ghost"
        type="button"
        onClick={onBack}
        className="mb-2 px-0 text-label hover:bg-transparent hover:text-foreground"
      >
        <ChevronLeft className="size-4" />
        Back to Templates
      </Button>
      <PageHeader
        scope={template.type}
        title={draft.name}
        description={
          <>
            {getProjectTitle(template.type)}
            {draft.description && (
              <>
                <span className="px-2 text-surface-selected">&bull;</span>
                {draft.description}
              </>
            )}
            <span className="px-2 text-surface-selected">&bull;</span>
            {linkedCount} linked project{linkedCount === 1 ? "" : "s"}
            <span className="px-2 text-surface-selected">&middot;</span>
            {template.lastAppliedAt
              ? `applied ${formatDistanceToNow(new Date(template.lastAppliedAt), { addSuffix: true })}`
              : "never applied"}
          </>
        }
      >
        {canEdit && changeCount > 0 && (
          <>
            <Badge variant="warning">
              {changeCount} unsaved change{changeCount === 1 ? "" : "s"}
            </Badge>
            <Button variant="ghost" onClick={() => setDraft(savedDraft)}>
              Discard
            </Button>
          </>
        )}
        {canEdit && (
          <Button
            variant="project"
            isPending={updateTemplate.isPending}
            isDisabled={changeCount === 0 || hasConflict}
            onClick={handleSave}
          >
            Save
          </Button>
        )}
        {canApply && linkedCount > 0 && behindCount === 0 && reviewAction}
        <Button
          variant="outline"
          isDisabled={!canEdit}
          onClick={() => handlePopUpOpen("editDetails")}
        >
          <Pencil className="size-4" />
          Edit Details
        </Button>
        <Button
          variant="danger"
          isDisabled={!canDelete}
          onClick={() => handlePopUpOpen("deleteTemplate")}
        >
          <Trash2 className="size-4" />
          Delete Template
        </Button>
      </PageHeader>
      {hasConflict && (
        <Alert variant="warning" className="mb-4">
          <AlertTitle>Someone else changed this template</AlertTitle>
          <AlertDescription>
            It was saved by someone else after you loaded it. Reload it to get the latest version,
            then make your changes again.
          </AlertDescription>
          <AlertAction>
            <Button variant="outline" onClick={onReload}>
              Reload
            </Button>
          </AlertAction>
        </Alert>
      )}
      {blockingProblem && hasTriedSaving && (
        <Alert variant="danger" className="mb-4">
          <AlertDescription>{blockingProblem} before you save.</AlertDescription>
        </Alert>
      )}
      {hasApplyConflict && !hasConflict && (
        <Alert variant="warning" className="mb-4">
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
      )}
      {behindCount > 0 && (
        <Alert variant="warning" className="mb-4">
          <AlertTitle>
            {behindCount} linked project{behindCount === 1 ? " is" : "s are"} behind this template
          </AlertTitle>
          <AlertDescription>
            Saved changes reach linked projects only when you apply the template.
          </AlertDescription>
          {canApply && <AlertAction>{reviewAction}</AlertAction>}
        </Alert>
      )}
      {failedProjects.length > 0 && (
        <Alert variant="danger" className="mb-4">
          <AlertTitle>
            The template couldn&apos;t be applied to {failedProjects.length} project
            {failedProjects.length === 1 ? "" : "s"}
          </AlertTitle>
          <AlertDescription>
            <ul className="mt-1 flex w-full flex-col gap-2">
              {failedProjects.map((project) => (
                <li key={project.projectId} className="flex items-start justify-between gap-4">
                  <span>
                    <span className="font-medium">{project.projectName}</span>
                    {project.lastError && `: ${project.lastError}`}
                  </span>
                  {canApply && isRetryableSyncStatus(project.syncStatus) && (
                    <TemplateV2RetryButton
                      project={project}
                      isPending={retryingProjectId === project.projectId}
                      disabledReason={applyDisabledReason}
                      onRetry={handleRetry}
                    />
                  )}
                </li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      )}
      <Tabs defaultValue="template">
        <TabsList variant="project" className="mb-4">
          <TabsTrigger value="template">Template</TabsTrigger>
          <TabsTrigger value="linked-projects">Linked Projects ({linkedCount})</TabsTrigger>
        </TabsList>
        <TabsContent value="template">
          <div className="flex flex-col gap-6 pb-8">
            {withEnvironments && (
              <TemplateV2EnvironmentsSection
                section={draft.environments}
                onChange={sectionChange.environments}
                isEditable={canEditSections}
                environmentLimit={subscription.environmentLimit}
                showErrors={hasTriedSaving}
              />
            )}
            <TemplateV2RolesSection
              draft={draft}
              projectType={template.type}
              onChange={sectionChange.roles}
              isEditable={canEditSections}
            />
            <TemplateV2UsersSection
              section={draft.users}
              onChange={sectionChange.users}
              roleOptions={roleOptions}
              isEditable={canEditSections}
            />
            <TemplateV2GroupsSection
              section={draft.groups}
              onChange={sectionChange.groups}
              roleOptions={roleOptions}
              isEditable={canEditSections}
            />
            <TemplateV2IdentitiesSection
              section={draft.identities}
              onChange={sectionChange.identities}
              roleOptions={roleOptions}
              isEditable={canEditSections}
            />
          </div>
        </TabsContent>
        <TabsContent value="linked-projects" className="pb-8">
          <TemplateV2LinkedProjects
            projects={linkedProjects}
            revision={template.revision}
            isLoading={isLoadingLinkedProjects}
            retryingProjectId={retryingProjectId}
            retryDisabledReason={applyDisabledReason}
            canRetry={canApply}
            onRetry={handleRetry}
          />
        </TabsContent>
      </Tabs>
      <TemplateV2ApplySheet
        isOpen={popUp.reviewApply.isOpen}
        onOpenChange={(isOpen) => handlePopUpToggle("reviewApply", isOpen)}
        templateId={template.id}
        templateName={template.name}
        revision={template.revision}
        isApplying={applyTemplate.isPending && !retryingProjectId}
        hasApplyConflict={hasApplyConflict}
        onApply={handleApply}
        onReload={onReload}
      />
      <DiscardChangesAlertDialog
        open={blocker.status === "blocked"}
        onOpenChange={(isOpen) => {
          if (!isOpen) blocker.reset?.();
        }}
        onDiscard={() => blocker.proceed?.()}
        title="Discard Changes?"
        description="You have unsaved changes to this project template. Leaving this page will discard them."
      />
      <ProjectTemplateV2DetailsModal
        projectType={template.type}
        isOpen={popUp.editDetails.isOpen}
        onOpenChange={(isOpen) => handlePopUpToggle("editDetails", isOpen)}
        details={{ name: draft.name, description: draft.description }}
        onSave={({ name, description }) => setDraft((prev) => ({ ...prev, name, description }))}
      />
      <ConfirmationAlertDialog
        isOpen={popUp.deleteTemplate.isOpen}
        title={`Delete ${template.name}?`}
        confirmKey="delete"
        description="Linked projects keep everything they already got from it. This can't be undone."
        onOpenChange={(isOpen) => handlePopUpToggle("deleteTemplate", isOpen)}
        onConfirm={handleDelete}
      />
    </>
  );
};

type Props = {
  templateId: string;
  projectType: ProjectType;
  onBack: () => void;
};

export const ProjectTemplateV2Page = ({ templateId, projectType, onBack }: Props) => {
  const { data: template, isPending, refetch } = useGetProjectTemplateV2ById(templateId);

  let body;
  if (isPending)
    body = (
      <div className="flex h-[60vh] w-full items-center justify-center p-24">
        <PageLoader />
      </div>
    );
  else if (!template || template.type !== projectType)
    body = (
      <Empty className="border border-dashed">
        <EmptyHeader>
          <EmptyTitle>Unable to find project template.</EmptyTitle>
        </EmptyHeader>
      </Empty>
    );
  else
    body = (
      // A new revision (a save, or a reload after a conflict) starts a fresh draft.
      <ProjectTemplateV2Editor
        key={`${template.id}:${template.revision}`}
        template={template}
        onBack={onBack}
        onReload={() => refetch()}
      />
    );

  return (
    <>
      <link rel="icon" href="/infisical.ico" />
      <div className="mx-auto w-full max-w-8xl bg-page text-foreground-inverse">{body}</div>
    </>
  );
};
