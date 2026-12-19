import { useSearch } from "@tanstack/react-router";

import {
  ProjectPermissionActions,
  ProjectPermissionAgentVaultSessionActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import { canManageAgentVaultHooks } from "@app/helpers/agentVaultPermissions";

import { useProjectPermission } from "../../access/permissions";
import { useProjectScope } from "../../access/project/scope";
import { orgHref } from "../../links";
import { ProjectAuditLogSettings } from "../../project/AuditLogsPage/settings";
import { ProjectGeneralSettings } from "../../project/SettingsPage/general";
import { ProjectSettingsLayout } from "../../project/SettingsPage/layout";
import { HooksList } from "../resources/hooks";
import { AllowedAppsTab } from "./connected-apps/connected-apps-tab";
import { SessionLogsTab } from "./session-logs/session-logs";

const AgentVaultGeneral = () => <ProjectGeneralSettings dangerNeedsDeletePermission />;

const AgentVaultHooksTab = () => {
  const { orgId, projectId } = useProjectScope();
  return <HooksList orgId={orgId} projectId={projectId} />;
};

export const AgentVaultSettingsPage = () => {
  const { selectedTab } = useSearch({
    from: "/organizations/$orgId/projects/agent-vault/$projectId/settings"
  });
  const { orgId, projectId } = useProjectScope();
  const { permission } = useProjectPermission(projectId);
  const canReadSessionLogSettings = permission.can(
    ProjectPermissionActions.Read,
    ProjectPermissionSub.Settings
  );
  const canReadConnectedApps =
    canReadSessionLogSettings &&
    permission.can(
      ProjectPermissionAgentVaultSessionActions.ReadAny,
      ProjectPermissionSub.AgentVaultSessions
    );
  return (
    <ProjectSettingsLayout
      tabs={[
        {
          key: "tab-project-general",
          name: "General",
          description: "The project's name and description, and who can delete or leave it.",
          Body: AgentVaultGeneral
        },
        {
          key: "tab-hooks",
          name: "Hooks",
          description:
            "Your own servers that allow or refuse an agent's requests. Add one to a service from its Hook step.",
          hidden: !canManageAgentVaultHooks(permission),
          Body: AgentVaultHooksTab
        },
        {
          key: "tab-allowed-mcp-apps",
          name: "Allowed MCP apps",
          description: "Choose which apps members can connect through MCP gateways.",
          hidden: !canReadConnectedApps,
          Body: AllowedAppsTab
        },
        {
          key: "tab-session-logs",
          name: "Session logs",
          description: "Record your agents' requests and choose where the logs are stored.",
          hidden: !canReadSessionLogSettings,
          Body: SessionLogsTab
        },
        {
          key: "tab-audit-logs",
          name: "Audit logs",
          description: "Choose which events this project records and how long it keeps them.",
          Body: ProjectAuditLogSettings
        }
      ]}
      selectedTab={selectedTab}
      generalHref={orgHref(orgId, `/projects/agent-vault/${projectId}/settings`)}
    />
  );
};
