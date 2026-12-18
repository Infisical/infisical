import { Navigate } from "@tanstack/react-router";

import { useOrganization, useProject } from "@app/context";

// Access bundles are only managed under Administration, so anyone else following an old link to one lands on the
// services they can use.
export const AgentVaultServicesRedirect = () => {
  const { currentOrg } = useOrganization();
  const { projectId } = useProject();
  return (
    <Navigate
      to="/organizations/$orgId/projects/agent-vault/$projectId/services"
      params={{ orgId: currentOrg.id, projectId }}
      replace
    />
  );
};
