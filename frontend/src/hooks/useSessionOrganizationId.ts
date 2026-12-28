import { useRouterState } from "@tanstack/react-router";

export const useSessionOrganizationId = () =>
  useRouterState({
    select: (state) => {
      const contexts = state.matches.map(({ context }) => context as { organizationId?: string });
      return contexts.reverse().find(({ organizationId }) => organizationId)?.organizationId ?? "";
    }
  });
