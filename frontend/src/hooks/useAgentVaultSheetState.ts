import { useNavigate, useSearch } from "@tanstack/react-router";
import { z } from "zod";

export const agentVaultSheetSearchParams = z.object({
  sessionId: z.string().uuid().optional().catch(undefined)
});

export const agentVaultSkillSheetSearchParams = z.object({
  skillId: z.string().uuid().optional().catch(undefined)
});

// Opens the services page's Manage hooks dialog; the retired Hooks page redirects here with it set.
export const agentVaultManageHooksSearchParams = z.object({
  manageHooks: z.boolean().optional().catch(undefined)
});

export const agentVaultServiceSheetSearchParams = z.object({
  serviceId: z.string().uuid().optional().catch(undefined)
});

export const agentVaultConnectionSheetSearchParams = z.object({
  connectionId: z.string().uuid().optional().catch(undefined)
});

export const useAgentVaultSheetState = (
  param: "sessionId" | "skillId" | "connectionId" | "serviceId" = "sessionId"
) => {
  const navigate = useNavigate();
  const search = useSearch({ strict: false }) as Record<string, unknown>;
  const id = search[param] as string | undefined;

  return {
    id,
    isOpen: Boolean(id),
    openSheet: (nextId: string) => {
      navigate({ search: { ...search, [param]: nextId } as any });
    },
    closeSheet: () => {
      const rest = Object.fromEntries(Object.entries(search).filter(([key]) => key !== param));
      return navigate({ search: rest as any });
    }
  };
};
