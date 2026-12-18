import { z } from "zod";

// Services and skills have one sidebar row each. Someone who manages them switches the page between every one in
// the project ("all", their default) and their own ("mine"); everyone else only ever sees their own.
export const ALL_RESOURCES_TAB = "all";
export const MY_RESOURCES_TAB = "mine";

export const allResourcesSearch = { selectedTab: ALL_RESOURCES_TAB } as const;

export const agentVaultResourceViewSearchParams = z.object({
  selectedTab: z.enum([ALL_RESOURCES_TAB, MY_RESOURCES_TAB]).optional().catch(undefined)
});

export const isAllResourcesView = (selectedTab: string | undefined, canManage: boolean) =>
  canManage && selectedTab !== MY_RESOURCES_TAB;
