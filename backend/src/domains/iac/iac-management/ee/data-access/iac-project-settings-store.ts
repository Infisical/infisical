import { TableName } from "@app/db/schemas";
import { TIacProjectSettings } from "@app/db/schemas/iac-project-settings";
import { inList, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { IacProjectSettings } from "../models/iac-project-settings";
import { TIacExecutorAssignment, TIacProjectSettingsStore } from "../services/dependencies";

const toModel = (row: TIacProjectSettings) =>
  IacProjectSettings.restore({
    id: row.id,
    projectId: row.projectId,
    orgId: row.orgId,
    gatewayId: row.gatewayId ?? null,
    gatewayPoolId: row.gatewayPoolId ?? null
  });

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
      await this.connection.writer()(TableName.IacProjectSettings).insert(projectSettings.toJSON());
    } catch (error) {
      throw new DatabaseError({ error, name: "IacProjectSettings: insert" });
    }
  }

  async save(projectSettings: IacProjectSettings): Promise<void> {
    try {
      const { id, projectId, orgId, ...changes } = projectSettings.toJSON();
      await this.connection.writer()(TableName.IacProjectSettings).where({ id }).update(changes);
    } catch (error) {
      throw new DatabaseError({ error, name: "IacProjectSettings: save" });
    }
  }
}
