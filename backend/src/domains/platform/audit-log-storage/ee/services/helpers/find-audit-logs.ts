import { ReadFrom } from "@app/domains/lib/data-access";
import type { TProjectsService } from "@app/domains/platform/projects/ce/module";

import type { TAuditLogPage, TAuditLogRead, TAuditLogReader, TAuditLogView } from "../dependencies";

// ClickHouse stores no project name, so its logs get their project's current name. The names are read from the primary
// and include projects scheduled for deletion, whose logs are still listed. Names already in `knownNames` aren't read
// again, and the ones read are added to it.
export const nameClickHouseLogProjects = async (
  reader: TAuditLogReader,
  projectsService: TProjectsService,
  logs: TAuditLogView[],
  knownNames: Map<string, string | null> = new Map()
): Promise<TAuditLogView[]> => {
  if (reader.backend !== "clickhouse") return logs;

  const unknownIds = [...new Set(logs.flatMap((log) => (log.projectId ? [log.projectId] : [])))].filter(
    (projectId) => !knownNames.has(projectId)
  );
  if (unknownIds.length) {
    const labels = await projectsService.findProjectLabelsIncludingDeleted(unknownIds, { readFrom: ReadFrom.Primary });
    const names = new Map(labels.map((label) => [label.id, label.name]));
    unknownIds.forEach((projectId) => knownNames.set(projectId, names.get(projectId) ?? null));
  }
  return logs.map((log) => ({ ...log, projectName: (log.projectId && knownNames.get(log.projectId)) ?? null }));
};

export const findAuditLogs = async (
  reader: TAuditLogReader,
  projectsService: TProjectsService,
  read: TAuditLogRead,
  page: TAuditLogPage
): Promise<TAuditLogView[]> => nameClickHouseLogProjects(reader, projectsService, await reader.find(read, page));
