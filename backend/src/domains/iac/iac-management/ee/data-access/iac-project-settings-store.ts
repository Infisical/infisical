import { TableName } from "@app/db/schemas";
import { TIacProjectSettings } from "@app/db/schemas/iac-project-settings";
import { inList, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { IacEngine, IacProjectSettings, TIacEngineLock } from "../models/iac-project-settings";
import { TIacExecutorAssignment, TIacProjectSettingsStore } from "../services/dependencies";

const toModel = (row: TIacProjectSettings) =>
  IacProjectSettings.restore({
    id: row.id,
    projectId: row.projectId,
    orgId: row.orgId,
    engine: row.engine as IacEngine,
    engineVersion: row.engineVersion,
    customImage: row.customImage ?? null,
    customCommand: row.customCommand ?? null,
    workingDirectory: row.workingDirectory,
    autoApply: row.autoApply,
    gatewayId: row.gatewayId ?? null,
    gatewayPoolId: row.gatewayPoolId ?? null,
    currentStateVersionId: row.currentStateVersionId ?? null,
    lockId: row.lockId ?? null,
    lockedByRunId: row.lockedByRunId ?? null,
    lockedByUserId: row.lockedByUserId ?? null,
    lockReason: row.lockReason ?? null,
    lockedAt: row.lockedAt ?? null,
    engineLock: (row.engineLock as TIacEngineLock | null) ?? null
  });

const toRow = (projectSettings: IacProjectSettings) => {
  const { engineLock, ...record } = projectSettings.toJSON();
  return { ...record, engineLock: engineLock ? JSON.stringify(engineLock) : null };
};

export class IacProjectSettingsStore implements TIacProjectSettingsStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findByProjectId(projectId: string, options?: TReadOptions): Promise<IacProjectSettings | null> {
    try {
      const row = await this.connection.reader(options)(TableName.IacProjectSettings).where({ projectId }).first();
      return row ? toModel(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "IacProjectSettings: findByProjectId" });
    }
  }

  async listByExecutors(
    { column, ids }: { column: "gatewayId" | "gatewayPoolId"; ids: string[] },
    options?: TReadOptions
  ): Promise<TIacExecutorAssignment[]> {
    if (!ids.length) return [];
    try {
      const knex = this.connection.reader(options);
      return (await knex(TableName.IacProjectSettings)
        .where(inList(knex, column, ids, "uuid"))
        .select("projectId", "orgId", `${column} as executorId`)) as TIacExecutorAssignment[];
    } catch (error) {
      throw new DatabaseError({ error, name: "IacProjectSettings: listByExecutors" });
    }
  }

  async insert(projectSettings: IacProjectSettings): Promise<void> {
    try {
      await this.connection.writer()(TableName.IacProjectSettings).insert(toRow(projectSettings));
    } catch (error) {
      throw new DatabaseError({ error, name: "IacProjectSettings: insert" });
    }
  }

  async save(projectSettings: IacProjectSettings): Promise<void> {
    try {
      const { id, projectId, orgId, ...changes } = toRow(projectSettings);
      await this.connection.writer()(TableName.IacProjectSettings).where({ id }).update(changes);
    } catch (error) {
      throw new DatabaseError({ error, name: "IacProjectSettings: save" });
    }
  }
}
