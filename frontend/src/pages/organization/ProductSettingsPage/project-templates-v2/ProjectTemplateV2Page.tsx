import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useBlocker } from "@tanstack/react-router";
import { ChevronLeft, Pencil, Trash2 } from "lucide-react";

import { ProjectTemplatesUpgradeIntent, UpgradeGate } from "@app/components/license/UpgradeGate";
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
  PageLoader
} from "@app/components/v3";
import { PageHeader } from "@app/components/v3/platform";
import {
  OrgPermissionActions,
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
  templateV2ToDraft,
  TProjectTemplateV2Draft,
  TSectionUpdate,
  TTemplateV2SectionKey
} from "@app/helpers/projectTemplateV2";
import { usePopUp } from "@app/hooks";
import { ProjectType } from "@app/hooks/api/projects/types";
import {
  TProjectTemplateV2,
  useDeleteProjectTemplateV2,
  useGetProjectTemplateV2ById,
  useUpdateProjectTemplateV2
} from "@app/hooks/api/projectTemplatesV2";

import { TemplateV2EnvironmentsSection } from "./components/TemplateV2EnvironmentsSection";
import { TemplateV2IdentitiesSection } from "./components/TemplateV2IdentitiesSection";
import {
  TemplateV2GroupsSection,
  TemplateV2UsersSection
} from "./components/TemplateV2MembersSections";
import { TemplateV2RolesSection } from "./components/TemplateV2RolesSection";
import { ProjectTemplateV2DetailsModal } from "./ProjectTemplateV2DetailsModal";

type EditorProps = {
  template: TProjectTemplateV2;
  onBack: () => void;
  onReload: () => Promise<{ data?: TProjectTemplateV2 }>;
};

