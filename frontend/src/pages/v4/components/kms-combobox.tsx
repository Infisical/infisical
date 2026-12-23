import { Combobox, ComboboxFooterAction } from "@infisical/cipher/ui/combobox";

import { ExternalKmsUpgradeIntent } from "@app/components/license/UpgradeGate/capability-upgrade-intents";
import {
  OrgPermissionActions,
  OrgPermissionSubjects
} from "@app/context/OrgPermissionContext/types";
import { INTERNAL_KMS_KEY_ID } from "@app/hooks/api/kms/types";

import { useOrgPermission } from "../access/permissions";
import { useV4Adapter } from "../data/adapters";
import { useUpgradeGate } from "../license";
import { orgHref, useGo } from "../links";

export const KmsCombobox = ({
  orgId,
  label,
  value,
  onChange
}: {
  orgId: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
}) => {
  const go = useGo();
  const { permission } = useOrgPermission();
  const canReadKms = permission.can(OrgPermissionActions.Read, OrgPermissionSubjects.Kms);
  const canCreateKms = permission.can(OrgPermissionActions.Create, OrgPermissionSubjects.Kms);
  const orgSettings = useV4Adapter("orgSettings");
  const { data: externalKms = [] } = orgSettings.useExternalKmsList(orgId, { enabled: canReadKms });
  const { data: entitlements } = orgSettings.useEntitlements(orgId);
  const { openUpgradeGate, upgradeGate } = useUpgradeGate();
  return (
    <>
      <Combobox
        label={label}
        options={[
          { value: INTERNAL_KMS_KEY_ID, label: "Default Infisical KMS" },
          ...(canReadKms ? externalKms : []).map((kms) => ({ value: kms.id, label: kms.name }))
        ]}
        value={value}
        onChange={(next) => next && onChange(next)}
        footer={
          canReadKms &&
          canCreateKms && (
            <ComboboxFooterAction
              icon="plus"
              onClick={() => {
                if (entitlements && !entitlements.externalKms) {
                  openUpgradeGate({
                    paywallKey: "project.external-kms",
                    intent: { ...ExternalKmsUpgradeIntent, isEnterpriseFeature: true }
                  });
                  return;
                }
                go(orgHref(orgId, "/settings?selectedTab=tab-org-encryption"));
              }}
            >
              Add external KMS
            </ComboboxFooterAction>
          )
        }
      />
      {upgradeGate}
    </>
  );
};
