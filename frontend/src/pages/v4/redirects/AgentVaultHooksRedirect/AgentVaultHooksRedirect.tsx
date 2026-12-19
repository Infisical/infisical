import { Navigate, useParams } from "@tanstack/react-router";

import { v4Path } from "../../links";

// Hooks live in Settings, so the old Hooks page opens that tab.
export const AgentVaultHooksRedirect = () => {
  const { orgId, projectId } = useParams({
    from: "/organizations/$orgId/projects/agent-vault/$projectId/hooks"
  });
  return (
    <Navigate
      replace
      to={v4Path("/organizations/$orgId/projects/agent-vault/$projectId/settings")}
      params={{ orgId, projectId }}
      search={{ selectedTab: "tab-hooks" }}
    />
  );
};
