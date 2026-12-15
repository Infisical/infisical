import { useState } from "react";
import type { SwitcherAction, SwitcherOption } from "@infisical/cipher/ui/switcher";

import {
  OrgPermissionSubjects,
  OrgPermissionSubOrgActions
} from "@app/context/OrgPermissionContext/types";

import { useOrgPermission } from "../access/permissions";
import { useV4Adapter } from "../data/adapters";
import { useV4Session } from "../data/session/contract";
import { orgHref } from "../links";
import { V4_DEMO_ORG_ID } from "../mode";
import { SubOrgDialog } from "../organization/SettingsPage/sub-org-dialog";

import styles from "./shell.module.css";

const SUB_ORG_LIMIT = 1000;

export const useSubOrgSwitcher = ({
  orgId,
  go,
  switchTo
}: {
  orgId: string;
  go: (href: string) => void;
  switchTo: (id: string) => void;
}) => {
  const { organization } = useV4Session();
  const { permission } = useOrgPermission();
  const adapter = useV4Adapter("orgSettings");
  const { data: entitlements } = adapter.useEntitlements(orgId);
  const entitled = Boolean(entitlements?.subOrganization);
  const { data } = adapter.useSubOrganizations(
    { isAccessible: true, limit: SUB_ORG_LIMIT },
    { enabled: entitled }
  );
  const [creating, setCreating] = useState(false);
  const isDemo = orgId === V4_DEMO_ORG_ID;
  const rootId = isDemo ? orgId : organization.rootId;

  const fetched = entitled ? (data?.organizations ?? []) : [];
  const inside = organization.isSubOrganization && organization.id !== organization.rootId;
  const subOrgs =
    inside && !fetched.some((entry) => entry.id === organization.id)
      ? [organization, ...fetched]
      : fetched.filter((entry) => entry.id !== organization.rootId);
  const canCreate =
    entitled &&
    !organization.isSubOrganization &&
    permission.can(OrgPermissionSubOrgActions.Create, OrgPermissionSubjects.SubOrganization);
  const canManage =
    entitled &&
    (subOrgs.length > 0 || canCreate) &&
    permission.can(OrgPermissionSubOrgActions.Edit, OrgPermissionSubjects.SubOrganization);

  const options: SwitcherOption[] = subOrgs.map((entry) => ({
    value: entry.id,
    label: entry.name,
    group: "Current organization",
    media: <span aria-hidden className={styles.subOrgGuide} />
  }));
  const actions: SwitcherAction[] = [
    ...(canCreate
      ? [
          {
            label: "New sub-organization",
            icon: "plus" as const,
            onSelect: () => setCreating(true)
          }
        ]
      : []),
    ...(canManage
      ? [
          {
            label: "Manage sub-organizations",
            icon: "building" as const,
            onSelect: () => {
              if (inside) switchTo(rootId);
              go(orgHref(rootId, "/settings?selectedTab=tab-sub-organizations"));
            }
          }
        ]
      : [])
  ];
  const dialog = creating && (
    <SubOrgDialog
      editing={{ mode: "create" }}
      onClose={() => setCreating(false)}
      onCreated={(subOrg) => {
        if (isDemo) return;
        switchTo(subOrg.id);
        go(orgHref(subOrg.id, "/projects"));
      }}
    />
  );
  return { subOrgs, options, actions, dialog };
};
