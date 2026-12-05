import { ReadFrom } from "@app/domains/lib/data-access";

import { TAlertProjectLookup } from "../dependencies";

// Stores return alerts and channels of projects awaiting deletion; every read the product serves leaves them out.
export const dropPendingDeletion = async <T extends { projectId: string | null }>(
  projectsService: TAlertProjectLookup,
  rows: T[],
  readFrom?: ReadFrom
): Promise<T[]> => {
  const projectIds = [...new Set(rows.flatMap((row) => (row.projectId ? [row.projectId] : [])))];
  if (projectIds.length === 0) return rows;
  const live = await projectsService.listLiveProjectIds(projectIds, readFrom ? { readFrom } : undefined);
  return rows.filter((row) => !row.projectId || live.has(row.projectId));
};
