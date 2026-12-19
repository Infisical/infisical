import type { IdentityAuthMethod } from "@app/db/schemas";
import { RuleViolationError } from "@app/domains/lib/errors";
import type { TProjectsService } from "@app/domains/platform/projects/ce/module";

import type {
  TAuditLogAnalyticsService,
  TAuditLogEventCountQuery,
  TAuditLogView,
  TProjectAuditLogEventCountQuery
} from "../../../ce/services/dependencies";
import { AuditLogFilter } from "../../models/audit-log-filter";
import type {
  TAuditLogActorCount,
  TAuditLogDateActorCount,
  TAuditLogReader,
  TClickHouseAuditLogReader
} from "../dependencies";
import { findAuditLogs } from "../helpers/find-audit-logs";

export class AuditLogAnalyticsService implements TAuditLogAnalyticsService {
  constructor(
    // The backend audit logs are read from, for the lists and the project counts.
    private readonly reader: TAuditLogReader,
    // ClickHouse whenever it is configured, whether or not audit logs are stored there; null otherwise.
    private readonly orgWideReader: TClickHouseAuditLogReader | null,
    private readonly projectsService: Pick<TProjectsService, "findProjectLabelsIncludingDeleted">
  ) {}

  supportsOrgWideCounts(): boolean {
    return this.orgWideReader !== null;
  }

  countProjectEventsByDateAndActor(query: TProjectAuditLogEventCountQuery): Promise<TAuditLogDateActorCount[]> {
    return this.reader.countProjectEventsByDateAndActor(query);
  }

  countProjectEventsByAuthMethod(query: TProjectAuditLogEventCountQuery): Promise<TAuditLogActorCount[]> {
    return this.reader.countProjectEventsByAuthMethod(query);
  }

  async countOrgEventsByDate(query: TAuditLogEventCountQuery): Promise<{ date: string; count: number }[]> {
    return this.requireOrgWideReader().countOrgEventsByDate(query);
  }

  async countOrgIdentityEventsByAuthMethod(
    query: TAuditLogEventCountQuery
  ): Promise<{ authMethod: IdentityAuthMethod; count: number }[]> {
    return this.requireOrgWideReader().countOrgIdentityEventsByAuthMethod(query);
  }

  listProjectEvents({
    orgId,
    projectId,
    eventTypes,
    startDate,
    endDate,
    limit
  }: TProjectAuditLogEventCountQuery & { limit: number }): Promise<TAuditLogView[]> {
    const filter = AuditLogFilter.create({ orgId, projectId, eventTypes, startDate, endDate });
    return findAuditLogs(this.reader, this.projectsService, { filter, scopes: [] }, { limit, offset: 0 });
  }

  private requireOrgWideReader(): TClickHouseAuditLogReader {
    if (!this.orgWideReader) {
      throw new RuleViolationError({ message: "Org-wide audit log counts need ClickHouse to be configured" });
    }
    return this.orgWideReader;
  }
}
