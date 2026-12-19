import { Navigate, useParams } from "@tanstack/react-router";

import { v4Path } from "../../links";

// Sessions moved into each agent's Activity tab, so old links land on Agents.
export const SessionsRedirect = () => {
  const { orgId, projectId } = useParams({
    from: "/v4/organizations/$orgId/projects/agent-vault/$projectId/sessions"
  });
  return (
    <Navigate
      replace
      to={v4Path("/organizations/$orgId/projects/agent-vault/$projectId/agents")}
      params={{ orgId, projectId }}
    />
  );
};
