import { Navigate, useParams } from "@tanstack/react-router";

import { v4Path } from "../../links";

// Connected apps is called Applications now, so links and bookmarks to the old address still open it.
export const AgentVaultConnectedAppsRedirect = () => {
  const { orgId, projectId } = useParams({
    from: "/organizations/$orgId/projects/agent-vault/$projectId/connected-apps"
  });
  return (
    <Navigate
      replace
      to={v4Path("/organizations/$orgId/projects/agent-vault/$projectId/applications")}
      params={{ orgId, projectId }}
    />
  );
};
