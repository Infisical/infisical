import { useMemo, useRef, useState } from "react";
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
import { TooltipProvider } from "@infisical/cipher/ui/tooltip";
import { useBlocker, useSearch } from "@tanstack/react-router";

import { ProjectTemplatesUpgradeIntent } from "@app/components/license/UpgradeGate/capability-upgrade-intents";
import { PageTitle } from "@app/components/PageTitle";
import {
  OrgPermissionProjectTemplateActions,
  OrgPermissionSubjects
} from "@app/context/OrgPermissionContext/types";
import {
  countTemplateV2Changes,
  draftToTemplateV2Input,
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

import { useOrgId, useOrgPermission } from "../../../access/permissions";
import { projectToApi } from "../../../access/roles/permissions-model";
import { RoleEditor } from "../../../access/roles/role-detail";
import { failed, saved, toast } from "../../../access/toast";
import { AccessRestricted, orgPermission, RESTRICTED } from "../../../access/ui";
import { useV4Adapter } from "../../../data/adapters";
import { useUpgradeGate } from "../../../license";
import { useGo } from "../../../links";
import { productOf } from "../../../shell/navigation";
import { PageLoader } from "../../../shell/project-gate";
import { TemplateDetailsDialog } from "./template-details-dialog";
import {
  isTemplateV2ProjectApplying,
  TemplateV2ApplyAlerts,
  TemplateV2LinkedProjectsCard,
  TemplateV2ReviewApply
} from "./template-v2-apply";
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

const READ_ONLY = "This is a read-only template";
const NOT_IN_PLAN = "Project templates are not included in your plan";

const roleLink = (templateHref: string, key: string) =>
  `${templateHref}?role=${encodeURIComponent(key)}`;

const applyLink = (templateHref: string) => `${templateHref}?apply=review`;

const pendingNoun = (count: number) => (count === 1 ? "pending change" : "pending changes");

const TemplateV2RoleEditor = ({
  template,
  draft,
  roleKey,
  canEdit,
  readOnlyReason,
  links,
  onChange,
  onDirtyChange
}: {
  template: TProjectTemplateV2;
  draft: TProjectTemplateV2Draft;
  roleKey: string;
  canEdit: boolean;
  readOnlyReason?: string;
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
      scope="project"
      role={editorRole}
      isCustom
      isDefault={false}
      taken={draft.roles.items.map((item) => item.slug)}
      backHref={links.template}
      backLabel={draft.name}
      describable={false}
      projectType={ProjectType.SecretManager}
      can={{ edit: canEdit, create: canEdit, delete: canEdit }}
      readOnlyReason={readOnlyReason}
      onDirtyChange={onDirtyChange}
      savedMessage={null}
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
          title: "Role policies updated",
          description: "Save the template to keep the changes."
        });
      }}
      checkUpdate={({ name, slug }) => {
        const problem = templateV2RoleProblem(
          ProjectType.SecretManager,
          draft,
          { key: role.key, name, slug },
          templateV2ToDraft(template)
        );
        return problem ? { [problem.field]: problem.message } : {};
      }}
      checkDuplicate={({ name, slug }) => {
        const problem = templateV2RoleProblem(ProjectType.SecretManager, draft, { name, slug });
        return problem ? { [problem.field]: problem.message } : {};
      }}
      update={async ({ name, slug }) => {
        setRoles(
          draft.roles.items.map((item) => (item.key === role.key ? { ...item, name, slug } : item))
        );
        return true;
      }}
      duplicate={async ({ name, slug }) => {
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
  isNotInPlan,
  canDelete,
  canApply,
  canViewLinkedProjects,
  links,
  reload
}: {
  template: TProjectTemplateV2;
  canEdit: boolean;
  // The actor may edit, but the plan doesn't include project templates.
  isNotInPlan: boolean;
  canDelete: boolean;
  canApply: boolean;
  canViewLinkedProjects: boolean;
  links: Links;
  reload: () => Promise<{ data?: TProjectTemplateV2 }>;
}) => {
  const go = useGo();
  const { role, apply } = useSearch({ strict: false }) as { role?: string; apply?: string };
  const productSettings = useV4Adapter("productSettings");
  const update = productSettings.useUpdateProjectTemplateV2();
  const deleteTemplate = productSettings.useDeleteProjectTemplateV2();
  const { openUpgradeGate, upgradeGate } = useUpgradeGate();
  const upgrade = isNotInPlan
    ? () =>
        openUpgradeGate({
          intent: { ...ProjectTemplatesUpgradeIntent, isEnterpriseFeature: true },
          paywallKey: "organization.project-templates"
        })
    : undefined;
  const [base, setBase] = useState(loaded);
  const { data: linkedProjects, isPending: linkedProjectsPending } =
    productSettings.useProjectTemplateV2Projects(loaded.id, {
      enabled: !loaded.isDefault && canViewLinkedProjects,
      isApplying: (project) => isTemplateV2ProjectApplying(project, base)
    });
  const [draft, setDraft] = useState(() => templateV2ToDraft(loaded));
  const [conflict, setConflict] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [showErrors, setShowErrors] = useState(false);
  const [editingDetails, setEditingDetails] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const [roleDirty, setRoleDirty] = useState(false);
  const leaving = useRef(false);
  const savedDraft = useMemo(() => templateV2ToDraft(base), [base]);
  const changes = countTemplateV2Changes(savedDraft, draft);

  // A role's rules stay in its editor until its own Save, and opening or leaving a role only changes the search, so
  // those edits block any navigation, not just leaving the template.
  const blocker = useBlocker({
    shouldBlockFn: ({ current, next }) =>
      !leaving.current &&
      ((changes > 0 && current.pathname !== next.pathname) ||
        (roleDirty &&
          (current.pathname !== next.pathname ||
            JSON.stringify(current.search) !== JSON.stringify(next.search)))),
    enableBeforeUnload: changes > 0 || roleDirty,
    withResolver: true
  });

  const reset = (template: TProjectTemplateV2) => {
    setBase(template);
    setDraft(templateV2ToDraft(template));
    setShowErrors(false);
  };

  const save = async (): Promise<boolean> => {
    if (
      draft.environments.items.some((row) => {
        const errors = templateV2EnvironmentErrors(draft.environments.items, row);
        return errors.name || errors.slug;
      })
    ) {
      setShowErrors(true);
      failed("Fix the highlighted environments, then save again.");
      return false;
    }
    try {
      const next = await update.mutateAsync({
        templateId: base.id,
        revision: base.revision,
        name: draft.name,
        description: draft.description || null,
        ...draftToTemplateV2Input(draft, { withEnvironments: true })
      });
      reset(next);
      setConflict(false);
      saved(`Project template "${next.name}" saved`);
      return true;
    } catch (error) {
      if (isTemplateV2ConflictError(error)) {
        setConflict(true);
        return false;
      }
      failed("Couldn't save the project template", error);
      return false;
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
    projectType: ProjectType.SecretManager,
    canEdit: canEdit && !update.isPending,
    readOnlyReason: (base.isDefault && READ_ONLY) || (isNotInPlan ? NOT_IN_PLAN : undefined),
    onUpgrade: upgrade,
    onChange: setDraft
  };

  const projects = linkedProjects ?? [];
  const applyDisabledReason = sectionProps.readOnlyReason ?? (canApply ? undefined : RESTRICTED);
  const reviewApply = () => (upgrade ? upgrade() : go(applyLink(links.template)));

  if (apply && !base.isDefault)
    return (
      <>
        <TemplateV2ReviewApply
          template={base}
          backHref={links.template}
          canApply={canApply}
          applyDisabledReason={sectionProps.readOnlyReason}
          onApplied={async () => {
            // The run's start moves the template's last applied revision and time.
            const { data } = await reload();
            if (data) setBase(data);
            go(links.template);
          }}
        />
        {upgradeGate}
      </>
    );

  return (
    <>
      {role ? (
        <TemplateV2RoleEditor
          template={base}
          draft={draft}
          roleKey={role}
          canEdit={canEdit}
          readOnlyReason={sectionProps.readOnlyReason}
          links={links}
          onChange={setDraft}
          onDirtyChange={setRoleDirty}
        />
      ) : (
        <Stack gap={24}>
          <PageHeader
            breadcrumb={[{ label: links.backLabel, link: go.link(links.back) }]}
            title={draft.name}
            badges={
              <>
                <Badge tone="soft">{productOf(ProjectType.SecretManager).label}</Badge>
                {base.isDefault && <Badge tone="soft">Built-in</Badge>}
              </>
            }
            description={draft.description || undefined}
            actions={
              !base.isDefault && (
                <Inline gap={8}>
                  <Button
                    variant="outline"
                    icon="pencil"
                    disabledReason={canEdit || upgrade ? undefined : RESTRICTED}
                    onClick={upgrade ?? (() => setEditingDetails(true))}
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
              )
            }
          />
          {base.isDefault && (
            <Alert tone="info" title="Infisical's built-in template">
              Projects created without a template get this setup. It can&apos;t be changed: create a
              template to use a different setup.
            </Alert>
          )}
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
          {!base.isDefault && (
            <TemplateV2ApplyAlerts
              template={base}
              projects={projects}
              hasUnsavedChanges={changes > 0}
              applyDisabledReason={upgrade ? undefined : applyDisabledReason}
              onReview={reviewApply}
            />
          )}
          <TemplateV2EnvironmentsCard {...sectionProps} showErrors={showErrors} />
          <TemplateV2RolesCard
            {...sectionProps}
            roleHref={(key) => roleLink(links.template, key)}
          />
          <TemplateV2UsersCard {...sectionProps} />
          <TemplateV2GroupsCard {...sectionProps} />
          <TemplateV2IdentitiesCard {...sectionProps} />
          {!base.isDefault && canViewLinkedProjects && (
            <TemplateV2LinkedProjectsCard
              template={base}
              projects={projects}
              loading={linkedProjectsPending}
            />
          )}
        </Stack>
      )}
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
              },
              ...(projects.length
                ? [
                    {
                      label: "Save and Apply…",
                      icon: "sync" as const,
                      disabledReason: canEdit && canApply ? undefined : RESTRICTED,
                      onClick: async () => {
                        if (await save()) go(applyLink(links.template));
                      }
                    }
                  ]
                : [])
            ]}
          />
        </div>
      )}
      {editingDetails && (
        <TemplateDetailsDialog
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
      {deleting && (
        <AlertDialog open onOpenChange={setDeleting}>
          <AlertDialogContent tone="danger" confirmText="delete" pending={deleteTemplate.isPending}>
            <AlertDialogHeader>
              <AlertDialogTitle>{`Delete "${base.name}"?`}</AlertDialogTitle>
              <AlertDialogDescription>
                Linked projects keep everything the template created. This cannot be undone.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction
                variant="destructive"
                loading={deleteTemplate.isPending}
                onClick={(event) => {
                  event.preventDefault();
                  remove();
                }}
              >
                Delete template
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
      <DiscardChangesAlertDialog
        open={blocker.status === "blocked"}
        onOpenChange={(next) => {
          if (!next) blocker.reset?.();
        }}
        onDiscard={() => blocker.proceed?.()}
        description="You have unsaved changes to this project template. Leaving this page will discard them."
      />
      {upgradeGate}
    </>
  );
};

export const TemplateV2Detail = ({ templateId, links }: { templateId: string; links: Links }) => {
  const { permission, isPending: permissionPending } = useOrgPermission();
  const productSettings = useV4Adapter("productSettings");
  const { data: subscription, isPending: subscriptionPending } =
    productSettings.useSubscription(useOrgId());
  const inPlan = Boolean(subscription?.projectTemplates);
  const canRead = permission.can(
    OrgPermissionProjectTemplateActions.Read,
    OrgPermissionSubjects.ProjectTemplates
  );
  const {
    data: template,
    isPending,
    refetch
  } = productSettings.useProjectTemplateV2(templateId, { enabled: canRead });
  // After a downgrade the template stays readable and deletable; only editing needs the plan.
  const hasEditPermission =
    !template?.isDefault &&
    permission.can(
      OrgPermissionProjectTemplateActions.Edit,
      OrgPermissionSubjects.ProjectTemplates
    );
  const canEdit = hasEditPermission && inPlan;
  const canDelete =
    !template?.isDefault &&
    permission.can(
      OrgPermissionProjectTemplateActions.Delete,
      OrgPermissionSubjects.ProjectTemplates
    );
  // Seeing linked projects needs only the permission; applying also needs the plan.
  const hasApplyPermission =
    !template?.isDefault &&
    permission.can(
      OrgPermissionProjectTemplateActions.Apply,
      OrgPermissionSubjects.ProjectTemplates
    );
  const canApply = hasApplyPermission && inPlan;

  let body;
  if (permissionPending || subscriptionPending || (canRead && isPending))
    body = <PageLoader label="Loading project template" />;
  else if (!canRead)
    body = (
      <AccessRestricted
        missing={[
          orgPermission(
            OrgPermissionProjectTemplateActions.Read,
            OrgPermissionSubjects.ProjectTemplates
          )
        ]}
      />
    );
  else if (!template)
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
        isNotInPlan={hasEditPermission && !inPlan}
        canDelete={canDelete}
        canApply={canApply}
        canViewLinkedProjects={hasApplyPermission}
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
