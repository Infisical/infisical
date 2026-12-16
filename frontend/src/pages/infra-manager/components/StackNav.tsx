import { Link } from "@tanstack/react-router";
import { ChevronRightIcon } from "lucide-react";

import { useOrganization } from "@app/context";
import { useInfraProject } from "@app/hooks/api/infraManager";

import { useInfraStackRef } from "./useInfraScope";

const TABS = [
  {
    label: "Overview",
    to: "/organizations/$orgId/projects/infra-management/$projectId/stacks/$stackId/overview"
  },
  {
    label: "Runs",
    to: "/organizations/$orgId/projects/infra-management/$projectId/stacks/$stackId/runs"
  },
  {
    label: "State",
    to: "/organizations/$orgId/projects/infra-management/$projectId/stacks/$stackId/state"
  },
  {
    label: "Variables",
    to: "/organizations/$orgId/projects/infra-management/$projectId/stacks/$stackId/variables"
  },
  {
    label: "Settings",
    to: "/organizations/$orgId/projects/infra-management/$projectId/stacks/$stackId/settings"
  }
] as const;

// Every page of a stack starts with this: which stack it is, and the stack's other pages.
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
      <nav aria-label="Stack" className="flex gap-1 border-b border-border">
        {TABS.map(({ label, to }) => (
          <Link
            key={label}
            to={to}
            params={params}
            className="-mb-px border-b-2 border-transparent px-3 py-2 text-sm text-muted hover:text-foreground"
            activeProps={{ className: "border-project! text-foreground!" }}
          >
            {label}
          </Link>
        ))}
      </nav>
    </div>
  );
};
