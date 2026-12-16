import { type ReactNode, useId, useState } from "react";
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
  displayHostPattern,
  hasDatabase,
  hostPatternOf,
  SERVICE_TYPE_LABELS,
  TRANSPORT_LABELS
} from "@app/components/agent-vault/service-sheet/serviceSchema";
import {
  ORG_CONNECTION_LABELS,
  OrgConnection,
  orgConnectionOf,
  orgConnectionReasonOf
} from "@app/components/agent-vault/serviceConnection";
import { allResourcesSearch } from "@app/helpers/agentVaultResourceView";
import {
  AgentVaultCredentialType,
  AgentVaultGrantTargetType,
  AgentVaultServiceType
} from "@app/hooks/api/agentVault/enums";
import type { TAgentVaultNativeTls, TAgentVaultService } from "@app/hooks/api/agentVault/types";

import { v4Path } from "../../links";
import { AgentVaultDocs, formatDay, targetOf } from "./agent-vault-utils";
import { ManageAccessPanel } from "./manage-access-sheet";
import { OrgConnectionBadge, type TListedService } from "./services-table";
import { ServiceIcon } from "./shared";

import css from "./resources.module.css";

const bundleRoute = v4Path(
  "/organizations/$orgId/projects/agent-vault/$projectId/access-bundles/$accessBundleId"
);

export enum ServiceDetailsTab {
  DirectAccess = "direct-access",
  AccessBundles = "access-bundles"
}

// A short list reads better by name; a long one would push the rest of the details out of view.
const TOOLS_LISTED = 5;

const tlsSummary = (tls: TAgentVaultNativeTls) => {
  if (!tls.enabled) return "Off";
  if (!tls.verify) return "On, doesn't verify the certificate";
  return tls.ca ? "On, verifies the certificate with a custom CA" : "On, verifies the certificate";
};

const TargetValue = ({ service }: { service: TAgentVaultService }) => {
  if (service.type !== AgentVaultServiceType.Http)
    return <span className={css.wrapAnywhere}>{targetOf(service)}</span>;
  return (
    <Stack gap={2}>
      {displayHostPattern(service.hostPattern)
        .split(", ")
        .map((host) => (
          <span key={host} className={css.wrapAnywhere}>
            {host}
          </span>
        ))}
    </Stack>
  );
};

const ConnectionValue = ({
  service,
  connection
}: {
  service: TAgentVaultService;
  connection: Exclude<OrgConnection, OrgConnection.Passthrough>;
}) => {
  const reason = orgConnectionReasonOf(service, connection);
  return (
    <Stack gap={4} align="start">
      {connection === OrgConnection.EachMember ? (
        <span>{ORG_CONNECTION_LABELS[connection]}</span>
      ) : (
        <OrgConnectionBadge connection={connection} />
      )}
      {reason && <SmallText muted>{reason}</SmallText>}
    </Stack>
  );
};

const detailsOf = (service: TAgentVaultService): DataListItem[] => {
  const { credential } = service;
  const connection = orgConnectionOf(service);
  const orgOAuth =
    credential.type === AgentVaultCredentialType.OAuth && connection !== OrgConnection.EachMember
      ? credential
      : null;
  const items: [string, ReactNode][] = [
    [
      service.type === AgentVaultServiceType.Mcp ? "Server URL" : "Target",
      <TargetValue key="target" service={service} />
    ]
  ];
  if (service.type === AgentVaultServiceType.Mcp) {
    const tools = service.allowedTools;
    let toolsText = "All tools";
    if (tools) toolsText = tools.length > TOOLS_LISTED ? `${tools.length} tools` : tools.join(", ");
    items.push(["Transport", TRANSPORT_LABELS[service.transport]], ["Tools", toolsText]);
  }
  if (service.type === AgentVaultServiceType.Http)
    items.push(
      [
        "Methods",
        service.allowedMethods?.length ? service.allowedMethods.join(", ") : "All methods"
      ],
      [
        "Path prefixes",
        service.allowedPathPrefixes?.length ? service.allowedPathPrefixes.join(", ") : "Every path"
      ]
    );
  if (hasDatabase(service.type) && "tls" in service) items.push(["TLS", tlsSummary(service.tls)]);
  items.push(["Credential", credentialLabel(service.type, credential.type)]);
  if (connection !== OrgConnection.Passthrough)
    items.push([
      "Connection",
      <ConnectionValue key="connection" service={service} connection={connection} />
    ]);
  if (orgOAuth?.variable) items.push(["OAuth variable", orgOAuth.variable.key]);
  else if (orgOAuth?.grantedScopes.length)
    items.push(["Scopes", orgOAuth.grantedScopes.join(", ")]);
  if (orgOAuth?.authorizedAt) items.push(["Signed in", formatDay(orgOAuth.authorizedAt)]);
  if ("customHeaders" in service && service.customHeaders.length)
    items.push(["Custom headers", service.customHeaders.map((header) => header.name).join(", ")]);
  if (service.type === AgentVaultServiceType.Http && service.substitutions.length)
    items.push([
      "Substitutions",
      service.substitutions.map((substitution) => substitution.placeholder).join(", ")
    ]);
  // Left out for a caller who can't read hooks, so no row claims there is none.
  if (service.hook !== undefined) items.push(["Hook", service.hook?.name ?? "Off"]);
  items.push(["Created", formatDay(service.createdAt)]);
  if (service.updatedAt !== service.createdAt)
    items.push(["Updated", formatDay(service.updatedAt)]);
  return items;
};

const ServiceSummary = ({ service }: { service: TListedService }) => (
  <DataList variant="props" items={detailsOf(service)} />
);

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
    ...(canManageGrants ? [ServiceDetailsTab.DirectAccess] : []),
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
    [ServiceDetailsTab.DirectAccess]: { label: "Direct access", count: grantCount },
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
              <ServiceSummary service={service} />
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
              {activeTab === ServiceDetailsTab.DirectAccess ? (
                <Stack gap={16}>
                  <SmallText muted>
                    Users, groups and machine identities who can use this service without an access
                    bundle.{" "}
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
            {(canEdit || activeTab === ServiceDetailsTab.DirectAccess) && (
              <SheetFooter
                start={
                  activeTab === ServiceDetailsTab.DirectAccess && (
                    <Meta mono={false}>Changes save automatically</Meta>
                  )
                }
              >
                {canEdit && (
                  <Button variant="outline" icon="pencil" onClick={() => onEdit(service)}>
                    Edit service
                  </Button>
                )}
              </SheetFooter>
            )}
          </>
        )}
      </SheetContent>
    </Sheet>
  );
};
