import { useState } from "react";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import {
  ChevronLeftIcon,
  EllipsisIcon,
  IdCardIcon,
  PackageIcon,
  PencilIcon,
  TrashIcon,
  TriangleAlertIcon,
  UsersIcon
} from "lucide-react";

import { AccessBundleFormDialog } from "@app/components/agent-vault/AccessBundleFormDialog";
import { ManageAccessSheet } from "@app/components/agent-vault/ManageAccessSheet";
import { PersonalValuesDialog } from "@app/components/agent-vault/PersonalValuesDialog";
import { ServiceSheet } from "@app/components/agent-vault/service-sheet";
import {
  compareServiceNames,
  serviceTargetText
} from "@app/components/agent-vault/serviceConnection";
import { ServicesCard } from "@app/components/agent-vault/ServicesCard";
import { usePersonalOAuthSignIn } from "@app/components/agent-vault/usePersonalOAuthSignIn";
import { PageTitle } from "@app/components/PageTitle";
import {
  Alert,
  AlertAction,
  AlertDescription,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  PageHeader,
  PageLoader
} from "@app/components/v3";
import {
  ProjectPermissionAgentVaultAccessBundleActions,
  ProjectPermissionAgentVaultSessionActions,
  ProjectPermissionAgentVaultSkillActions,
  ProjectPermissionSub,
  useOrganization,
  useProjectPermission,
  useProject
} from "@app/context";
import { canManageAgentVaultServices } from "@app/helpers/agentVaultPermissions";
import {
  AgentVaultCredentialType,
  AgentVaultSessionScope,
  useGetAgentVaultAccessBundle,
  useListAgentVaultSessions
} from "@app/hooks/api/agentVault";
import { TAgentVaultService } from "@app/hooks/api/agentVault/types";
import { ProjectType } from "@app/hooks/api/projects/types";
import { useAgentVaultCreateIntent } from "@app/hooks/useAgentVaultCreateIntent";
import { DeleteAccessBundleDialog } from "@app/pages/agent-vault/AgentVaultAccessBundlesPage/components/DeleteAccessBundleDialog";
import { useAgentVaultMcpEndpoints } from "@app/pages/agent-vault/AgentVaultServicesPage/components/ConnectAppButton";
import { MyServicesCard } from "@app/pages/agent-vault/AgentVaultServicesPage/components/MyServicesCard";

import { AddBundleServiceDialog } from "./components/AddBundleServiceDialog";
import { SkillsCard } from "./components/SkillsCard";

