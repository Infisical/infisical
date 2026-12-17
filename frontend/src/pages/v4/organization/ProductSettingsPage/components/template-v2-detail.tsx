import { useMemo, useRef, useState } from "react";
import { useDiscardChangesGuard } from "@infisical/cipher/hooks/use-discard-changes-guard";
import { Alert } from "@infisical/cipher/ui/alert";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  DiscardChangesAlertDialog
} from "@infisical/cipher/ui/alert-dialog";
import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { FloatingActionBar } from "@infisical/cipher/ui/floating-action-bar";
import { Inline, Stack } from "@infisical/cipher/ui/layout";
import { PageHeader } from "@infisical/cipher/ui/page-header";
import { Sheet, SheetContent } from "@infisical/cipher/ui/sheet";
import { TooltipProvider } from "@infisical/cipher/ui/tooltip";
import { useBlocker, useSearch } from "@tanstack/react-router";

import { PageTitle } from "@app/components/PageTitle";
import {
  OrgPermissionActions,
  OrgPermissionSubjects
} from "@app/context/OrgPermissionContext/types";
import {
  countTemplateV2Changes,
  draftToTemplateV2Document,
  isTemplateV2ConflictError,
  newDraftKey,
  type TProjectTemplateV2Draft,
  templateV2EnvironmentErrors,
  templateV2RoleProblem,
  templateV2RoleUsage,
  templateV2ToDraft
} from "@app/helpers/projectTemplateV2";
import { ProjectType } from "@app/hooks/api/projects/types";
import type { TProjectTemplateV2 } from "@app/hooks/api/projectTemplatesV2";
import type { TProjectRole } from "@app/hooks/api/roles/types";
import { ProjectTypePermissionSubjects } from "@app/pages/project/RoleDetailsBySlugPage/components/ProjectRoleModifySection.utils";

import { useOrgId, useOrgPermission } from "../../../access/permissions";
import { KMS_KEY_SUBJECTS, PROJECT_SUBJECTS } from "../../../access/roles/catalog";
import { projectToApi } from "../../../access/roles/permissions-model";
import { RoleEditor } from "../../../access/roles/role-detail";
import { failed, saved, toast } from "../../../access/toast";
import { AccessRestricted, orgPermission, RESTRICTED } from "../../../access/ui";
import { useV4Adapter } from "../../../data/adapters";
import { useGo } from "../../../links";
import { productOf } from "../../../shell/navigation";
import { PageLoader } from "../../../shell/project-gate";
import { TemplateV2DetailsDialog } from "./template-v2-details-dialog";
import {
  type SectionProps,
  TemplateV2EnvironmentsCard,
  TemplateV2GroupsCard,
  TemplateV2IdentitiesCard,
  TemplateV2RolesCard,
  TemplateV2UsersCard
} from "./template-v2-sections";

import styles from "./product-settings.module.css";

type Links = { back: string; backLabel: string; template: string };

const roleLink = (templateHref: string, key: string) =>
  `${templateHref}?role=${encodeURIComponent(key)}`;

const KMS_TEMPLATE_SUBJECTS = [...PROJECT_SUBJECTS, ...KMS_KEY_SUBJECTS].filter(
  (subject) =>
    (ProjectTypePermissionSubjects[ProjectType.KMS] as Record<string, boolean>)[subject.subject]
);

const pendingNoun = (count: number) => (count === 1 ? "pending change" : "pending changes");

