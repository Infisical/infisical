import { Navigate, useParams } from "@tanstack/react-router";

import { v4Path } from "../../links";

export const InfraManagerIndexRedirect = () => {
  const { orgId, projectId } = useParams({
    from: "/organizations/$orgId/projects/infra-management/$projectId/"
  });
  return (
    <Navigate
      replace
      to={v4Path("/organizations/$orgId/projects/infra-management/$projectId/overview")}
      params={{ orgId, projectId }}
    />
  );
};
