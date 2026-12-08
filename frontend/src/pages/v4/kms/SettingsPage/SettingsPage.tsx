import { useSearch } from "@tanstack/react-router";

import { useProjectScope } from "../../access/project/scope";
import { orgHref } from "../../links";
import { ProjectAuditLogSettings } from "../../project/AuditLogsPage/settings";
import { ProjectGeneralSettings } from "../../project/SettingsPage/general";
import { ProjectSettingsLayout } from "../../project/SettingsPage/layout";

export const SettingsPage = () => {
  const { selectedTab } = useSearch({
    from: "/v4/organizations/$orgId/projects/kms/$projectId/settings"
  });
  const { orgId, projectId } = useProjectScope();
  return (
    <ProjectSettingsLayout
      tabs={[
        { key: "tab-project-general", name: "General", Body: ProjectGeneralSettings },
        { key: "tab-audit-logs", name: "Audit logs", Body: ProjectAuditLogSettings }
      ]}
      selectedTab={selectedTab}
      generalHref={orgHref(orgId, `/projects/kms/${projectId}/settings`)}
    />
  );
};
