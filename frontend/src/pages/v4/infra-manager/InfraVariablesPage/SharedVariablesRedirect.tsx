import { Navigate, useParams } from "@tanstack/react-router";

import { v4Path } from "../../links";

// Shared variables used to have their own page. They are a settings tab now.
export const SharedVariablesRedirect = () => {
  const { orgId, projectId } = useParams({
    from: "/v4/organizations/$orgId/projects/infra-management/$projectId/variables"
  });
  return (
    <Navigate
      replace
      to={v4Path("/organizations/$orgId/projects/infra-management/$projectId/settings")}
      params={{ orgId, projectId }}
      search={{ selectedTab: "tab-shared-variables" }}
    />
  );
};
