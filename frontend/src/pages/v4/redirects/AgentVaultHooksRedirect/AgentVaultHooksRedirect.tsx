import { Navigate, useParams } from "@tanstack/react-router";

import { allResourcesSearch } from "@app/helpers/agentVaultResourceView";

import { v4Path } from "../../links";

// Hooks are managed from the services they check, so the old Hooks page opens the Manage hooks dialog there.
export const AgentVaultHooksRedirect = () => {
  const { orgId, projectId } = useParams({
    from: "/v4/organizations/$orgId/projects/agent-vault/$projectId/hooks"
  });
  return (
    <Navigate
      replace
      to={v4Path("/organizations/$orgId/projects/agent-vault/$projectId/services")}
      params={{ orgId, projectId }}
      search={{ ...allResourcesSearch, manageHooks: true }}
    />
  );
};
