import { z } from "zod";

// Services, skills and access bundles each have two sidebar rows on one route: the caller's own under My
// resources, and every one in the project under Administration, which this tab selects. The shell matches a
// row to the URL by `selectedTab`, so the tab has to use that name.
export const ALL_RESOURCES_TAB = "all";

export const allResourcesSearch = { selectedTab: ALL_RESOURCES_TAB } as const;

export const agentVaultResourceViewSearchParams = z.object({
  selectedTab: z.literal(ALL_RESOURCES_TAB).optional().catch(undefined)
});

// A link to the Administration view still lands on the caller's own list for someone who can't manage the resource.
export const isAllResourcesView = (selectedTab: string | undefined, canManage: boolean) =>
  canManage && selectedTab === ALL_RESOURCES_TAB;
