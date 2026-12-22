import { Stack } from "@infisical/cipher/ui/layout";
import { Loader } from "@infisical/cipher/ui/loader";
import { PageHeader } from "@infisical/cipher/ui/page-header";
import { Tabs } from "@infisical/cipher/ui/tabs";
import { useNavigate, useSearch } from "@tanstack/react-router";

import { PageTitle } from "@app/components/PageTitle";
import {
  OrgPermissionActions,
  OrgPermissionGroupActions,
  OrgPermissionIdentityActions,
  OrgPermissionMemberActions,
  OrgPermissionSubjects
} from "@app/context/OrgPermissionContext/types";
import { OrgAccessControlTabSections } from "@app/types/org";

import { AccessFrame } from "../../access/AccessFrame";
import { OrgGroupsTab } from "../../access/org/groups";
import { OrgIdentitiesTab } from "../../access/org/identities";
import { OrgMembersTab } from "../../access/org/members";
import { OrgRolesTab } from "../../access/org/roles";
import { useOrgPermission } from "../../access/permissions";
import { AccessRestricted, orgPermission } from "../../access/ui";
import { useV4Adapter } from "../../data/adapters";
import { useV4Session } from "../../data/session/contract";
import { IdentityUsage } from "./identity-usage";
import { LegacyPrivilegeBanner } from "./upgrade-privilege-system";

const tabs = [
  {
    value: OrgAccessControlTabSections.Member,
    label: "Users",
    missing: orgPermission(OrgPermissionMemberActions.Read, OrgPermissionSubjects.Member),
    Body: OrgMembersTab
  },
  {
    value: OrgAccessControlTabSections.Identities,
    label: "Machine identities",
    missing: orgPermission(OrgPermissionIdentityActions.Read, OrgPermissionSubjects.Identity),
    Body: OrgIdentitiesTab
  },
  {
    value: OrgAccessControlTabSections.Groups,
    label: "Groups",
    missing: orgPermission(OrgPermissionGroupActions.Read, OrgPermissionSubjects.Groups),
    Body: OrgGroupsTab
  },
  {
    value: OrgAccessControlTabSections.Roles,
    label: "Roles",
    missing: orgPermission(OrgPermissionActions.Read, OrgPermissionSubjects.Role),
    Body: OrgRolesTab
  }
];

const AccessManagementPageContent = () => {
  const navigate = useNavigate({ from: "/organizations/$orgId/access-management" });
  const { selectedTab } = useSearch({ from: "/organizations/$orgId/access-management" });
  const { permission, isPending } = useOrgPermission();
  const session = useV4Session();
  const { data: organization } = useV4Adapter("access").useOrganization(session.organization.id);
  const isSubOrg = session.organization.isSubOrganization;
  const readable: Record<string, boolean> = {
    [OrgAccessControlTabSections.Member]: permission.can(
      OrgPermissionMemberActions.Read,
      OrgPermissionSubjects.Member
    ),
    [OrgAccessControlTabSections.Identities]: permission.can(
      OrgPermissionIdentityActions.Read,
      OrgPermissionSubjects.Identity
    ),
    [OrgAccessControlTabSections.Groups]: permission.can(
      OrgPermissionGroupActions.Read,
      OrgPermissionSubjects.Groups
    ),
    [OrgAccessControlTabSections.Roles]: permission.can(
      OrgPermissionActions.Read,
      OrgPermissionSubjects.Role
    )
  };
  if (isPending) return <Loader size="page" label="Loading access control" />;
  const allowed = tabs.filter((tab) => readable[tab.value]);
  const active = tabs.find((tab) => tab.value === selectedTab) ?? tabs[0];
  return (
    <AccessFrame>
      <Stack gap={24}>
        <PageHeader
          title={isSubOrg ? "Sub-organization access control" : "Organization access control"}
          description={`Control who can access this ${isSubOrg ? "sub-" : ""}organization and what they can do.`}
          tabs={
            allowed.length > 0 && (
              <Tabs
                label="Organization access control sections"
                value={active.value}
                onChange={(value) => navigate({ search: { selectedTab: value } })}
                tabs={tabs.map((tab) => ({
                  value: tab.value,
                  label: tab.label,
                  disabled: !readable[tab.value]
                }))}
              />
            )
          }
        />
        {organization && !organization.shouldUseNewPrivilegeSystem && <LegacyPrivilegeBanner />}
        {(active.value === OrgAccessControlTabSections.Member ||
          active.value === OrgAccessControlTabSections.Identities) && <IdentityUsage />}
        {allowed.length && readable[active.value] ? (
          <active.Body />
        ) : (
          <AccessRestricted missing={[active.missing]} />
        )}
      </Stack>
    </AccessFrame>
  );
};

export const AccessManagementPage = () => (
  <>
    <PageTitle title="Access control" />
    <AccessManagementPageContent />
  </>
);
