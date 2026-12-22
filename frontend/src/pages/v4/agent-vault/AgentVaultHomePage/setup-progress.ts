import { canSetUpAgentVault } from "@app/helpers/agentVaultPermissions";
import { AgentVaultSessionScope } from "@app/hooks/api/agentVault/enums";

import { useProjectPermission } from "../../access/permissions";
import { useV4Adapter } from "../../data/adapters";

export const SETUP_STEP_COUNT = 2;

/**
 * Whether the project has a service and an agent has ever used it, for whoever can set both up. A member's own steps
 * depend on what they are granted, so they come from homeSetupOf instead.
 */
export const useAgentVaultSetupProgress = (orgId: string, projectId: string) => {
  const { permission } = useProjectPermission(projectId);
  const canSetUp = Boolean(projectId) && canSetUpAgentVault(permission);
  const services = useV4Adapter("agentVaultResources").useServices(
    projectId,
    { limit: 1 },
    { enabled: canSetUp }
  );
  const sessions = useV4Adapter("agentVault").useSessions(
    orgId,
    projectId,
    { scope: AgentVaultSessionScope.All, limit: 1 },
    { enabled: canSetUp, pollUntil: (data) => data.totalCount > 0 }
  );
  const hasService = (services.data?.totalCount ?? 0) > 0;
  const hasAgent = canSetUp && (sessions.data?.totalCount ?? 0) > 0;
  return {
    hasAgent,
    /** Until this settles, hasAgent being false says nothing. */
    isCheckingAgents: canSetUp && sessions.isPending && !sessions.error,
    completedCount: hasService ? 1 : 0,
    // A connected agent ends setup, whatever it was given to use.
    isIncomplete: canSetUp && Boolean(services.data && sessions.data) && !hasAgent
  };
};
