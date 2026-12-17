import { Link } from "@tanstack/react-router";
import { ChevronRightIcon } from "lucide-react";

import { useOrganization } from "@app/context";
import { useInfraProject } from "@app/hooks/api/infraManager";

import { useInfraStackRef } from "./useInfraScope";

// Every page of a stack starts with this: which stack it is. The sidebar lists the stack's other pages.
export const StackNav = () => {
  const { projectId, stackId } = useInfraStackRef();
  const { currentOrg } = useOrganization();
  const { stack } = useInfraProject(projectId, stackId);
  const params = { orgId: currentOrg.id, projectId, stackId };

  return (
    <div className="flex flex-col gap-3">
      <nav aria-label="Breadcrumb" className="flex items-center gap-1.5 text-sm text-muted">
        <Link
          to="/organizations/$orgId/projects/infra-management/$projectId/stacks"
          params={params}
          className="hover:text-foreground"
        >
          Stacks
        </Link>
        <ChevronRightIcon aria-hidden className="size-3.5" />
        <span className="font-medium text-foreground">{stack?.name ?? "Stack"}</span>
      </nav>
    </div>
  );
};
