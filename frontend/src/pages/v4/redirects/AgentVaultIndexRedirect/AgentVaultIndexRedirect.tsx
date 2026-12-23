import { Navigate, useParams } from "@tanstack/react-router";

import { v4Path } from "../../links";

export const AgentVaultIndexRedirect = () => (
  <Navigate
    replace
    to={v4Path("/organizations/$orgId/projects/agent-vault/$projectId/home")}
    params={useParams({ from: "/organizations/$orgId/projects/agent-vault/$projectId/" })}
  />
);
