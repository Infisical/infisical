import { useState } from "react";
import { useTranslation } from "react-i18next";
import { faInfoCircle } from "@fortawesome/free-solid-svg-icons";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import { useNavigate, useSearch } from "@tanstack/react-router";

import { PageTitle } from "@app/components/PageTitle";
import { OrgPermissionGuardBanner } from "@app/components/permissions/OrgPermissionCan";
import {
  AccessRestrictedDialog,
  Button,
  LookingForOrgPageLink,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger
} from "@app/components/v3";
import { PageHeader } from "@app/components/v3/platform";
import { ROUTE_PATHS } from "@app/const/routes";
import {
  OrgPermissionActions,
  OrgPermissionGroupActions,
  OrgPermissionIdentityActions,
  OrgPermissionMemberActions,
  OrgPermissionSubjects,
  useOrganization,
  useOrgPermission
} from "@app/context";
import { OrgAccessControlTabSections } from "@app/types/org";

import { OrgGroupsTab, OrgIdentityTab, OrgMembersTab, OrgRoleTabSection } from "./components";
import { UpgradePrivilegeSystemModal } from "./components/UpgradePrivilegeSystemModal/UpgradePrivilegeSystemModal";

export const AccessManagementPage = () => {
  const { t } = useTranslation();
  const { permission } = useOrgPermission();
  const { currentOrg, isSubOrganization } = useOrganization();

  const navigate = useNavigate({
    from: ROUTE_PATHS.Organization.AccessControlPage.path
  });
  const selectedTab = useSearch({
    from: ROUTE_PATHS.Organization.AccessControlPage.id,
    select: (el) => el.selectedTab,
    structuralSharing: true
  });

  const [isUpgradePrivilegeSystemModalOpen, setIsUpgradePrivilegeSystemModalOpen] = useState(false);

  const updateSelectedTab = (tab: string) => {
    navigate({
      search: { selectedTab: tab }
    });
  };

  const tabSections = [
    {
      key: OrgAccessControlTabSections.Member,
      label: "Users",
      isHidden: permission.cannot(OrgPermissionMemberActions.Read, OrgPermissionSubjects.Member),
      requirement: {
        action: OrgPermissionMemberActions.Read,
        subject: OrgPermissionSubjects.Member,
        scope: "org" as const
      },
      component: OrgMembersTab
    },
    {
      key: OrgAccessControlTabSections.Identities,
      label: "Machine Identities",
      isHidden: permission.cannot(
        OrgPermissionIdentityActions.Read,
        OrgPermissionSubjects.Identity
      ),
      requirement: {
        action: OrgPermissionIdentityActions.Read,
        subject: OrgPermissionSubjects.Identity,
        scope: "org" as const
      },
      component: OrgIdentityTab
    },
    {
      key: OrgAccessControlTabSections.Groups,
      label: "Groups",
      isHidden: permission.cannot(OrgPermissionGroupActions.Read, OrgPermissionSubjects.Groups),
      requirement: {
        action: OrgPermissionGroupActions.Read,
        subject: OrgPermissionSubjects.Groups,
        scope: "org" as const
      },
      component: OrgGroupsTab
    },
    {
      key: OrgAccessControlTabSections.Roles,
      label: "Roles",
      isHidden: permission.cannot(OrgPermissionActions.Read, OrgPermissionSubjects.Role),
      requirement: {
        action: OrgPermissionActions.Read,
        subject: OrgPermissionSubjects.Role,
        scope: "org" as const
      },
      component: OrgRoleTabSection
    }
  ];

  const visibleTabSections = tabSections.filter((el) => !el.isHidden);
  const selectedTabSection = tabSections.find((tab) => tab.key === selectedTab);
  // A tab that exists but is permission-hidden is restricted (show the guard banner); an unknown
  // tab falls back to the first visible tab instead of showing the banner.
  const isSelectedTabRestricted = Boolean(selectedTabSection?.isHidden);
  const activeTab = selectedTabSection ? selectedTab : (visibleTabSections[0]?.key ?? selectedTab);

  return (
    <div className="mx-auto flex flex-col justify-between bg-page text-foreground-inverse">
      <PageTitle title={t("page-titles.access-control")} />
      <div className="mx-auto mb-6 w-full max-w-8xl">
        <PageHeader
          scope={isSubOrganization ? "namespace" : "org"}
          title={`${isSubOrganization ? "Sub-Organization" : "Organization"} Access Control`}
          description={`Manage fine-grained access for users, groups, roles, and machine identities within your ${isSubOrganization ? "sub-" : ""}organization resources.`}
        >
          <LookingForOrgPageLink page="accessControl" target="root" />
        </PageHeader>
        {!currentOrg.shouldUseNewPrivilegeSystem && (
          <div className="mt-4 mb-4 flex flex-col rounded-r border-l-2 border-l-project bg-label/5 px-4 py-2.5">
            <div className="mb-1 flex items-center text-sm">
              <FontAwesomeIcon icon={faInfoCircle} size="sm" className="mr-1.5 text-project" />
              Your organization is using legacy privilege management
            </div>
            <p className="mt-1 mb-2 text-sm text-label-secondary">
              We&apos;ve developed an improved privilege management system to better serve your
              security needs. Upgrade to our new permission-based approach that allows you to
              explicitly designate who can modify specific access levels, rather than relying on
              hierarchy comparisons.
            </p>
            <Button
              variant={isSubOrganization ? "sub-org" : "org"}
              className="mt-2"
              onClick={() => setIsUpgradePrivilegeSystemModalOpen(true)}
            >
              Learn More & Upgrade
            </Button>
          </div>
        )}
        <UpgradePrivilegeSystemModal
          isOpen={isUpgradePrivilegeSystemModalOpen}
          onOpenChange={setIsUpgradePrivilegeSystemModalOpen}
        />
        {visibleTabSections.length === 0 ? (
          <AccessRestrictedDialog missing={[(selectedTabSection ?? tabSections[0]).requirement]} />
        ) : (
          <Tabs value={activeTab} onValueChange={updateSelectedTab}>
            <TabsList
              variant={isSubOrganization ? "sub-org" : "org"}
              aria-label="Organization access control sections"
            >
              {visibleTabSections.map(({ key, label }) => (
                <TabsTrigger value={key} key={`org-access-tab-${key}`}>
                  {label}
                </TabsTrigger>
              ))}
            </TabsList>
            {isSelectedTabRestricted ? (
              <OrgPermissionGuardBanner
                accessRestrictedMode="dialog"
                requirement={selectedTabSection?.requirement}
              />
            ) : (
              visibleTabSections.map(({ key, component: Component }) => (
                <TabsContent value={key} key={`org-access-tab-panel-${key}`}>
                  <Component />
                </TabsContent>
              ))
            )}
          </Tabs>
        )}
      </div>
    </div>
  );
};
