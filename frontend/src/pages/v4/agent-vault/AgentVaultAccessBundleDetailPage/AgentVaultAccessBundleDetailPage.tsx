import { useEffect, useMemo, useState } from "react";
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
import { Navigate, useNavigate, useParams } from "@tanstack/react-router";

import {
  hostPatternOf,
  SERVICE_TYPE_LABELS
} from "@app/components/agent-vault/service-sheet/serviceSchema";
import { PageTitle } from "@app/components/PageTitle";
import {
  ProjectPermissionAgentVaultAccessBundleActions,
  ProjectPermissionAgentVaultSkillActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import { canManageAgentVaultAccessBundles } from "@app/helpers/agentVaultPermissions";
import { allResourcesSearch } from "@app/helpers/agentVaultResourceView";
import { AgentVaultGrantTargetType } from "@app/hooks/api/agentVault/enums";
import type { TAgentVaultBundleSkill, TAgentVaultService } from "@app/hooks/api/agentVault/types";
import { useAgentVaultCreateIntent } from "@app/hooks/useAgentVaultCreateIntent";
import { useAgentVaultSheetState } from "@app/hooks/useAgentVaultSheetState";

import { useProjectPermission } from "../../access/permissions";
import { failed, saved } from "../../access/toast";
import { useV4Adapter } from "../../data/adapters";
import { v4Path } from "../../links";
import { AccessBundleDialog, DeleteAccessBundleDialog } from "../resources/access-bundle-dialogs";
import { AddBundleServicesDialog, AddBundleSkillsDialog } from "../resources/add-to-bundle-dialogs";
import { targetOf, AgentVaultDocs } from "../resources/agent-vault-utils";
import { useAgentVaultMcpEndpoints } from "../resources/connect-app-button";
import { ManageAccessSheet } from "../resources/manage-access-sheet";
import { ServiceDetailsSheet, ServiceDetailsTab } from "../resources/service-details-sheet";
import { ServiceSheet } from "../resources/service-sheet";
import { ServicesTable } from "../resources/services-table";
import { SkillNameCell } from "../resources/shared";
import { CreateSkillDialog, SkillSheet } from "../resources/skills";

import css from "../resources/resources.module.css";

const route = v4Path(
  "/organizations/$orgId/projects/agent-vault/$projectId/access-bundles/$accessBundleId"
);
const listRoute = v4Path("/organizations/$orgId/projects/agent-vault/$projectId/access-bundles");
const servicesRoute = v4Path("/organizations/$orgId/projects/agent-vault/$projectId/services");

// The Services page's tables sort by name, so this one does too.
const DEFAULT_SORT = { columnId: "name", direction: "asc" as "asc" | "desc" };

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
    menuLabel: "Skill options",
    renderMenu: (skill) => (
      <>
        <DropdownMenuItem onSelect={() => onOpen(skill.id)}>
          <Icon name="eye" />
          View skill
        </DropdownMenuItem>
        {canManage && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="destructive" onSelect={() => setRemoving(skill)}>
              <Icon name="trash" />
              Remove from bundle
            </DropdownMenuItem>
          </>
        )}
      </>
    )
  };

  const columns: DataTableColumn<TAgentVaultBundleSkill>[] = [
    {
      id: "name",
      header: "Name",
      primary: true,
      grow: true,
      render: (skill) => (
        <SkillNameCell
          skill={skill}
          link={{ to: route, params: true, search: (prev) => ({ ...prev, skillId: skill.id }) }}
        />
      )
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
                  await remove.mutateAsync({
                    accessBundleId,
                    skillId: removing.id
                  });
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
  const { permission } = useProjectPermission(projectId);
  const canReadSkills = permission.can(
    ProjectPermissionAgentVaultSkillActions.Read,
    ProjectPermissionSub.AgentVaultSkills
  );
  const canCreateSkills = permission.can(
    ProjectPermissionAgentVaultSkillActions.Create,
    ProjectPermissionSub.AgentVaultSkills
  );
  const canEditSkills = permission.can(
    ProjectPermissionAgentVaultSkillActions.Edit,
    ProjectPermissionSub.AgentVaultSkills
  );
  const canDeleteSkills = permission.can(
    ProjectPermissionAgentVaultSkillActions.Delete,
    ProjectPermissionSub.AgentVaultSkills
  );
  const canEditBundle = permission.can(
    ProjectPermissionAgentVaultAccessBundleActions.Edit,
    ProjectPermissionSub.AgentVaultAccessBundles
  );
  const canDeleteBundle = permission.can(
    ProjectPermissionAgentVaultAccessBundleActions.Delete,
    ProjectPermissionSub.AgentVaultAccessBundles
  );
  const canManageBundleMembers = permission.can(
    ProjectPermissionAgentVaultAccessBundleActions.ManageMembers,
    ProjectPermissionSub.AgentVaultAccessBundles
  );
  const listLink = {
    to: listRoute,
    params: { orgId, projectId },
    search: allResourcesSearch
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
  const [opened, setOpened] = useState<{
    id: string;
    tab?: ServiceDetailsTab;
  }>();
  const mcpEndpoints = useAgentVaultMcpEndpoints(projectId);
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

  // A service removed from the bundle in its own sheet would otherwise reopen the sheet when it's added back.
  const openedLeftBundle =
    Boolean(opened) &&
    Boolean(accessBundle) &&
    !accessBundle?.services.some(({ id }) => id === opened?.id);
  useEffect(() => {
    if (openedLeftBundle) setOpened(undefined);
  }, [openedLeftBundle]);

  if (isPending)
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
          description="It may have been deleted."
          actions={
            <Button variant="outline" onClick={back}>
              Back to all access bundles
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

  return (
    <TooltipProvider>
      <PageTitle title={accessBundle.name || "Access Bundle"} />
      <div className={css.detailPage}>
        <Stack gap={24}>
          <PageHeader
            breadcrumb={[{ label: "All access bundles", link: listLink }]}
            title={accessBundle.name}
            description={accessBundle.description || undefined}
            badges={
              <DocumentationLink href={AgentVaultDocs.accessBundles} subject="access bundles" />
            }
            actions={
              (canManageBundleMembers || canEditBundle || canDeleteBundle) && (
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
              )
            }
          />
          <DetailLayout>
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
                canManageAccess={canManageBundleMembers}
              />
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
            navigate({
              search: (prev) => ({ ...prev, skillId: undefined }),
              replace: true
            })
          }
        />
      )}
    </TooltipProvider>
  );
};

// Access bundles are managed under All resources only, so an old link takes a member to their own Services page.
export const AgentVaultAccessBundleDetailPage = () => {
  const { orgId, projectId, accessBundleId } = useParams({ from: route });
  const { permission, isPending } = useProjectPermission(projectId);
  if (isPending)
    return (
      <>
        <PageTitle title="Access Bundle" />
        <Loader size="page" label="Loading access bundle" />
      </>
    );
  if (!canManageAgentVaultAccessBundles(permission))
    return <Navigate replace to={servicesRoute} params={{ orgId, projectId }} />;
  return (
    <AccessBundleDetail
      key={accessBundleId}
      orgId={orgId}
      projectId={projectId}
      accessBundleId={accessBundleId}
    />
  );
};