const findBlockingProblem = (draft: TProjectTemplateV2Draft) => {
  if (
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

const ProjectTemplateV2Editor = ({ template, onBack, onReload }: EditorProps) => {
  const { permission } = useOrgPermission();
  const { subscription } = useSubscription();
  // The revision the draft is based on. The loaded template can move past it when someone else saves.
  const [base, setBase] = useState(template);
  const savedDraft = useMemo(() => templateV2ToDraft(base), [base]);
  const [draft, setDraft] = useState(savedDraft);
  const [hasConflict, setHasConflict] = useState(false);
  const [hasTriedSaving, setHasTriedSaving] = useState(false);
  const [isReloading, setIsReloading] = useState(false);
  const updateTemplate = useUpdateProjectTemplateV2();
  const deleteTemplate = useDeleteProjectTemplateV2();
  const { popUp, handlePopUpOpen, handlePopUpToggle } = usePopUp([
    "editDetails",
    "deleteTemplate",
    "upgradePlan"
  ] as const);

  // After a downgrade the template stays readable and deletable; only editing needs the plan.
  const hasEditPermission =
    !base.isDefault &&
    permission.can(OrgPermissionActions.Edit, OrgPermissionSubjects.ProjectTemplates);
  const canEdit = hasEditPermission && Boolean(subscription?.projectTemplates);
  // Someone who may edit but whose plan lacks templates gets the upgrade prompt instead of controls that do nothing.
  const openUpgrade =
    hasEditPermission && !canEdit ? () => handlePopUpOpen("upgradePlan") : undefined;
  const canDelete =
    !base.isDefault &&
    permission.can(OrgPermissionActions.Delete, OrgPermissionSubjects.ProjectTemplates);
  // A save resets the draft to the saved template, so edits made while it runs would be lost.
  const canEditSections = canEdit && !updateTemplate.isPending;
  const changeCount = countTemplateV2Changes(savedDraft, draft);
  const blockingProblem = findBlockingProblem(draft);
  const draftRoles = draft.roles.items;
  const roleOptions = useMemo(
    () => [
      ...platformTemplateRoles(ProjectType.SecretManager),
      ...draftRoles.map(({ slug, name }) => ({ slug, name }))
    ],
    [draftRoles]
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

  const reset = useCallback((next: TProjectTemplateV2) => {
    setBase(next);
    setDraft(templateV2ToDraft(next));
    setHasConflict(false);
    setHasTriedSaving(false);
  }, []);

  // A newer revision replaces the draft only when that loses nothing: no unsaved changes, or a draft that already
  // matches it (the save that just made it). Otherwise the draft stays and the conflict shows.
  useEffect(() => {
    if (template.revision === base.revision) return;
    const isDraftKept =
      changeCount > 0 && countTemplateV2Changes(templateV2ToDraft(template), draft) > 0;
    if (isDraftKept) setHasConflict(true);
    else reset(template);
  }, [template, base.revision, changeCount, draft, reset]);

  const handleSave = async () => {
    if (blockingProblem) {
      setHasTriedSaving(true);
      return;
    }
    try {
      const saved = await updateTemplate.mutateAsync({
        templateId: base.id,
        revision: base.revision,
        name: draft.name,
        description: draft.description.trim() || null,
        ...draftToTemplateV2Input(draft, { withEnvironments: true })
      });
      reset(saved);
      createNotification({ text: `Saved project template "${saved.name}"`, type: "success" });
    } catch (error) {
      if (isTemplateV2ConflictError(error)) setHasConflict(true);
    }
  };

  const handleReload = async () => {
    setIsReloading(true);
    try {
      const { data } = await onReload();
      if (data) reset(data);
    } finally {
      setIsReloading(false);
    }
  };

  // Leaving after a delete discards nothing worth keeping.
  const leaving = useRef(false);
  const blocker = useBlocker({
    shouldBlockFn: ({ current, next }) =>
      !leaving.current && changeCount > 0 && current.pathname !== next.pathname,
    enableBeforeUnload: changeCount > 0,
    withResolver: true
  });

  const handleDelete = async () => {
    await deleteTemplate.mutateAsync({ templateId: base.id });
    createNotification({ text: `Deleted project template "${base.name}"`, type: "success" });
    leaving.current = true;
    onBack();
  };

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
        scope={ProjectType.SecretManager}
        title={draft.name}
        description={
          <>
            {getProjectTitle(ProjectType.SecretManager)}
            {draft.description && (
              <>
                <span className="px-2 text-surface-selected">&bull;</span>
                {draft.description}
              </>
            )}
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
        {base.isDefault ? (
          <Badge variant="neutral">Built-in</Badge>
        ) : (
          <>
            <Button
              variant="outline"
              isDisabled={!canEdit && !openUpgrade}
              onClick={openUpgrade ?? (() => handlePopUpOpen("editDetails"))}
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
          </>
        )}
      </PageHeader>
      {base.isDefault && (
        <Alert variant="info" className="mb-4">
          <AlertTitle>Infisical&apos;s built-in template</AlertTitle>
          <AlertDescription>
            Projects created without a template get this setup. It can&apos;t be changed: create a
            template to use a different setup.
          </AlertDescription>
        </Alert>
      )}
      {hasConflict && (
        <Alert variant="warning" className="mb-4">
          <AlertTitle>Someone else changed this template</AlertTitle>
          <AlertDescription>
            It was saved by someone else after you loaded it. Reload it to get the latest version,
            then make your changes again.
          </AlertDescription>
          <AlertAction>
            <Button variant="outline" isPending={isReloading} onClick={handleReload}>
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
      <div className="flex flex-col gap-6 pb-8">
        <TemplateV2EnvironmentsSection
          section={draft.environments}
          onChange={sectionChange.environments}
          isEditable={canEditSections}
          onUpgrade={openUpgrade}
          environmentLimit={subscription.environmentLimit}
          showErrors={hasTriedSaving}
        />
        <TemplateV2RolesSection
          draft={draft}
          saved={savedDraft}
          projectType={ProjectType.SecretManager}
          onChange={sectionChange.roles}
          isEditable={canEditSections}
          onUpgrade={openUpgrade}
        />
        <TemplateV2UsersSection
          section={draft.users}
          onChange={sectionChange.users}
          roleOptions={roleOptions}
          isEditable={canEditSections}
          onUpgrade={openUpgrade}
        />
        <TemplateV2GroupsSection
          section={draft.groups}
          onChange={sectionChange.groups}
          roleOptions={roleOptions}
          isEditable={canEditSections}
          onUpgrade={openUpgrade}
        />
        <TemplateV2IdentitiesSection
          section={draft.identities}
          onChange={sectionChange.identities}
          roleOptions={roleOptions}
          isEditable={canEditSections}
          onUpgrade={openUpgrade}
        />
      </div>
      <ProjectTemplateV2DetailsModal
        isOpen={popUp.editDetails.isOpen}
        onOpenChange={(isOpen) => handlePopUpToggle("editDetails", isOpen)}
        details={{ name: draft.name, description: draft.description }}
        onSave={({ name, description }) => setDraft((prev) => ({ ...prev, name, description }))}
      />
      <ConfirmationAlertDialog
        isOpen={popUp.deleteTemplate.isOpen}
        title={`Delete ${base.name}?`}
        confirmKey="delete"
        description="Linked projects keep everything they already got from it. This can't be undone."
        onOpenChange={(isOpen) => handlePopUpToggle("deleteTemplate", isOpen)}
        onConfirm={handleDelete}
      />
      <DiscardChangesAlertDialog
        open={blocker.status === "blocked"}
        onOpenChange={(open) => {
          if (!open) blocker.reset?.();
        }}
        onDiscard={() => blocker.proceed?.()}
        title="Discard Changes?"
        description="You have unsaved changes to this project template. Leaving this page will discard them."
      />
      <UpgradeGate
        paywallKey="organization.project-templates"
        isOpen={popUp.upgradePlan.isOpen}
        onOpenChange={(isOpen) => handlePopUpToggle("upgradePlan", isOpen)}
        intent={{ ...ProjectTemplatesUpgradeIntent, isEnterpriseFeature: true }}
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
  else if (!template || projectType !== ProjectType.SecretManager)
    body = (
      <Empty className="border border-dashed">
        <EmptyHeader>
          <EmptyTitle>Unable to find project template.</EmptyTitle>
        </EmptyHeader>
      </Empty>
    );
  else
    body = (
      // Keyed by id only: a newer revision must not remount the editor and drop an unsaved draft.
      <ProjectTemplateV2Editor
        key={template.id}
        template={template}
        onBack={onBack}
        onReload={refetch}
      />
    );

  return (
    <>
      <link rel="icon" href="/infisical.ico" />
      <div className="mx-auto w-full max-w-8xl bg-page text-foreground-inverse">{body}</div>
    </>
  );
};