export const AgentVaultAccessBundleDetailPage = () => {
  const { projectId } = useProject();
  const navigate = useNavigate();
  const { currentOrg } = useOrganization();
  const { permission } = useProjectPermission();
  const canReadSkills = permission.can(
    ProjectPermissionAgentVaultSkillActions.Read,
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
  const canReadAnySession = permission.can(
    ProjectPermissionAgentVaultSessionActions.ReadAny,
    ProjectPermissionSub.AgentVaultSessions
  );

  const accessBundleId = useParams({
    strict: false,
    select: (params) => params.accessBundleId as string
  });

  const { data: accessBundle, isPending } = useGetAgentVaultAccessBundle(projectId, accessBundleId);
  const [serviceToSetUp, setServiceToSetUp] = useState<TAgentVaultService | null>(null);
  const oauthSignIn = usePersonalOAuthSignIn(projectId);
  const mcpEndpoints = useAgentVaultMcpEndpoints();
  const [serviceSearch, setServiceSearch] = useState("");
  // A member's own OAuth sign-in needs nothing typed, so it skips the dialog and opens the provider's window.
  const connect = (service: TAgentVaultService) => {
    if (service.credential.type === AgentVaultCredentialType.OAuth) oauthSignIn.signIn(service);
    else setServiceToSetUp(service);
  };
  const needsSetup = (accessBundle?.services ?? []).filter(
    (service) => service.personalValues && !service.personalValues.isConfigured
  );
  // Listing every session takes Read Any on sessions, and so does the note that reads this.
  const { data: sessions } = useListAgentVaultSessions(
    projectId,
    { scope: AgentVaultSessionScope.All, limit: 1 },
    {
      enabled: canReadAnySession,
      refetchInterval: (query) => ((query.state.data?.totalCount ?? 0) > 0 ? false : 30_000)
    }
  );

  const [isEditOpen, setIsEditOpen] = useState(false);
  const [isManageAccessOpen, setIsManageAccessOpen] = useState(false);
  const [isDeleteOpen, setIsDeleteOpen] = useState(false);
  const [isServiceSheetOpen, setIsServiceSheetOpen] = useState(false);
  const [isAddServiceOpen, setIsAddServiceOpen] = useState(false);
  const [serviceToEdit, setServiceToEdit] = useState<TAgentVaultService | null>(null);
  useAgentVaultCreateIntent(
    () => {
      setServiceToEdit(null);
      setIsServiceSheetOpen(true);
    },
    canEditBundle && Boolean(accessBundle)
  );

  if (isPending)
    return (
      <>
        <PageTitle title="Access Bundle" />
        <PageLoader />
      </>
    );
  if (!accessBundle) {
    return (
      <>
        <PageTitle title="Access Bundle" />
        <div className="mx-auto mb-6 w-full max-w-8xl">
          <Empty className="border">
            <EmptyHeader>
              <EmptyTitle>Access bundle not found</EmptyTitle>
              <EmptyDescription>It was deleted or is no longer granted to you.</EmptyDescription>
            </EmptyHeader>
            <Button variant="av" asChild>
              <Link
                to="/organizations/$orgId/projects/agent-vault/$projectId/access-bundles"
                params={{ orgId: currentOrg.id, projectId }}
              >
                Back to Access Bundles
              </Link>
            </Button>
          </Empty>
        </div>
      </>
    );
  }

  const searchTerm = serviceSearch.trim().toLowerCase();
  const matchingServices = accessBundle.services
    .filter((service) =>
      [service.name, service.description ?? "", serviceTargetText(service)].some((text) =>
        text.toLowerCase().includes(searchTerm)
      )
    )
    .sort(compareServiceNames);

  return (
    <div className="mx-auto mb-6 flex w-full max-w-8xl flex-col">
      <PageTitle title={accessBundle.name || "Access Bundle"} />

      <PageHeader
        scope={ProjectType.AgentVault}
        icon={PackageIcon}
        title={accessBundle.name}
        description={accessBundle.description || "No description"}
        backLink={
          <Link
            to="/organizations/$orgId/projects/agent-vault/$projectId/access-bundles"
            params={{ orgId: currentOrg.id, projectId }}
          >
            <ChevronLeftIcon aria-hidden className="size-4" />
            Access Bundles
          </Link>
        }
      >
        {(canManageBundleMembers || canEditBundle || canDeleteBundle) && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="outline">
                Options
                <EllipsisIcon />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {canManageBundleMembers && (
                <DropdownMenuItem onClick={() => setIsManageAccessOpen(true)}>
                  <UsersIcon />
                  Manage Access
                </DropdownMenuItem>
              )}
              {canEditBundle && (
                <DropdownMenuItem onClick={() => setIsEditOpen(true)}>
                  <PencilIcon />
                  Edit Access Bundle
                </DropdownMenuItem>
              )}
              {canDeleteBundle && (
                <DropdownMenuItem variant="danger" onClick={() => setIsDeleteOpen(true)}>
                  <TrashIcon />
                  Delete Access Bundle
                </DropdownMenuItem>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </PageHeader>

      {needsSetup.length > 0 && (
        <Alert variant="warning" className="mb-6">
          <TriangleAlertIcon />
          <AlertDescription>
            <p>
              {needsSetup.length === 1
                ? `${needsSetup[0].name} requires your personal values.`
                : `${needsSetup.length} services require your personal values.`}{" "}
              Sessions from this bundle can&apos;t reach {needsSetup.length === 1 ? "it" : "them"}{" "}
              until you set {needsSetup.length === 1 ? "it" : "them"} up.
            </p>
            <AlertAction>
              <Button variant="outline" size="sm" onClick={() => connect(needsSetup[0])}>
                Set Up {needsSetup[0].name}
              </Button>
            </AlertAction>
          </AlertDescription>
        </Alert>
      )}

      {canReadAnySession && accessBundle.services.length > 0 && sessions?.totalCount === 0 && (
        <Alert variant="info" className="mb-6">
          <IdCardIcon />
          <AlertDescription>
            <p>This bundle is ready. Create a session with it to give an agent access.</p>
            <AlertAction>
              <Button variant="outline" size="sm" asChild>
                <Link
                  to="/organizations/$orgId/projects/agent-vault/$projectId/sessions"
                  params={{ orgId: currentOrg.id, projectId }}
                >
                  Go to Sessions
                </Link>
              </Button>
            </AlertAction>
          </AlertDescription>
        </Alert>
      )}

      <div className="flex flex-col gap-6">
        {/* The same table the Services page shows this caller, so a bundle's services read the way they do there. */}
        {canManageAgentVaultServices(permission) ? (
          <ServicesCard
            accessBundleId={accessBundle.id}
            onSetUp={setServiceToSetUp}
            services={accessBundle.services}
            canManage
            marksAppAvailability={mcpEndpoints.endpoints.length > 0}
            onAdd={() => setIsAddServiceOpen(true)}
            onEdit={(service) => {
              setServiceToEdit(service);
              setIsServiceSheetOpen(true);
            }}
          />
        ) : (
          <MyServicesCard
            services={matchingServices}
            search={serviceSearch}
            onSearchChange={setServiceSearch}
            isFiltered={Boolean(serviceSearch.trim())}
            isPending={false}
            signIn={{
              waitingServiceId: oauthSignIn.waitingServiceId,
              savingServiceId: oauthSignIn.savingServiceId,
              onCancel: oauthSignIn.cancel
            }}
            onConnect={connect}
            onManageConnection={setServiceToSetUp}
            marksAppAvailability={mcpEndpoints.endpoints.length > 0}
            emptyText={{
              title: "No services yet",
              description: "This bundle doesn't give access to any services yet."
            }}
          />
        )}
        {canReadSkills && (
          <SkillsCard
            accessBundleId={accessBundle.id}
            accessBundleName={accessBundle.name}
            canManage={canEditBundle}
          />
        )}
      </div>

      <PersonalValuesDialog
        target={serviceToSetUp ? { service: serviceToSetUp } : null}
        onOpenChange={(isOpen) => {
          if (!isOpen) setServiceToSetUp(null);
        }}
      />

      <ManageAccessSheet
        accessBundle={isManageAccessOpen ? accessBundle : null}
        onOpenChange={setIsManageAccessOpen}
      />

      <AddBundleServiceDialog
        accessBundleId={accessBundle.id}
        bundleServiceIds={accessBundle.services.map((service) => service.id)}
        isOpen={isAddServiceOpen}
        onOpenChange={setIsAddServiceOpen}
        onCreateNew={() => {
          setServiceToEdit(null);
          setIsServiceSheetOpen(true);
        }}
      />

      <ServiceSheet
        isOpen={isServiceSheetOpen}
        onOpenChange={setIsServiceSheetOpen}
        accessBundleId={accessBundle.id}
        service={serviceToEdit}
      />

      <AccessBundleFormDialog
        isOpen={isEditOpen}
        onOpenChange={setIsEditOpen}
        accessBundle={accessBundle}
      />

      <DeleteAccessBundleDialog
        accessBundle={isDeleteOpen ? accessBundle : null}
        onOpenChange={setIsDeleteOpen}
        onDeleted={() =>
          navigate({
            to: "/organizations/$orgId/projects/agent-vault/$projectId/access-bundles",
            params: { orgId: currentOrg.id, projectId }
          })
        }
      />
    </div>
  );
};
