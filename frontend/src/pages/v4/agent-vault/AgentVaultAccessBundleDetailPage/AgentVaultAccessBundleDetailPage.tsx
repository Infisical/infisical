import { useMemo, useState } from "react";
import { Alert } from "@infisical/cipher/ui/alert";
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
import { Card } from "@infisical/cipher/ui/card";
import {
  DataTable,
  type DataTableColumn,
  type DataTableRowActions
} from "@infisical/cipher/ui/data-table";
import { DocumentationLink } from "@infisical/cipher/ui/documentation-link";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from "@infisical/cipher/ui/dropdown-menu";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { HeaderSearch } from "@infisical/cipher/ui/header-search";
import { Icon } from "@infisical/cipher/ui/icon";
import { DetailLayout, Inline, Stack } from "@infisical/cipher/ui/layout";
import { Loader } from "@infisical/cipher/ui/loader";
import { NoResultsState } from "@infisical/cipher/ui/no-results";
import { PageHeader } from "@infisical/cipher/ui/page-header";
import { TooltipProvider } from "@infisical/cipher/ui/tooltip";
import { useNavigate, useParams, useSearch } from "@tanstack/react-router";

import {
  hostPatternOf,
  SERVICE_TYPE_LABELS
} from "@app/components/agent-vault/service-sheet/serviceSchema";
import { PageTitle } from "@app/components/PageTitle";
import {
  ProjectPermissionAgentVaultAccessBundleActions,
  ProjectPermissionAgentVaultSessionActions,
  ProjectPermissionAgentVaultSkillActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import {
  canManageAgentVaultAccessBundles,
  canManageAgentVaultServices
} from "@app/helpers/agentVaultPermissions";
import { allResourcesSearch, isAllResourcesView } from "@app/helpers/agentVaultResourceView";
import { AgentVaultGrantTargetType, AgentVaultSessionScope } from "@app/hooks/api/agentVault/enums";
import type { TAgentVaultBundleSkill, TAgentVaultService } from "@app/hooks/api/agentVault/types";
import { useAgentVaultCreateIntent } from "@app/hooks/useAgentVaultCreateIntent";
import { useAgentVaultSheetState } from "@app/hooks/useAgentVaultSheetState";

import { useProjectPermission } from "../../access/permissions";
import { failed, saved } from "../../access/toast";
import { useV4Adapter } from "../../data/adapters";
import { v4Path } from "../../links";
import { CreateSessionSheet } from "../AgentVaultSessionsPage/create-session-sheet";
import { AccessBundleDialog, DeleteAccessBundleDialog } from "../resources/access-bundle-dialogs";
import { AddBundleServicesDialog, AddBundleSkillsDialog } from "../resources/add-to-bundle-dialogs";
import { targetOf, AgentVaultDocs } from "../resources/agent-vault-utils";
import { useAgentVaultMcpEndpoints } from "../resources/connect-app-button";
import { ManageAccessSheet } from "../resources/manage-access-sheet";
import { MyServicesTable, useConnectService } from "../resources/my-services-table";
import { PersonalValuesDialog } from "../resources/personal-values-dialog";
import { ServiceDetailsSheet, ServiceDetailsTab } from "../resources/service-details-sheet";
import { ServiceSheet } from "../resources/service-sheet";
import { ServicesTable } from "../resources/services-table";
import { descriptionLine } from "../resources/shared";
import { CreateSkillDialog, SkillSheet } from "../resources/skills";

import css from "../resources/resources.module.css";

const route = v4Path(
  "/organizations/$orgId/projects/agent-vault/$projectId/access-bundles/$accessBundleId"
);
const listRoute = v4Path("/organizations/$orgId/projects/agent-vault/$projectId/access-bundles");

// The Services page's tables sort by name, so this one does too.
const DEFAULT_SORT = { columnId: "name", direction: "asc" as "asc" | "desc" };

const ReadyAlert = ({ orgId, projectId }: { orgId: string; projectId: string }) => {
  const { data } = useV4Adapter("agentVault").useSessions(
    orgId,
    projectId,
    { scope: AgentVaultSessionScope.All, limit: 1 },
    { pollUntil: (list) => list.totalCount > 0 }
  );
  if (data?.totalCount !== 0) return null;
  return (
    <Alert tone="info">
      This bundle is ready. Create a session with it to give an agent access.
    </Alert>
  );
};

const BundleSkills = ({
  projectId,
  accessBundleId,
  accessBundleName,
  canManage,
  canCreate,
  onOpen
}: {
  projectId: string;
  accessBundleId: string;
  accessBundleName: string;
  canManage: boolean;
  canCreate: boolean;
  onOpen: (skillId: string) => void;
}) => {
  const resources = useV4Adapter("agentVaultResources");
  const { data: skills = [], isPending } = resources.useAccessBundleSkills(
    projectId,
    accessBundleId
  );
  const add = resources.useAddAccessBundleSkills(projectId);
  const remove = resources.useRemoveAccessBundleSkill(projectId);
  const [adding, setAdding] = useState(false);
  const [creating, setCreating] = useState<string>();
  const [removing, setRemoving] = useState<TAgentVaultBundleSkill>();

  const rowActions: DataTableRowActions<TAgentVaultBundleSkill> = {
    inline: [
      {
        label: "View skill",
        icon: "eye",
        onSelect: (skill) => onOpen(skill.id)
      }
    ],
    renderMenu: canManage
      ? (skill) => (
          <DropdownMenuItem variant="destructive" onSelect={() => setRemoving(skill)}>
            <Icon name="trash" />
            Remove from bundle
          </DropdownMenuItem>
        )
      : undefined
  };

  const columns: DataTableColumn<TAgentVaultBundleSkill>[] = [
    {
      id: "name",
      header: "Name",
      primary: true,
      grow: true,
      render: (skill) => (
        <Button
          variant="link"
          underline="hover"
          title={skill.name}
          onClick={() => onOpen(skill.id)}
        >
          {skill.name}
        </Button>
      ),
      secondary: (skill) => descriptionLine(skill.description)
    }
  ];

  return (
    <Card
      variant="framed"
      title="Skills"
      flush
      action={
        canManage ? (
          <Button
            variant="outline"
            icon="plus"
            disabledReason={isPending ? "Loading skills" : undefined}
            onClick={() => setAdding(true)}
          >
            Add skills
          </Button>
        ) : undefined
      }
    >
      <DataTable
        label="Skills in this bundle"
        rows={skills}
        columns={columns}
        loading={isPending}
        loadingRows={2}
        getRowId={(skill) => skill.id}
        rowLabel={(skill) => skill.name}
        rowActions={rowActions}
        empty={
          <EmptyState
            size="sm"
            media="bare"
            icon="book"
            title="No skills yet"
            description="Skills give agents running with this bundle instructions for their tasks."
          />
        }
      />
      {adding && (
        <AddBundleSkillsDialog
          projectId={projectId}
          accessBundleId={accessBundleId}
          bundleSkillIds={skills.map((skill) => skill.id)}
          onCreateNew={canCreate ? setCreating : undefined}
          onOpenChange={setAdding}
        />
      )}
      {creating !== undefined && (
        <CreateSkillDialog
          projectId={projectId}
          initialName={creating}
          notify={false}
          onOpenChange={(open) => !open && setCreating(undefined)}
          onCreated={async (skill) => {
            try {
              await add.mutateAsync({ accessBundleId, skillIds: [skill.id] });
              saved(`Skill ${skill.name} created and added to this access bundle`);
            } catch (error) {
              failed(`Skill ${skill.name} was created but not added`, error, Infinity);
            }
          }}
        />
      )}
      <AlertDialog
        open={Boolean(removing)}
        onOpenChange={(open) => !open && setRemoving(undefined)}
      >
        <AlertDialogContent tone="danger" confirmText="remove" pending={remove.isPending}>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {`Remove ${removing?.name ?? ""} from ${accessBundleName}?`}
            </AlertDialogTitle>
            <AlertDialogDescription>The skill itself is not deleted.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={async () => {
                if (!removing) return;
                try {
                  await remove.mutateAsync({ accessBundleId, skillId: removing.id });
                  saved(`Skill ${removing.name} removed`);
                } catch (error) {
                  failed("Failed to remove skill", error);
                }
                setRemoving(undefined);
              }}
            >
              Remove
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  );
};

const AccessBundleDetail = ({
  orgId,
  projectId,
  accessBundleId
}: {
  orgId: string;
  projectId: string;
  accessBundleId: string;
}) => {
  const resources = useV4Adapter("agentVaultResources");
  const navigate = useNavigate({ from: route });
  const { permission, isPending: isPermissionPending } = useProjectPermission(projectId);
  const { selectedTab } = useSearch({ from: route });
  const isAll = isAllResourcesView(selectedTab, canManageAgentVaultAccessBundles(permission));
  const canReadSkills = permission.can(
    ProjectPermissionAgentVaultSkillActions.Read,
    ProjectPermissionSub.AgentVaultSkills
  );
  // Changing the bundle and its skills belongs to the All view. The caller's own view is for using the bundle: starting
  // a session and setting up their own values.
  const canCreateSkills =
    isAll &&
    permission.can(
      ProjectPermissionAgentVaultSkillActions.Create,
      ProjectPermissionSub.AgentVaultSkills
    );
  const canEditSkills =
    isAll &&
    permission.can(
      ProjectPermissionAgentVaultSkillActions.Edit,
      ProjectPermissionSub.AgentVaultSkills
    );
  const canDeleteSkills =
    isAll &&
    permission.can(
      ProjectPermissionAgentVaultSkillActions.Delete,
      ProjectPermissionSub.AgentVaultSkills
    );
  const canEditBundle =
    isAll &&
    permission.can(
      ProjectPermissionAgentVaultAccessBundleActions.Edit,
      ProjectPermissionSub.AgentVaultAccessBundles
    );
  const canDeleteBundle =
    isAll &&
    permission.can(
      ProjectPermissionAgentVaultAccessBundleActions.Delete,
      ProjectPermissionSub.AgentVaultAccessBundles
    );
  const canManageBundleMembers =
    isAll &&
    permission.can(
      ProjectPermissionAgentVaultAccessBundleActions.ManageMembers,
      ProjectPermissionSub.AgentVaultAccessBundles
    );
  const canReadAnySession = permission.can(
    ProjectPermissionAgentVaultSessionActions.ReadAny,
    ProjectPermissionSub.AgentVaultSessions
  );
  const listLink = {
    to: listRoute,
    params: { orgId, projectId },
    search: isAll ? allResourcesSearch : undefined
  };
  const { id: skillId, openSheet, closeSheet } = useAgentVaultSheetState("skillId");
  const { data: accessBundle, isPending } = resources.useAccessBundle(projectId, accessBundleId);
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState(DEFAULT_SORT);
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [managing, setManaging] = useState(false);
  const [addingService, setAddingService] = useState(false);
  const [sheet, setSheet] = useState<{ service?: TAgentVaultService }>();
  const [opened, setOpened] = useState<{ id: string; tab?: ServiceDetailsTab }>();
  const { connect, signIn, settingUp, setSettingUp } = useConnectService(projectId);
  const mcpEndpoints = useAgentVaultMcpEndpoints(projectId);
  const [isStartingSession, setIsStartingSession] = useState(false);
  useAgentVaultCreateIntent(() => setSheet({}), canEditBundle && Boolean(accessBundle));

  const back = () => navigate(listLink);
  const services = useMemo(() => {
    const term = search.trim().toLowerCase();
    const filtered = (accessBundle?.services ?? []).filter((service) =>
      [
        service.name,
        service.description ?? "",
        hostPatternOf(service) ?? "",
        targetOf(service),
        service.type,
        SERVICE_TYPE_LABELS[service.type]
      ].some((text) => text.toLowerCase().includes(term))
    );
    const ordered = [...filtered].sort((a, b) => a.name.localeCompare(b.name));
    return sort.direction === "asc" ? ordered : ordered.reverse();
  }, [accessBundle, search, sort]);

  // The breadcrumb names the view, which depends on the caller's permissions.
  if (isPending || isPermissionPending)
    return (
      <>
        <PageTitle title="Access Bundle" />
        <Loader size="page" label="Loading access bundle" />
      </>
    );
  // The bundle is read by ID alone, and sessions start from its name in the URL's project, so a bundle from another
  // project would show one bundle's services while starting a session from another.
  if (!accessBundle || accessBundle.projectId !== projectId)
    return (
      <>
        <PageTitle title="Access Bundle" />
        <EmptyState
          icon="package"
          title="Access bundle not found"
          description="It was deleted or is no longer granted to you."
          actions={
            <Button variant="outline" onClick={back}>
              {isAll ? "Back to all access bundles" : "Back to access bundles"}
            </Button>
          }
        />
      </>
    );

  const servicesEmpty =
    accessBundle.services.length > 0 ? (
      <NoResultsState onClear={() => setSearch("")} />
    ) : (
      <EmptyState
        size="sm"
        media="bare"
        icon="proxy"
        title="No services yet"
        description="Add services to give this bundle access to external hosts."
        actions={
          canEditBundle ? (
            <Button variant="outline" size="sm" icon="plus" onClick={() => setAddingService(true)}>
              Add services
            </Button>
          ) : undefined
        }
      />
    );
  const needsSetup = accessBundle.services.filter(
    (service) => service.personalValues && !service.personalValues.isConfigured
  );
  const one = needsSetup.length === 1;

  return (
    <TooltipProvider>
      <PageTitle title={accessBundle.name || "Access Bundle"} />
      <div className={css.detailPage}>
        <Stack gap={24}>
          <PageHeader
            breadcrumb={[
              { label: isAll ? "All access bundles" : "Access bundles", link: listLink }
            ]}
            title={accessBundle.name}
            description={accessBundle.description || undefined}
            badges={
              <DocumentationLink href={AgentVaultDocs.accessBundles} subject="access bundles" />
            }
            actions={
              <Inline gap={8} wrap={false}>
                {/* Only a bundle the caller reaches opens here, so they can always start a session from it. */}
                {!isAll && (
                  <Button variant="outline" icon="plus" onClick={() => setIsStartingSession(true)}>
                    Create session
                  </Button>
                )}
                {(canManageBundleMembers || canEditBundle || canDeleteBundle) && (
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button variant="outline" iconRight="more">
                        Options
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      {canManageBundleMembers && (
                        <DropdownMenuItem onSelect={() => setManaging(true)}>
                          <Icon name="users" />
                          Manage access
                        </DropdownMenuItem>
                      )}
                      {canEditBundle && (
                        <DropdownMenuItem onSelect={() => setEditing(true)}>
                          <Icon name="pencil" />
                          Edit access bundle
                        </DropdownMenuItem>
                      )}
                      {(canManageBundleMembers || canEditBundle) && canDeleteBundle && (
                        <DropdownMenuSeparator />
                      )}
                      {canDeleteBundle && (
                        <DropdownMenuItem variant="destructive" onSelect={() => setDeleting(true)}>
                          <Icon name="trash" />
                          Delete access bundle
                        </DropdownMenuItem>
                      )}
                    </DropdownMenuContent>
                  </DropdownMenu>
                )}
              </Inline>
            }
          />
          <DetailLayout>
            {!isAll && needsSetup.length > 0 && (
              <Alert
                tone="warn"
                actions={
                  <Button variant="outline" size="sm" onClick={() => connect(needsSetup[0])}>
                    {`Set up ${needsSetup[0].name}`}
                  </Button>
                }
              >
                {`${one ? `${needsSetup[0].name} requires` : `${needsSetup.length} services require`} your personal values. Sessions from this bundle can't reach ${one ? "it" : "them"} until you set ${one ? "it" : "them"} up.`}
              </Alert>
            )}
            {!isAll && canReadAnySession && accessBundle.services.length > 0 && (
              <ReadyAlert orgId={orgId} projectId={projectId} />
            )}
            <Card
              variant="framed"
              title="Services"
              flush
              action={
                <Inline gap={8} wrap={false}>
                  {accessBundle.services.length > 0 && (
                    <HeaderSearch
                      label="Search services"
                      placeholder="Search services"
                      value={search}
                      onValueChange={setSearch}
                    />
                  )}
                  {canEditBundle && (
                    <Button variant="outline" icon="plus" onClick={() => setAddingService(true)}>
                      Add services
                    </Button>
                  )}
                </Inline>
              }
            >
              {isAll ? (
                <ServicesTable
                  projectId={projectId}
                  accessBundleId={accessBundle.id}
                  services={services}
                  canManage={canEditBundle}
                  marksAppAvailability={mcpEndpoints.endpoints.length > 0}
                  loading={false}
                  sort={sort}
                  onSortChange={(next) => setSort(next.columnId === "name" ? next : DEFAULT_SORT)}
                  empty={servicesEmpty}
                  onEdit={(service) => setSheet({ service })}
                  onOpen={(service) => setOpened({ id: service.id })}
                  onManageAccess={
                    canManageBundleMembers
                      ? (service) =>
                          setOpened({ id: service.id, tab: ServiceDetailsTab.DirectAccess })
                      : undefined
                  }
                />
              ) : (
                <MyServicesTable
                  services={services}
                  canManage={canManageAgentVaultServices(permission)}
                  marksAppAvailability={mcpEndpoints.endpoints.length > 0}
                  loading={false}
                  empty={servicesEmpty}
                  signIn={signIn}
                  onConnect={connect}
                  onManageConnection={setSettingUp}
                />
              )}
            </Card>
            {canReadSkills && (
              <BundleSkills
                projectId={projectId}
                accessBundleId={accessBundle.id}
                accessBundleName={accessBundle.name}
                canManage={canEditBundle}
                canCreate={canCreateSkills}
                onOpen={openSheet}
              />
            )}
          </DetailLayout>
        </Stack>
      </div>
      {addingService && (
        <AddBundleServicesDialog
          projectId={projectId}
          accessBundleId={accessBundle.id}
          bundleServiceIds={accessBundle.services.map((service) => service.id)}
          onCreateNew={() => setSheet({})}
          onOpenChange={setAddingService}
        />
      )}
      {canEditBundle && sheet && (
        <ServiceSheet
          key={sheet.service?.id ?? "new"}
          projectId={projectId}
          accessBundleId={accessBundle.id}
          service={sheet.service}
          onOpenChange={(open) => !open && setSheet(undefined)}
        />
      )}
      {isAll && (
        <ServiceDetailsSheet
          key={opened ? `${opened.id}:${opened.tab ?? ""}` : "closed"}
          orgId={orgId}
          projectId={projectId}
          service={opened && accessBundle.services.find(({ id }) => id === opened.id)}
          tab={opened?.tab}
          canEdit={canEditBundle}
          canManageGrants={canManageBundleMembers}
          canEditBundles={canEditBundle}
          onEdit={(service) => {
            setOpened(undefined);
            setSheet({ service });
          }}
          onOpenChange={(open) => !open && setOpened(undefined)}
        />
      )}
      <PersonalValuesDialog
        projectId={projectId}
        service={settingUp && (services.find(({ id }) => id === settingUp.id) ?? settingUp)}
        onOpenChange={(open) => !open && setSettingUp(undefined)}
      />
      <ManageAccessSheet
        projectId={projectId}
        target={
          managing
            ? {
                type: AgentVaultGrantTargetType.AccessBundle,
                id: accessBundle.id,
                name: accessBundle.name
              }
            : undefined
        }
        onOpenChange={setManaging}
      />
      <CreateSessionSheet
        orgId={orgId}
        projectId={projectId}
        open={isStartingSession}
        accessBundle={{ id: accessBundle.id, name: accessBundle.name }}
        onOpenChange={setIsStartingSession}
      />
      {editing && (
        <AccessBundleDialog
          projectId={projectId}
          accessBundle={accessBundle}
          onOpenChange={setEditing}
        />
      )}
      <DeleteAccessBundleDialog
        projectId={projectId}
        accessBundle={deleting ? accessBundle : undefined}
        onOpenChange={setDeleting}
        onDeleted={back}
      />
      {canReadSkills && (
        <SkillSheet
          projectId={projectId}
          skillId={skillId}
          canEdit={canEditSkills}
          canDelete={canDeleteSkills}
          onOpenChange={(open) => !open && closeSheet()}
          onDeleted={() =>
            navigate({ search: (prev) => ({ ...prev, skillId: undefined }), replace: true })
          }
        />
      )}
    </TooltipProvider>
  );
};

export const AgentVaultAccessBundleDetailPage = () => {
  const { orgId, projectId, accessBundleId } = useParams({ from: route });
  return (
    <AccessBundleDetail
      key={accessBundleId}
      orgId={orgId}
      projectId={projectId}
      accessBundleId={accessBundleId}
    />
  );
};
