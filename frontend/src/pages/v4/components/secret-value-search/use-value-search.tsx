import { useState } from "react";

import { SecretAccessInsightsUpgradeIntent } from "@app/components/license/UpgradeGate/upgrade-intents";
import {
  OrgPermissionSecretsManagementInsightsActions,
  OrgPermissionSubjects
} from "@app/context/OrgPermissionContext/types";

import { useOrgId, useOrgPermission } from "../../access/permissions";
import { useV4Adapter } from "../../data/adapters";
import { useUpgradeGate } from "../../license";
import { ValueSearchSheet } from "./value-search-sheet";

export const useValueSearch = () => {
  const orgId = useOrgId();
  const { permission } = useOrgPermission();
  const canSearch = permission.can(
    OrgPermissionSecretsManagementInsightsActions.SearchAllSecretValues,
    OrgPermissionSubjects.SecretsManagementInsights
  );
  const { data: subscription } = useV4Adapter("secretInsights").useSubscription(orgId);
  const hasPlan = Boolean(subscription?.secretAccessInsights);
  const [openOrgId, setOpenOrgId] = useState<string>();
  const { openUpgradeGate, upgradeGate } = useUpgradeGate();

  const open = () => {
    if (hasPlan) setOpenOrgId(orgId);
    else
      openUpgradeGate({
        intent: SecretAccessInsightsUpgradeIntent,
        paywallKey: "organization.secret-insights"
      });
  };

  return {
    canSearch: canSearch && subscription !== undefined,
    hasPlan,
    open,
    element: (
      <>
        {canSearch && (
          <ValueSearchSheet
            orgId={orgId}
            open={openOrgId === orgId}
            onOpenChange={(isOpen) => setOpenOrgId(isOpen ? orgId : undefined)}
          />
        )}
        {upgradeGate}
      </>
    )
  };
};
