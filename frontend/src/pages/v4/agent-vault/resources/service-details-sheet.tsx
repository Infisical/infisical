import { useId, useState } from "react";
import { Badge, Count } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import { DocumentationLink } from "@infisical/cipher/ui/documentation-link";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Stack } from "@infisical/cipher/ui/layout";
import { type DataListItem, DataList, List, ListRow } from "@infisical/cipher/ui/list";
import {
  Sheet,
  SheetAside,
  SheetBody,
  SheetContent,
  SheetFooter,
  SheetHeader
} from "@infisical/cipher/ui/sheet";
import { Tabs, TabsList, TabsTrigger } from "@infisical/cipher/ui/tabs";
import { Meta, SmallText } from "@infisical/cipher/ui/text";

import {
  credentialLabel,
  hostPatternOf,
  SERVICE_TYPE_LABELS
} from "@app/components/agent-vault/service-sheet/serviceSchema";
import { allResourcesSearch } from "@app/helpers/agentVaultResourceView";
import {
  AgentVaultCredentialType,
  AgentVaultGrantTargetType
} from "@app/hooks/api/agentVault/enums";
import type { TAgentVaultService } from "@app/hooks/api/agentVault/types";

import { v4Path } from "../../links";
import { AgentVaultDocs } from "./agent-vault-utils";
import { ManageAccessPanel } from "./manage-access-sheet";
import { type TListedService, Target } from "./services-table";
import { DateCell, ServiceIcon } from "./shared";

const bundleRoute = v4Path(
  "/organizations/$orgId/projects/agent-vault/$projectId/access-bundles/$accessBundleId"
);

export enum ServiceDetailsTab {
  Members = "members",
  AccessBundles = "access-bundles"
}

// Whose sign-in the service sends: one the admin saved for everyone, or each member's own.
const signedInAsOf = (service: TAgentVaultService) => {
  const { credential } = service;
  if (credential.type === AgentVaultCredentialType.Passthrough) return null;
  const isEachMembers =
    "memberProvidedFields" in credential && Boolean(credential.memberProvidedFields?.length);
  return isEachMembers ? "Each member" : "The organization";
};

const ServiceSummary = ({ service }: { service: TListedService }) => {
  const signedInAs = signedInAsOf(service);
  const items: DataListItem[] = [
    ["Target", <Target key="target" service={service} />],
    ["Credential", credentialLabel(service.type, service.credential.type)],
    ...(signedInAs ? [["Signed in as", signedInAs] as DataListItem] : []),
    ["Created", <DateCell key="created" value={service.createdAt} />]
  ];
  return <DataList variant="props" items={items} />;
};

const AccessBundlesPanel = ({
  orgId,
  projectId,
  service
}: {
  orgId: string;
  projectId: string;
  service: TListedService;
}) => {
  const bundles = service.accessBundles ?? [];
  if (!bundles.length)
    return (
      <EmptyState
        size="sm"
        media="bare"
        icon="package"
        title="Not in any access bundle"
        description="Add this service to an access bundle from the bundle's page, so sessions on that bundle can use it."
      />
    );
  return (
    <Stack gap={8}>
      <SmallText muted>Sessions on these access bundles can use this service.</SmallText>
      <List label={`Access bundles with ${service.name}`} variant="divided">
        {bundles.map((bundle) => (
          <ListRow
            key={bundle.id}
            value={bundle.id}
            label={bundle.name}
            title={bundle.name}
            link={{
              to: bundleRoute,
              params: { orgId, projectId, accessBundleId: bundle.id },
              search: allResourcesSearch
            }}
          />
        ))}
      </List>
    </Stack>
  );
};

// A service's details beside the members granted it and the access bundles it is in, so an admin decides who can use
// it in one place.
export const ServiceDetailsSheet = ({
  orgId,
  projectId,
  service,
  tab: initialTab,
  canEdit,
  canManageGrants,
  onEdit,
  onOpenChange
}: {
  orgId: string;
  projectId: string;
  service?: TListedService;
  tab?: ServiceDetailsTab;
  canEdit: boolean;
  canManageGrants: boolean;
  onEdit: (service: TAgentVaultService) => void;
  onOpenChange: (open: boolean) => void;
}) => {
  const tabs = [
    ...(canManageGrants ? [ServiceDetailsTab.Members] : []),
    ServiceDetailsTab.AccessBundles
  ];
  const [chosenTab, setChosenTab] = useState(initialTab);
  const activeTab = chosenTab && tabs.includes(chosenTab) ? chosenTab : tabs[0];
  const tabsId = useId();
  const panel = {
    role: "tabpanel",
    id: `${tabsId}-panel`,
    "aria-labelledby": `${tabsId}-${activeTab}`
  };
  const grants = service?.directGrants;
  const grantCount = grants ? grants.users + grants.groups + grants.machineIdentities : undefined;
  const labels: Record<ServiceDetailsTab, { label: string; count?: number }> = {
    [ServiceDetailsTab.Members]: { label: "Members", count: grantCount },
    [ServiceDetailsTab.AccessBundles]: {
      label: "Access bundles",
      count: service?.accessBundles?.length
    }
  };

  return (
    <Sheet open={Boolean(service)} onOpenChange={onOpenChange}>
      <SheetContent size="xl">
        {service && (
          <>
            <SheetAside
              mainLabel="Access"
              media={
                <ServiceIcon hostPattern={hostPatternOf(service)} serviceType={service.type} />
              }
              title={service.name}
              description={service.description ?? undefined}
              badges={<Badge tone="outline">{SERVICE_TYPE_LABELS[service.type]}</Badge>}
            >
              <Stack gap={16}>
                <ServiceSummary service={service} />
                {canEdit && (
                  <Button variant="outline" icon="pencil" onClick={() => onEdit(service)}>
                    Edit service
                  </Button>
                )}
              </Stack>
            </SheetAside>
            <SheetHeader
              tabs={
                <Tabs
                  value={activeTab}
                  onChange={(next) => setChosenTab(next as ServiceDetailsTab)}
                >
                  <TabsList aria-label="Service sections">
                    {tabs.map((value) => (
                      <TabsTrigger
                        key={value}
                        value={value}
                        id={`${tabsId}-${value}`}
                        aria-controls={panel.id}
                      >
                        {labels[value].label}
                        {labels[value].count !== undefined && (
                          <Count tone="neutral">{labels[value].count}</Count>
                        )}
                      </TabsTrigger>
                    ))}
                  </TabsList>
                </Tabs>
              }
            />
            <SheetBody {...panel}>
              {activeTab === ServiceDetailsTab.Members ? (
                <Stack gap={16}>
                  <SmallText muted>
                    Members granted this service on its own, without an access bundle.{" "}
                    <DocumentationLink
                      href={AgentVaultDocs.serviceDirectGrants}
                      subject="direct grants"
                    />
                  </SmallText>
                  <ManageAccessPanel
                    key={service.id}
                    projectId={projectId}
                    target={{
                      type: AgentVaultGrantTargetType.Service,
                      id: service.id,
                      name: service.name
                    }}
                  />
                </Stack>
              ) : (
                <AccessBundlesPanel orgId={orgId} projectId={projectId} service={service} />
              )}
            </SheetBody>
            {activeTab === ServiceDetailsTab.Members && (
              <SheetFooter>
                <Meta mono={false}>Changes save automatically</Meta>
              </SheetFooter>
            )}
          </>
        )}
      </SheetContent>
    </Sheet>
  );
};
