import { EventClassOverrides } from "../models/event-class-overrides";
import type { TAuditLogSettingsScope, TAuditLogSettingsStore } from "../services/dependencies";

type TRow = { orgId: string; projectId: string | null; eventClass: string; isEnabled: boolean };

export class InMemoryAuditLogSettingsStore implements TAuditLogSettingsStore {
  private settingRows: TRow[] = [];

  get rows(): readonly TRow[] {
    return this.settingRows;
  }

  async findOverrides(scope: TAuditLogSettingsScope): Promise<EventClassOverrides> {
    return EventClassOverrides.fromRows(
      this.settingRows.filter((row) => InMemoryAuditLogSettingsStore.isIn(row, scope))
    );
  }

  async replaceOverrides(scope: TAuditLogSettingsScope, overrides: EventClassOverrides): Promise<void> {
    this.settingRows = [
      ...this.settingRows.filter((row) => !InMemoryAuditLogSettingsStore.isIn(row, scope)),
      ...overrides.toRows().map((row) => ({ orgId: scope.orgId, projectId: scope.projectId, ...row }))
    ];
  }

  snapshot() {
    return [...this.settingRows];
  }

  restore(snapshot: unknown) {
    this.settingRows = [...(snapshot as TRow[])];
  }

  private static isIn(row: TRow, scope: TAuditLogSettingsScope) {
    return row.orgId === scope.orgId && row.projectId === scope.projectId;
  }
}
