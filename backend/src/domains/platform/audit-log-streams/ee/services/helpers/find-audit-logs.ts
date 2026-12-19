import { ReadFrom } from "@app/domains/lib/data-access";
import type { TProjectsService } from "@app/domains/platform/projects/ce/module";

import type { TAuditLogView } from "../../../ce/services/dependencies";
import type { TAuditLogPage, TAuditLogRead, TAuditLogReader } from "../dependencies";

// ClickHouse stores no project name, so its logs get their project's current name. The names are read from the primary
// and include projects scheduled for deletion, whose logs are still listed.
export const findAuditLogs = async (
  reader: TAuditLogReader,
  projectsService: Pick<TProjectsService, "findProjectLabelsIncludingDeleted">,
  read: TAuditLogRead,
  page: TAuditLogPage
): Promise<TAuditLogView[]> => {
  const logs = await reader.find(read, page);
  if (reader.backend !== "clickhouse") return logs;

  const projectIds = [...new Set(logs.flatMap((log) => (log.projectId ? [log.projectId] : [])))];
  if (!projectIds.length) return logs;
  const labels = await projectsService.findProjectLabelsIncludingDeleted(projectIds, { readFrom: ReadFrom.Primary });
  const names = new Map(labels.map((label) => [label.id, label.name]));
  return logs.map((log) => ({ ...log, projectName: (log.projectId && names.get(log.projectId)) ?? null }));
};
