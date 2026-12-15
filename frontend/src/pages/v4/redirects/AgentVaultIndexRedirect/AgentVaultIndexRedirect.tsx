import { Loader } from "@infisical/cipher/ui/loader";
import { Navigate, useParams } from "@tanstack/react-router";

import {
  ProjectPermissionAgentVaultSessionActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";

import { useProjectPermission } from "../../access/permissions";
import {
  AgentVaultSetupStep,
  agentVaultSetupStepLink,
  useAgentVaultSetupProgress
} from "../../agent-vault/setup-checklist/setup-progress";
import { v4Path } from "../../links";

// Whoever can set the project up opens on the next setup step, an admin then on Sessions, and a member, who can't
// see Sessions, on their own services.
export const AgentVaultIndexRedirect = () => {
  const { orgId, projectId } = useParams({
    from: "/v4/organizations/$orgId/projects/agent-vault/$projectId/"
  });
  const { permission } = useProjectPermission(projectId);
  const { isPermissionLoaded, canSetUp, isLoaded, isFailed, isVisible, nextStep, newestBundle } =
    useAgentVaultSetupProgress(orgId, projectId);

  if (!isPermissionLoaded || (canSetUp && !isLoaded && !isFailed))
    return <Loader size="page" label="Loading Agent Vault" />;

  if (isVisible && nextStep)
    return (
      <Navigate
        replace
        {...agentVaultSetupStepLink(nextStep, orgId, projectId, newestBundle?.id)}
      />
    );
  if (
    permission.can(
      ProjectPermissionAgentVaultSessionActions.ReadAny,
      ProjectPermissionSub.AgentVaultSessions
    )
  )
    return (
      <Navigate
        replace
        {...agentVaultSetupStepLink(AgentVaultSetupStep.Session, orgId, projectId)}
      />
    );
  return (
    <Navigate
      replace
      to={v4Path("/organizations/$orgId/projects/agent-vault/$projectId/services")}
      params={{ orgId, projectId }}
    />
  );
};
