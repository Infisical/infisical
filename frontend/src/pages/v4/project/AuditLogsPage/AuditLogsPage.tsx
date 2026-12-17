import { Button } from "@infisical/cipher/ui/button";
import { DocumentationLink } from "@infisical/cipher/ui/documentation-link";
import { Stack } from "@infisical/cipher/ui/layout";
import { PageHeader } from "@infisical/cipher/ui/page-header";
import { Tabs } from "@infisical/cipher/ui/tabs";
import { Link, useNavigate, useParams, useSearch } from "@tanstack/react-router";

import { PageTitle } from "@app/components/PageTitle";
import {
  ProjectPermissionAuditLogsActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import { ProjectType } from "@app/hooks/api/projects/types";

import { useProjectPermission } from "../../access/permissions";
import { useProjectScope } from "../../access/project/scope";
import { AccessRestricted, projectPermission } from "../../access/ui";
import {
  CertManagerNotSetUp,
  useCertManagerProjectId
} from "../../cert-manager/components/certificate";
import { useV4Adapter } from "../../data/adapters";
import { useV4Session } from "../../data/session/contract";
import { orgHref, useGo } from "../../links";
import { AuditLogsTab } from "../../organization/AuditLogsPage/AuditLogsPage";
import { PageLoader } from "../../shell/project-gate";
import { type Scope, scopeOf } from "./scope";
import { AuditLogSettings } from "./settings";

const tabs = [
  { value: "audit-logs", label: "Audit logs" },
  { value: "settings", label: "Settings" }
];

const ProjectAuditLogs = ({
  projectId,
  projectType,
  settingsTab = false
}: Scope & { settingsTab?: boolean }) => {
  const navigate = useNavigate();
  const go = useGo();
  const { organization } = useV4Session();
  const { selectedTab } = useSearch({ strict: false });
  const { permission, isPending } = useProjectPermission(projectId);
  const activeTab =
    settingsTab && tabs.some((tab) => tab.value === selectedTab) ? selectedTab : "audit-logs";
  const readable =
    projectType === ProjectType.PAM ||
    permission.can(ProjectPermissionAuditLogsActions.Read, ProjectPermissionSub.AuditLogs);

  let body = <AuditLogsTab project={{ id: projectId, type: projectType }} />;
  if (activeTab === "settings")
    body = <AuditLogSettings projectId={projectId} projectType={projectType} />;
  else if (!readable)
    body = (
      <AccessRestricted
        missing={[
          projectPermission(ProjectPermissionAuditLogsActions.Read, ProjectPermissionSub.AuditLogs)
        ]}
      />
    );

  return (
    <Stack gap={24}>
      <PageHeader
        title="Audit logs"
        description={`Review who did what in ${scopeOf(projectType)}, and when.`}
        badges={
          <DocumentationLink
            href="https://infisical.com/docs/documentation/platform/audit-logs"
            subject="audit logs"
          />
        }
        actions={
          <Button variant="ghost" iconRight="chev-right" asChild>
            <Link {...go.link(orgHref(organization.id, "/audit-logs"))}>
              {organization.isSubOrganization ? "Sub-org audit logs" : "Org audit logs"}
            </Link>
          </Button>
        }
        tabs={
          settingsTab ? (
            <Tabs
              label="Audit log sections"
              value={activeTab}
              onValueChange={(next) =>
                navigate({
                  to: ".",
                  search: (prev) => ({ ...prev, selectedTab: next })
                })
              }
              tabs={tabs.map((tab) => ({ ...tab, content: null }))}
            />
          ) : undefined
        }
      />
      {isPending ? <PageLoader label="Loading audit logs" /> : body}
    </Stack>
  );
};

const ProjectAuditLogsBody = () => {
  const { projectId, projectType } = useProjectScope();
  return <ProjectAuditLogs key={projectId} projectId={projectId} projectType={projectType} />;
};

const InfraAuditLogsBody = () => {
  const { projectId, projectType } = useProjectScope();
  return (
    <ProjectAuditLogs key={projectId} projectId={projectId} projectType={projectType} settingsTab />
  );
};

const CertManagerAuditLogsBody = () => {
  const { orgId } = useParams({ from: "/v4/organizations/$orgId" });
  const { projectId, isPending } = useCertManagerProjectId(orgId);
  if (isPending) return <PageLoader label="Loading audit logs" />;
  if (!projectId) return <CertManagerNotSetUp orgId={orgId} />;
  return <ProjectAuditLogs projectId={projectId} projectType={ProjectType.CertificateManager} />;
};

const PamAuditLogsBody = () => {
  const { orgId } = useParams({ from: "/v4/organizations/$orgId" });
  const { data: projectId, isPending } = useV4Adapter("auditLogs").usePamProjectId(orgId);
  if (isPending || !projectId) return <PageLoader label="Loading audit logs" />;
  return <ProjectAuditLogs projectId={projectId} projectType={ProjectType.PAM} settingsTab />;
};

const withAuditLogsTitle = (Body: () => React.JSX.Element) => () => (
  <>
    <PageTitle title="Audit logs" />
    <Body />
  </>
);

export const ProjectAuditLogsPage = withAuditLogsTitle(ProjectAuditLogsBody);
export const CertManagerAuditLogsPage = withAuditLogsTitle(CertManagerAuditLogsBody);
export const PamAuditLogsPage = withAuditLogsTitle(PamAuditLogsBody);
export const InfraAuditLogsPage = withAuditLogsTitle(InfraAuditLogsBody);
