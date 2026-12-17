import { useParams } from "@tanstack/react-router";

import { useProject } from "@app/context";
import { TInfraScope, TInfraStackRef } from "@app/hooks/api/infraManager";

// The stack named in the URL, or the project itself on a page outside a stack.
export const useInfraScope = (): TInfraScope => {
  const { projectId } = useProject();
  const { stackId } = useParams({ strict: false }) as { stackId?: string };
  return { projectId, stackId: stackId ?? null };
};

// For pages that only exist under a stack.
export const useInfraStackRef = (): TInfraStackRef => {
  const { projectId, stackId } = useInfraScope();
  return { projectId, stackId: stackId ?? "" };
};