const TemplateV2RoleEditor = ({
  template,
  draft,
  roleKey,
  canEdit,
  links,
  onChange,
  onDirtyChange
}: {
  template: TProjectTemplateV2;
  draft: TProjectTemplateV2Draft;
  roleKey: string;
  canEdit: boolean;
  links: Links;
  onChange: (draft: TProjectTemplateV2Draft) => void;
  onDirtyChange: (dirty: boolean) => void;
}) => {
  const go = useGo();
  const role = draft.roles.items.find((item) => item.key === roleKey);
  if (!role)
    return (
      <EmptyState
        icon="lock"
        title="Role not found"
        description="This role may have been removed from the template."
        actions={
          <Button variant="outline" icon="chev-left" asChild>
            <a href={links.template}>Back to template</a>
          </Button>
        }
      />
    );
  const setRoles = (items: TProjectTemplateV2Draft["roles"]["items"]) =>
    onChange({ ...draft, roles: { ...draft.roles, items } });
  const editorRole: TProjectRole = {
    id: role.key,
    name: role.name,
    slug: role.slug,
    permissions: role.permissions,
    projectId: "",
    description: null,
    createdAt: template.createdAt,
    updatedAt: template.updatedAt
  };
  return (
    <RoleEditor
      key={role.key}
      layout="sheet"
      onDirtyChange={onDirtyChange}
      scope="project"
      role={editorRole}
      isCustom
      isDefault={false}
      taken={draft.roles.items.map((item) => item.slug)}
      backHref={links.template}
      backLabel={draft.name}
      describable={false}
      projectType={template.type}
      subjects={template.type === ProjectType.KMS ? KMS_TEMPLATE_SUBJECTS : undefined}
      can={{ edit: canEdit, create: canEdit, delete: canEdit }}
      references={{ environments: draft.environments.items.map((item) => item.slug) }}
      vaultConnections={[]}
      savePermissions={async (permissions) => {
        setRoles(
          draft.roles.items.map((item) =>
            item.key === role.key ? { ...item, permissions: projectToApi(permissions) } : item
          )
        );
        toast({
          tone: "ok",
          title: "Policies added to the template",
          description: "Save the template to keep them."
        });
      }}
      update={async ({ name, slug }) => {
        const problem = templateV2RoleProblem(template.type, draft, { key: role.key, name, slug });
        if (problem) {
          failed(problem.message);
          return false;
        }
        setRoles(
          draft.roles.items.map((item) => (item.key === role.key ? { ...item, name, slug } : item))
        );
        return true;
      }}
      duplicate={async ({ name, slug }) => {
        const problem = templateV2RoleProblem(template.type, draft, { name, slug });
        if (problem) {
          failed(problem.message);
          return false;
        }
        const key = newDraftKey();
        setRoles([...draft.roles.items, { key, name, slug, permissions: role.permissions }]);
        go(roleLink(links.template, key));
        return true;
      }}
      remove={async () => {
        const usage = templateV2RoleUsage(draft, role.slug);
        if (usage.length) {
          failed(`Can't delete "${role.name}" while it's assigned to ${usage.join(", ")}`);
          return;
        }
        setRoles(draft.roles.items.filter((item) => item.key !== role.key));
        go(links.template);
      }}
    />
  );
};

