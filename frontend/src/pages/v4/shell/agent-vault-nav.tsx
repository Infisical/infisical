import { type ReactNode, useMemo } from "react";
import { Badge } from "@infisical/cipher/ui/badge";

import {
  ProjectPermissionActions,
  ProjectPermissionAgentVaultSessionActions,
  ProjectPermissionAgentVaultSkillActions,
  ProjectPermissionAgentVaultVariableActions,
  ProjectPermissionAuditLogsActions,
  ProjectPermissionIdentityActions,
  ProjectPermissionMemberActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import {
  canManageAgentVaultAccessBundles,
  canManageAgentVaultProxies,
  canManageAgentVaultServices,
  canManageAgentVaultSkills
} from "@app/helpers/agentVaultPermissions";
import { isAgentVaultSessionLogBlockedByPlan } from "@app/helpers/agentVaultSessionLogs";
import { AgentVaultVariableScope } from "@app/hooks/api/agentVault/enums";

import { useProjectPermission } from "../access/permissions";
import {
  SETUP_STEP_COUNT,
  useAgentVaultSetupProgress
} from "../agent-vault/AgentVaultHomePage/setup-progress";
import { useV4Adapter } from "../data/adapters";

const attention = (tone: "warn" | "bad") => (
  <>
    <Badge size="sm" tone={tone} icon="alert" />
    <span className="sr-only">Needs attention</span>
  </>
);

export const useAgentVaultNav = (
  orgId: string,
  isAgentVault: boolean,
  projectId: string | undefined
) => {
  const enabled = Boolean(projectId);
  const id = projectId ?? "";
  const { permission, isPending: isPermissionPending } = useProjectPermission(id);
  const canReadSettings =
    enabled && permission.can(ProjectPermissionActions.Read, ProjectPermissionSub.Settings);
  const settingsAdapter = useV4Adapter("agentVaultSettings");
  const { data: sessionLogState } = settingsAdapter.useSessionLogSettings(
    orgId,
    id,
    canReadSettings
  );
  const { data: health } = settingsAdapter.useSessionLogHealth(orgId, id, canReadSettings);
  const { data: plan } = settingsAdapter.useSessionLogPlan(orgId);
  const canReadAccess =
    permission.can(ProjectPermissionMemberActions.Read, ProjectPermissionSub.Member) ||
    permission.can(ProjectPermissionActions.Read, ProjectPermissionSub.Groups) ||
    permission.can(ProjectPermissionIdentityActions.Read, ProjectPermissionSub.Identity);
  const canReadAudit = permission.can(
    ProjectPermissionAuditLogsActions.Read,
    ProjectPermissionSub.AuditLogs
  );
  const canReadSkills = permission.can(
    ProjectPermissionAgentVaultSkillActions.Read,
    ProjectPermissionSub.AgentVaultSkills
  );
  const canReadAnySession = permission.can(
    ProjectPermissionAgentVaultSessionActions.ReadAny,
    ProjectPermissionSub.AgentVaultSessions
  );
  const canReadGlobalVariables = permission.can(
    ProjectPermissionAgentVaultVariableActions.Read,
    ProjectPermissionSub.AgentVaultVariables
  );
  // Variables are being retired, so their rows show only to someone who still has one to manage.
  const resources = useV4Adapter("agentVaultResources");
  const { data: globalVariables } = resources.useVariables(
    id,
    { scope: AgentVaultVariableScope.Global, limit: 1 },
    { enabled: enabled && canReadGlobalVariables }
  );
  const { data: personalVariables } = resources.useVariables(
    id,
    { scope: AgentVaultVariableScope.Personal, limit: 1 },
    { enabled }
  );
  const hasGlobalVariables = Boolean(globalVariables?.totalCount);
  const hasPersonalVariables = Boolean(personalVariables?.totalCount);
  const canManageBundles = canManageAgentVaultAccessBundles(permission);
  const canManageServices = canManageAgentVaultServices(permission);
  const canManageSkills = canManageAgentVaultSkills(permission);
  const canManageProxies = canManageAgentVaultProxies(permission);
  // Until the project and its permissions load, every gated row stays hidden, so a member never sees an admin row
  // and an admin's rows appear once.
  const isResolved = enabled && !isPermissionPending;
  // Administration rows check a write action, or a member's read access would put them back in the sidebar.
  const hidden = useMemo(
    () =>
      isAgentVault
        ? (
            [
              ["skills", canReadSkills],
              ["sessions", canReadAnySession],
              ["connected-apps-settings", canReadSettings && canReadAnySession],
              ["all-resources", canManageBundles || canManageServices || canManageSkills],
              ["all-access-bundles", canManageBundles],
              ["all-services", canManageServices],
              ["all-skills", canManageSkills],
              ["personal-variables", hasPersonalVariables],
              ["global-variables", canReadGlobalVariables && hasGlobalVariables],
              ["infrastructure", canManageProxies],
              ["proxies", canManageProxies],
              ["mcp-gateways", canManageProxies],
              ["access", canReadAccess],
              ["audit", canReadAudit],
              ["settings", canReadSettings]
            ] as const
          )
            .filter(([, isAllowed]) => !isResolved || !isAllowed)
            .map(([itemId]) => itemId)
        : [],
    [
      isAgentVault,
      isResolved,
      canReadSkills,
      canReadAnySession,
      canManageBundles,
      canManageServices,
      canManageSkills,
      canReadGlobalVariables,
      hasGlobalVariables,
      hasPersonalVariables,
      canManageProxies,
      canReadAccess,
      canReadAudit,
      canReadSettings
    ]
  );
  const { isIncomplete, completedCount } = useAgentVaultSetupProgress(orgId, id);
  if (!enabled) return { hidden, badges: {} };

  const settings = sessionLogState?.settings ?? null;
  let settingsAlert: ReactNode;
  if (health?.connectionError) settingsAlert = attention("bad");
  else if (
    (settings && !settings.enabled) ||
    (plan && isAgentVaultSessionLogBlockedByPlan(settings, plan))
  )
    settingsAlert = attention("warn");

  return {
    hidden,
    badges: {
      home: isIncomplete ? (
        <Badge size="sm" tone="soft">
          <span className="sr-only">Setup: </span>
          {`${completedCount} of ${SETUP_STEP_COUNT}`}
        </Badge>
      ) : undefined,
      settings: canReadSettings ? settingsAlert : undefined
    }
  };
};
