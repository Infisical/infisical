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
  canManageAgentVaultHooks,
  canManageAgentVaultProxies,
  canManageAgentVaultServices,
  canManageAgentVaultSkills
} from "@app/helpers/agentVaultPermissions";
import { isAgentVaultSessionLogBlockedByPlan } from "@app/helpers/agentVaultSessionLogs";

import { useProjectPermission } from "../access/permissions";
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
  const { data: grantedRequiringSetup } = useV4Adapter(
    "agentVault"
  ).useGrantedServicesRequiringSetupCount(orgId, id, enabled);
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
  const canManageBundles = canManageAgentVaultAccessBundles(permission);
  const canManageServices = canManageAgentVaultServices(permission);
  const canManageSkills = canManageAgentVaultSkills(permission);
  const canManageHooks = canManageAgentVaultHooks(permission);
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
              ["all-resources", canManageBundles || canManageServices || canManageSkills],
              ["all-access-bundles", canManageBundles],
              ["all-services", canManageServices],
              ["all-skills", canManageSkills],
              ["global-variables", canReadGlobalVariables],
              ["hooks", canManageHooks],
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
      canManageHooks,
      canManageProxies,
      canReadAccess,
      canReadAudit,
      canReadSettings
    ]
  );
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
      services: grantedRequiringSetup ? attention("warn") : undefined,
      settings: canReadSettings ? settingsAlert : undefined
    }
  };
};
