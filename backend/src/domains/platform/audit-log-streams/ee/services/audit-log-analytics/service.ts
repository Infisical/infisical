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

// Once audit logs go to ClickHouse, new ones are written only there, so every count reads ClickHouse when it is on.
export class AuditLogAnalyticsService implements TAuditLogAnalyticsService {
  private readonly reader: TAuditLogReader;

  constructor(
    postgresReader: TAuditLogReader,
    // Null unless audit logs are stored in ClickHouse.
    private readonly clickHouseReader: TClickHouseAuditLogReader | null,
    private readonly projectsService: Pick<TProjectsService, "findProjectLabelsIncludingDeleted">
  ) {
    this.reader = clickHouseReader ?? postgresReader;
  }

  supportsOrgWideCounts(): boolean {
    return this.clickHouseReader !== null;
  }

  countProjectEventsByDateAndActor(query: TProjectAuditLogEventCountQuery): Promise<TAuditLogDateActorCount[]> {
    return this.reader.countProjectEventsByDateAndActor(query);
  }

  countProjectEventsByAuthMethod(query: TProjectAuditLogEventCountQuery): Promise<TAuditLogActorCount[]> {
    return this.reader.countProjectEventsByAuthMethod(query);
  }

  async countOrgEventsByDate(query: TAuditLogEventCountQuery): Promise<{ date: string; count: number }[]> {
    return this.orgWideReader().countOrgEventsByDate(query);
  }

  async countOrgIdentityEventsByAuthMethod(
    query: TAuditLogEventCountQuery
  ): Promise<{ authMethod: IdentityAuthMethod; count: number }[]> {
    return this.orgWideReader().countOrgIdentityEventsByAuthMethod(query);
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

  private orgWideReader(): TClickHouseAuditLogReader {
    if (!this.clickHouseReader) {
      throw new RuleViolationError({ message: "Org-wide audit log counts need audit logs stored in ClickHouse" });
    }
    return this.clickHouseReader;
  }
}
