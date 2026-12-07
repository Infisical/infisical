import { ReadFrom } from "@app/domains/lib/data-access";
import type { TProjectsService } from "@app/domains/platform/projects/ce/module";

import { Alert } from "../../models/alert";
import { TAlertStore } from "../dependencies";

// Stores return alerts and channels of projects awaiting deletion; every read the product serves leaves them out.
export const dropPendingDeletion = async <T extends { projectId: string | null }>(
  projectsService: TProjectsService,
  rows: T[],
  readFrom?: ReadFrom
): Promise<T[]> => {
  const projectIds = [...new Set(rows.flatMap((row) => (row.projectId ? [row.projectId] : [])))];
  if (projectIds.length === 0) return rows;
  const live = await projectsService.listLiveProjectIds(projectIds, readFrom ? { readFrom } : undefined);
  return rows.filter((row) => !row.projectId || live.has(row.projectId));
};

export const isLiveProject = async (
  projectsService: TProjectsService,
  projectId: string,
  readFrom?: ReadFrom
): Promise<boolean> =>
  (await projectsService.listLiveProjectIds([projectId], readFrom ? { readFrom } : undefined)).has(projectId);

export const findLiveAlert = async (
  alertStore: Pick<TAlertStore, "findById">,
  projectsService: TProjectsService,
  alertId: string,
  readFrom?: ReadFrom
): Promise<Alert | null> => {
  const found = await alertStore.findById(alertId, readFrom ? { readFrom } : undefined);
  if (!found) return null;
  const [alert] = await dropPendingDeletion(projectsService, [found], readFrom);
  return alert ?? null;
};
