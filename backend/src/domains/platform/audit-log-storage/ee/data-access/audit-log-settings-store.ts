import { TableName, type TAuditLogSettings } from "@app/db/schemas";
import type { TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { EventClassOverrides } from "../models/event-class-overrides";
import type { TAuditLogSettingsScope, TAuditLogSettingsStore } from "../services/dependencies";

export class AuditLogSettingsStore implements TAuditLogSettingsStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findOverrides(scope: TAuditLogSettingsScope, options?: TReadOptions): Promise<EventClassOverrides> {
    try {
      const rows = (await this.connection
        .reader(options)(TableName.AuditLogSettings)
        .where({ orgId: scope.orgId, projectId: scope.projectId })
        .select("eventClass", "isEnabled")) as Pick<TAuditLogSettings, "eventClass" | "isEnabled">[];
      return EventClassOverrides.fromRows(rows);
    } catch (error) {
      throw new DatabaseError({ error, name: "FindAuditLogSettings" });
    }
  }

  // Delete and insert are two statements: callers run this in a transaction, under the scope's settings lock.
  async replaceOverrides(scope: TAuditLogSettingsScope, overrides: EventClassOverrides): Promise<void> {
    const writer = this.connection.writer();
    try {
      await writer(TableName.AuditLogSettings).where({ orgId: scope.orgId, projectId: scope.projectId }).delete();
      await writer(TableName.AuditLogSettings).insert(
        overrides.toRows().map((row) => ({ orgId: scope.orgId, projectId: scope.projectId, ...row }))
      );
    } catch (error) {
      throw new DatabaseError({ error, name: "ReplaceAuditLogSettings" });
    }
  }
}
