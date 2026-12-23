import { useEffect, useState } from "react";
import { Button } from "@infisical/cipher/ui/button";
import { DocumentationLink } from "@infisical/cipher/ui/documentation-link";
import { Inline, Stack } from "@infisical/cipher/ui/layout";
import { PageHeader } from "@infisical/cipher/ui/page-header";
import { Tabs } from "@infisical/cipher/ui/tabs";
import { useNavigate, useParams, useSearch } from "@tanstack/react-router";

import { GatewayPoolsUpgradeIntent } from "@app/components/license/UpgradeGate/capability-upgrade-intents";
import { PageTitle } from "@app/components/PageTitle";
import {
  OrgGatewayPermissionActions,
  OrgGatewayPoolPermissionActions,
  OrgPermissionSubjects,
  OrgRelayPermissionActions
} from "@app/context/OrgPermissionContext/types";
import { AlertResourceType } from "@app/hooks/api/alerts/types";

import { useOrgPermission } from "../../access/permissions";
import { RESTRICTED } from "../../access/ui";
import { ResourceAlertAction } from "../../components/resource-alerts";
import { useV4Adapter } from "../../data/adapters";
import { UpgradeGate } from "../../license";
import { v4Path } from "../../links";
import { useOrgPageScope } from "../../shell/page-scope";
import { GatewaysPanel } from "./gateways";
import { RelaysPanel } from "./relays";

const routeId = v4Path("/organizations/$orgId/networking/");

const docs = {
  "all-gateways": "https://infisical.com/docs/documentation/platform/gateways/overview",
  "gateway-pools": "https://infisical.com/docs/documentation/platform/gateways/gateway-pools",
  relays: "https://infisical.com/docs/documentation/platform/gateways/relay-deployment"
};

export type NetworkingDialog = "gateway" | "pool" | "relay" | "upgrade" | "upgrade-require-pools";

export const NetworkingPage = () => {
  const scope = useOrgPageScope();
  const { orgId } = useParams({ from: routeId });
  const { selectedTab, gatewayView = "all-gateways", action } = useSearch({ from: routeId });
  const navigate = useNavigate({ from: v4Path("/organizations/$orgId/networking") });
  const { permission } = useOrgPermission();
  const { data: subscription } = useV4Adapter("networking").useSubscription(orgId);
  const [dialog, setDialog] = useState<NetworkingDialog>();
  const isRelays = selectedTab === "relays";
  const isPools = !isRelays && gatewayView === "gateway-pools";

  useEffect(() => {
    if (action !== "deploy-relay") return;
    setDialog("relay");
    navigate({ search: (prev) => ({ ...prev, action: undefined }), replace: true });
  }, [action, navigate]);

  const canCreateGateway = permission.can(
    OrgGatewayPermissionActions.CreateGateways,
    OrgPermissionSubjects.Gateway
  );
  const canCreatePool = permission.can(
    OrgGatewayPoolPermissionActions.CreateGatewayPools,
    OrgPermissionSubjects.GatewayPool
  );
  const canCreateRelay = permission.can(
    OrgRelayPermissionActions.CreateRelays,
    OrgPermissionSubjects.Relay
  );

  let create = (
    <Button
      variant="accent"
      icon="plus"
      disabledReason={canCreateGateway ? undefined : RESTRICTED}
      onClick={() => setDialog("gateway")}
    >
      Create gateway
    </Button>
  );
  if (isPools)
    create = (
      <Button
        variant="accent"
        icon="plus"
        disabledReason={canCreatePool ? undefined : RESTRICTED}
        onClick={() => setDialog(subscription?.gatewayPool ? "pool" : "upgrade")}
      >
        Create pool
      </Button>
    );
  if (isRelays)
    create = (
      <Button
        variant="accent"
        icon="plus"
        disabledReason={canCreateRelay ? undefined : RESTRICTED}
        onClick={() => setDialog("relay")}
      >
        Create relay
      </Button>
    );

  const canEditGateways = permission.can(
    OrgGatewayPermissionActions.EditGateways,
    OrgPermissionSubjects.Gateway
  );
  if (!isRelays)
    create = (
      <Inline gap={8} wrap={false}>
        <ResourceAlertAction resourceType={AlertResourceType.Gateway} canEdit={canEditGateways} />
        {create}
      </Inline>
    );

  const closeDialog = () => setDialog(undefined);

  return (
    <Stack gap={24}>
      <PageTitle title="Networking" />
      <PageHeader
        scope={scope}
        title="Networking"
        description="Gateways and relays connect Infisical to your private infrastructure."
        badges={
          <DocumentationLink
            href={docs[isRelays ? "relays" : gatewayView]}
            subject={isRelays ? "relays" : "gateways"}
          />
        }
        actions={create}
        tabs={
          <Tabs
            label="Networking sections"
            value={isRelays ? "relays" : "gateways"}
            onChange={(value) =>
              navigate({
                search: { selectedTab: value as "gateways" | "relays" },
                replace: true
              })
            }
            tabs={[
              { value: "gateways", label: "Gateways", content: null },
              { value: "relays", label: "Relays", content: null }
            ]}
          />
        }
      />
      {isRelays ? (
        <RelaysPanel creating={dialog === "relay"} onCloseCreate={closeDialog} />
      ) : (
        <GatewaysPanel
          view={gatewayView}
          onViewChange={(view) =>
            navigate({ search: (prev) => ({ ...prev, gatewayView: view }), replace: true })
          }
          dialog={dialog}
          onDialogChange={setDialog}
        />
      )}
      <UpgradeGate
        paywallKey="organization.gateway"
        isOpen={dialog === "upgrade"}
        onOpenChange={(open) => !open && closeDialog()}
        intent={GatewayPoolsUpgradeIntent}
      />
      <UpgradeGate
        paywallKey="organization.gateway.require-pools"
        isOpen={dialog === "upgrade-require-pools"}
        onOpenChange={(open) => !open && closeDialog()}
        intent={GatewayPoolsUpgradeIntent}
      />
    </Stack>
  );
};