const TemplateV2Editor = ({
  template: loaded,
  canEdit,
  canDelete,
  links,
  reload
}: {
  template: TProjectTemplateV2;
  canEdit: boolean;
  canDelete: boolean;
  links: Links;
  reload: () => Promise<{ data?: TProjectTemplateV2 }>;
}) => {
  const go = useGo();
  const { role } = useSearch({ strict: false }) as { role?: string };
  const productSettings = useV4Adapter("productSettings");
  const update = productSettings.useUpdateProjectTemplateV2();
  const deleteTemplate = productSettings.useDeleteProjectTemplateV2();
  const [base, setBase] = useState(loaded);
  const [draft, setDraft] = useState(() => templateV2ToDraft(loaded));
  const [conflict, setConflict] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [showErrors, setShowErrors] = useState(false);
  const [editingDetails, setEditingDetails] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const leaving = useRef(false);
  const [roleDirty, setRoleDirty] = useState(false);
  // Closing the role sheet drops the policies the role editor hasn't added to the template yet.
  const roleGuard = useDiscardChangesGuard({
    isDirty: roleDirty,
    onDiscard: () => go(links.template)
  });
  const savedDraft = useMemo(() => templateV2ToDraft(base), [base]);
  const changes = countTemplateV2Changes(savedDraft, draft);
  const withEnvironments = base.type === ProjectType.SecretManager;

  const blocker = useBlocker({
    shouldBlockFn: ({ current, next }) =>
      !leaving.current && changes > 0 && current.pathname !== next.pathname,
    enableBeforeUnload: changes > 0,
    withResolver: true
  });

  const reset = (template: TProjectTemplateV2) => {
    setBase(template);
    setDraft(templateV2ToDraft(template));
    setShowErrors(false);
  };

  const save = async () => {
    if (
      withEnvironments &&
      draft.environments.items.some((row) => {
        const errors = templateV2EnvironmentErrors(draft.environments.items, row);
        return errors.name || errors.slug;
      })
    ) {
      setShowErrors(true);
      failed("Fix the highlighted environments, then save again.");
      return;
    }
    try {
      const next = await update.mutateAsync({
        templateId: base.id,
        revision: base.revision,
        name: draft.name,
        description: draft.description || null,
        ...draftToTemplateV2Document(draft, { withEnvironments })
      });
      reset(next);
      setConflict(false);
      saved(`Project template "${next.name}" saved`);
    } catch (error) {
      if (isTemplateV2ConflictError(error)) {
        setConflict(true);
        return;
      }
      failed("Couldn't save the project template", error);
    }
  };

  const reloadLatest = async () => {
    setReloading(true);
    try {
      const { data } = await reload();
      if (data) reset(data);
      setConflict(false);
    } catch (error) {
      failed("Couldn't reload the project template", error);
    } finally {
      setReloading(false);
    }
  };

  const remove = async () => {
    try {
      await deleteTemplate.mutateAsync({ templateId: base.id });
      saved(`Project template "${base.name}" deleted`);
      leaving.current = true;
      go(links.back);
    } catch (error) {
      failed("Failed to delete project template", error);
    }
  };

  // A save resets the draft to the saved template, so edits made while it runs would be lost.
  const sectionProps: SectionProps = {
    draft,
    projectType: base.type,
    canEdit: canEdit && !update.isPending,
    onChange: setDraft
  };

  return (
    <>
      <Stack gap={24}>
        <PageHeader
          breadcrumb={[{ label: links.backLabel, link: go.link(links.back) }]}
          title={draft.name}
          badges={<Badge tone="soft">{productOf(base.type).label}</Badge>}
          description={draft.description || undefined}
          actions={
            <Inline gap={8}>
              <Button
                variant="outline"
                icon="pencil"
                disabledReason={canEdit ? undefined : RESTRICTED}
                onClick={() => setEditingDetails(true)}
              >
                Edit details
              </Button>
              <Button
                variant="outline"
                icon="trash"
                disabledReason={canDelete ? undefined : RESTRICTED}
                onClick={() => setDeleting(true)}
              >
                Delete template
              </Button>
            </Inline>
          }
        />
        {conflict && (
          <Alert
            tone="warn"
            title="Someone else changed this template"
            actions={
              <Button
                variant="outline"
                size="xs"
                icon="sync"
                loading={reloading}
                onClick={reloadLatest}
              >
                Reload
              </Button>
            }
          >
            {`Project template "${base.name}" was changed by someone else after you loaded it. Reload it to get the latest version, then make your changes again.`}
          </Alert>
        )}
        {withEnvironments && (
          <TemplateV2EnvironmentsCard {...sectionProps} showErrors={showErrors} />
        )}
        <TemplateV2RolesCard {...sectionProps} roleHref={(key) => roleLink(links.template, key)} />
        <TemplateV2UsersCard {...sectionProps} />
        <TemplateV2GroupsCard {...sectionProps} />
        <TemplateV2IdentitiesCard {...sectionProps} />
      </Stack>
      <Sheet open={Boolean(role)} onOpenChange={(open) => !open && roleGuard.requestDiscard()}>
        <SheetContent size="xl">
          {role && (
            <TemplateV2RoleEditor
              template={base}
              draft={draft}
              roleKey={role}
              canEdit={canEdit}
              links={links}
              onChange={setDraft}
              onDirtyChange={setRoleDirty}
            />
          )}
        </SheetContent>
      </Sheet>
      <DiscardChangesAlertDialog {...roleGuard.discardDialogProps} />
      {/* The role editor keeps unsaved policies of its own, so the template is saved only from the template page. */}
      {!role && (
        <div className={styles.fabDock} data-active={changes > 0 || undefined}>
          <FloatingActionBar
            label="Pending change actions"
            count={changes}
            noun={pendingNoun(changes)}
            clearLabel="Discard changes"
            onClear={() => setDiscarding(true)}
            actions={[
              {
                label: "Save",
                icon: "check",
                loading: update.isPending,
                disabledReason: canEdit ? undefined : RESTRICTED,
                onClick: save
              }
            ]}
          />
        </div>
      )}
      {editingDetails && (
        <TemplateV2DetailsDialog
          title="Edit template details"
          completeLabel="Done"
          initial={{ name: draft.name, description: draft.description }}
          onOpenChange={setEditingDetails}
          onSubmit={async ({ name, description }) => {
            setDraft({ ...draft, name, description });
            return true;
          }}
        />
      )}
      <AlertDialog open={discarding} onOpenChange={setDiscarding}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Discard changes?</AlertDialogTitle>
            <AlertDialogDescription>
              {`Your ${changes} ${pendingNoun(changes)} to this template will be lost.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep editing</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                reset(base);
                setDiscarding(false);
              }}
            >
              Discard changes
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <AlertDialog open={deleting} onOpenChange={setDeleting}>
        <AlertDialogContent tone="danger" confirmText="delete">
          <AlertDialogHeader>
            <AlertDialogTitle>{`Delete "${base.name}"?`}</AlertDialogTitle>
            <AlertDialogDescription>
              Linked projects keep everything the template created. This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={remove}>
              Delete template
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <DiscardChangesAlertDialog
        open={blocker.status === "blocked"}
        onOpenChange={(next) => {
          if (!next) blocker.reset?.();
        }}
        onDiscard={() => blocker.proceed?.()}
        description="You have unsaved changes to this project template. Leaving this page will discard them."
      />
    </>
  );
};

export const TemplateV2Detail = ({
  templateId,
  projectType,
  links
}: {
  templateId: string;
  projectType: ProjectType;
  links: Links;
}) => {
  const { permission, isPending: permissionPending } = useOrgPermission();
  const productSettings = useV4Adapter("productSettings");
  const { data: subscription, isPending: subscriptionPending } =
    productSettings.useSubscription(useOrgId());
  const inPlan = Boolean(subscription?.projectTemplates);
  const canRead = permission.can(OrgPermissionActions.Read, OrgPermissionSubjects.ProjectTemplates);
  const {
    data: template,
    isPending,
    refetch
  } = productSettings.useProjectTemplateV2(templateId, { enabled: canRead });
  // After a downgrade the template stays readable and deletable; only editing needs the plan.
  const canEdit =
    inPlan && permission.can(OrgPermissionActions.Edit, OrgPermissionSubjects.ProjectTemplates);
  const canDelete = permission.can(
    OrgPermissionActions.Delete,
    OrgPermissionSubjects.ProjectTemplates
  );

  let body;
  if (permissionPending || subscriptionPending || (canRead && isPending))
    body = <PageLoader label="Loading project template" />;
  else if (!canRead)
    body = (
      <AccessRestricted
        missing={[orgPermission(OrgPermissionActions.Read, OrgPermissionSubjects.ProjectTemplates)]}
      />
    );
  else if (!template || template.type !== projectType)
    body = (
      <EmptyState
        icon="layout-grid"
        title="Project template not found"
        description="This template may have been deleted."
        actions={
          <Button variant="outline" icon="chev-left" asChild>
            <a href={links.back}>{links.backLabel}</a>
          </Button>
        }
      />
    );
  else
    body = (
      <TemplateV2Editor
        key={template.id}
        template={template}
        canEdit={canEdit}
        canDelete={canDelete}
        links={links}
        reload={refetch}
      />
    );

  return (
    <TooltipProvider>
      <PageTitle title="Project Template" />
      {body}
    </TooltipProvider>
  );
};
