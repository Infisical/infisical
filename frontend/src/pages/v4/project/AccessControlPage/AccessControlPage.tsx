import type { ReactNode } from "react";
import { Button } from "@infisical/cipher/ui/button";
import { Stack } from "@infisical/cipher/ui/layout";
import { PageHeader } from "@infisical/cipher/ui/page-header";
import { Tabs } from "@infisical/cipher/ui/tabs";
import { useSearch } from "@tanstack/react-router";

import { PageTitle } from "@app/components/PageTitle";
import {
  ProjectPermissionActions,
  ProjectPermissionAgentVaultSessionActions,
  ProjectPermissionIdentityActions,
  ProjectPermissionMemberActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import { ProjectType } from "@app/hooks/api/projects/types";
import { OrgAccessControlTabSections } from "@app/types/org";
import { ProjectAccessControlTabs } from "@app/types/project";

import { AccessFrame } from "../../access/AccessFrame";
import { accessLinks } from "../../access/links";
import { useGo } from "../../access/navigation";
import { useProjectPermission } from "../../access/permissions";
import { AgentVaultApplicationsTab } from "../../access/product/agent-vault/applications";
import { AgentVaultGroupsTab } from "../../access/product/agent-vault/groups";
import { AgentVaultIdentitiesTab } from "../../access/product/agent-vault/identities";
import { AgentVaultMembersTab } from "../../access/product/agent-vault/members";
import { PamGroupsTab } from "../../access/product/pam/groups";
import { PamIdentitiesTab } from "../../access/product/pam/identities";
import { PamMembersTab } from "../../access/product/pam/members";
import { ProjectGroupsTab } from "../../access/project/groups";
import { ProjectIdentitiesTab } from "../../access/project/identities";
import { ProjectMembersTab } from "../../access/project/members";
import { ProjectRolesTab } from "../../access/project/roles";
import { ORG_SCOPED_ACCESS_PRODUCTS, useProjectScope } from "../../access/project/scope";
import { ServiceTokensTab } from "../../access/project/service-tokens";
import { AccessRestricted, type MissingPermission, projectPermission } from "../../access/ui";
import { useV4Adapter } from "../../data/adapters";
import { productOf } from "../../shell/navigation";
import { PageLoader } from "../../shell/project-gate";

type AccessTab = {
  value: ProjectAccessControlTabs;
  label: string;
  missing: MissingPermission;
  Body: () => ReactNode;
};

const tabs: AccessTab[] = [
  {
    value: ProjectAccessControlTabs.Member,
    label: "Users",
    missing: projectPermission(ProjectPermissionMemberActions.Read, ProjectPermissionSub.Member),
    Body: ProjectMembersTab
  },
  {
    value: ProjectAccessControlTabs.Identities,
    label: "Machine identities",
    missing: projectPermission(
      ProjectPermissionIdentityActions.Read,
      ProjectPermissionSub.Identity
    ),
    Body: ProjectIdentitiesTab
  },
  {
    value: ProjectAccessControlTabs.Groups,
    label: "Groups",
    missing: projectPermission(ProjectPermissionActions.Read, ProjectPermissionSub.Groups),
    Body: ProjectGroupsTab
  },
  {
    value: ProjectAccessControlTabs.ServiceTokens,
    label: "Service tokens",
    missing: projectPermission(ProjectPermissionActions.Read, ProjectPermissionSub.ServiceTokens),
    Body: ServiceTokensTab
  },
  {
    value: ProjectAccessControlTabs.Roles,
    label: "Roles",
    missing: projectPermission(ProjectPermissionActions.Read, ProjectPermissionSub.Role),
    Body: ProjectRolesTab
  }
];

// Every member's connected apps, and which apps the project allows, which is a project setting.
const agentVaultApplications: AccessTab = {
  value: ProjectAccessControlTabs.Applications,
  label: "Applications",
  missing: projectPermission(
    ProjectPermissionAgentVaultSessionActions.ReadAny,
    ProjectPermissionSub.AgentVaultSessions
  ),
  Body: AgentVaultApplicationsTab
};

const tabFor = (value: ProjectAccessControlTabs) => tabs.find((entry) => entry.value === value)!;

const PRODUCT_ROLE_MODEL = new Set([ProjectType.PAM, ProjectType.AgentVault]);

const productTabs = (projectType: ProjectType): (AccessTab & { urlOnly?: boolean })[] => {
  switch (projectType) {
    case ProjectType.SecretManager:
      return tabs;
    case ProjectType.CertificateManager:
      return tabs
        .filter((entry) => entry.value !== ProjectAccessControlTabs.ServiceTokens)
        .map((entry) =>
          entry.value === ProjectAccessControlTabs.Roles ? { ...entry, urlOnly: true } : entry
        );
    case ProjectType.PAM:
      return [
        { ...tabFor(ProjectAccessControlTabs.Member), label: "Members", Body: PamMembersTab },
        { ...tabFor(ProjectAccessControlTabs.Groups), Body: PamGroupsTab },
        {
          ...tabFor(ProjectAccessControlTabs.Identities),
          label: "Identities",
          Body: PamIdentitiesTab
        }
      ];
    case ProjectType.AgentVault:
      return [
        { ...tabFor(ProjectAccessControlTabs.Member), Body: AgentVaultMembersTab },
        { ...tabFor(ProjectAccessControlTabs.Identities), Body: AgentVaultIdentitiesTab },
        { ...tabFor(ProjectAccessControlTabs.Groups), Body: AgentVaultGroupsTab },
        agentVaultApplications
      ];
    case ProjectType.InfraManager:
      return tabs.filter(
        (entry) =>
          entry.value !== ProjectAccessControlTabs.ServiceTokens &&
          entry.value !== ProjectAccessControlTabs.Identities
      );
    default:
      return tabs.filter((entry) => entry.value !== ProjectAccessControlTabs.ServiceTokens);
  }
};

type SectionTabsProps = {
  tabs: AccessTab[];
  value: ProjectAccessControlTabs;
  onChange: (value: ProjectAccessControlTabs) => void;
  counts?: Partial<Record<ProjectAccessControlTabs, number>>;
};

const SectionTabs = ({ tabs: sections, value, onChange, counts }: SectionTabsProps) => (
  <Tabs
    label="Project access control sections"
    value={value}
    onChange={(next) => onChange(next as ProjectAccessControlTabs)}
    tabs={sections.map((tab) => ({
      value: tab.value,
      label: tab.label,
      count: counts?.[tab.value]
    }))}
  />
);

const PamSectionTabs = (props: Omit<SectionTabsProps, "counts">) => {
  const { projectId, projectType } = useProjectScope();
  const access = useV4Adapter("access");
  const { data: users } = access.useProjectUsers(projectId);
  const { data: groups } = access.useProjectGroups(projectId, projectType);
  const { data: identities } = useV4Adapter("pam").useProductIdentities();
  return (
    <SectionTabs
      {...props}
      counts={{
        [ProjectAccessControlTabs.Member]: users?.length,
        [ProjectAccessControlTabs.Groups]: groups?.length,
        [ProjectAccessControlTabs.Identities]: identities?.length
      }}
    />
  );
};

const AccessControlPageContent = () => {
  const go = useGo();
  const scope = useProjectScope();
  const { orgId, projectId, projectType } = scope;
  const { selectedTab } = useSearch({ strict: false });
  const { permission, isPending } = useProjectPermission(projectId);
  const readable: Record<ProjectAccessControlTabs, boolean> = {
    [ProjectAccessControlTabs.Member]: permission.can(
      ProjectPermissionMemberActions.Read,
      ProjectPermissionSub.Member
    ),
    [ProjectAccessControlTabs.Identities]: permission.can(
      ProjectPermissionIdentityActions.Read,
      ProjectPermissionSub.Identity
    ),
    [ProjectAccessControlTabs.Groups]: permission.can(
      ProjectPermissionActions.Read,
      ProjectPermissionSub.Groups
    ),
    [ProjectAccessControlTabs.ServiceTokens]: permission.can(
      ProjectPermissionActions.Read,
      ProjectPermissionSub.ServiceTokens
    ),
    [ProjectAccessControlTabs.Roles]: permission.can(
      ProjectPermissionActions.Read,
      ProjectPermissionSub.Role
    ),
    [ProjectAccessControlTabs.Applications]:
      permission.can(ProjectPermissionActions.Read, ProjectPermissionSub.Settings) &&
      permission.can(
        ProjectPermissionAgentVaultSessionActions.ReadAny,
        ProjectPermissionSub.AgentVaultSessions
      )
  };
  if (isPending) return <PageLoader label="Loading access control" />;
  const available = productTabs(projectType).filter(
    ({ value }) => value !== ProjectAccessControlTabs.Applications || readable[value]
  );
  const visible = available.filter((tab) => !tab.urlOnly);
  const active = available.find((tab) => tab.value === selectedTab) ?? visible[0];
  const restricted =
    projectType === ProjectType.AgentVault
      ? !readable[ProjectAccessControlTabs.Member]
      : !readable[active.value];
  const productLabel = productOf(projectType).label;
  const orgScoped = ORG_SCOPED_ACCESS_PRODUCTS.has(projectType);
  const SectionTabsFor = projectType === ProjectType.PAM ? PamSectionTabs : SectionTabs;
  return (
    <AccessFrame>
      <Stack gap={24}>
        <PageHeader
          title={orgScoped ? "Access control" : "Project access control"}
          description={`Control who can access ${orgScoped ? productLabel : "this project"} and what they can do.`}
          actions={
            PRODUCT_ROLE_MODEL.has(projectType) ? undefined : (
              <Button variant="ghost" iconRight="chev-right" asChild>
                <a href={accessLinks.org(orgId, OrgAccessControlTabSections.Member)}>
                  Org access control
                </a>
              </Button>
            )
          }
          tabs={
            <SectionTabsFor
              tabs={visible}
              value={active.value}
              onChange={(value) => go(accessLinks.project(scope, value))}
            />
          }
        />
        {restricted ? (
          <AccessRestricted
            missing={[
              projectType === ProjectType.AgentVault
                ? tabFor(ProjectAccessControlTabs.Member).missing
                : active.missing
            ]}
          />
        ) : (
          <active.Body />
        )}
      </Stack>
    </AccessFrame>
  );
};

export const AccessControlPage = () => (
  <>
    <PageTitle title="Access control" />
    <AccessControlPageContent />
  </>
);
