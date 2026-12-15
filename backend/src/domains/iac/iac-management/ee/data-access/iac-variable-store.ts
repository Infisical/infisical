import { TableName } from "@app/db/schemas";
import { TIacVariables } from "@app/db/schemas/iac-variables";
import { TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { StateConflictError } from "@app/domains/lib/errors";
import { DatabaseError } from "@app/lib/errors";

import { IacVariable, IacVariableCategory } from "../models/iac-variable";
import { TIacVariableStore } from "../services/dependencies";

const UNIQUE_VIOLATION = "23505";

const toModel = (row: TIacVariables) =>
  IacVariable.restore({
    id: row.id,
    projectId: row.projectId,
    key: row.key,
    category: row.category as IacVariableCategory,
    encryptedValue: row.encryptedValue,
    isSensitive: row.isSensitive,
    isHcl: row.isHcl,
    description: row.description,
    updatedAt: row.updatedAt
  });

const duplicateKey = (variable: IacVariable) =>
  new StateConflictError({
    message: `This project already has ${variable.category === IacVariableCategory.Terraform ? "a Terraform" : "an environment"} variable named '${variable.key}'`
  });

export class IacVariableStore implements TIacVariableStore {
  constructor(private readonly connection: TStoreConnection) {}

  async listByProjectId(projectId: string, options?: TReadOptions): Promise<IacVariable[]> {
    try {
      const rows = await this.connection
        .reader(options)(TableName.IacVariable)
        .where({ projectId })
        .orderBy([{ column: "category" }, { column: "key" }]);
      return rows.map(toModel);
    } catch (error) {
      throw new DatabaseError({ error, name: "IacVariable: listByProjectId" });
    }
  }

  async findById(projectId: string, id: string, options?: TReadOptions): Promise<IacVariable | null> {
    try {
      const row = await this.connection.reader(options)(TableName.IacVariable).where({ projectId, id }).first();
      return row ? toModel(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "IacVariable: findById" });
    }
  }

  async countByProjectId(projectId: string): Promise<number> {
    try {
      const [row] = await this.connection
        .writer()(TableName.IacVariable)
        .where({ projectId })
        .count<{ count: string }[]>("* as count");
      return Number(row.count);
    } catch (error) {
      throw new DatabaseError({ error, name: "IacVariable: countByProjectId" });
    }
  }

  async totalValueBytesByProjectId(projectId: string, exceptId?: string): Promise<number> {
    try {
      const query = this.connection
        .writer()(TableName.IacVariable)
        .where({ projectId })
        .sum<{ total: string | null }[]>({ total: this.connection.writer().raw('octet_length("encryptedValue")') });
      if (exceptId) void query.whereNot({ id: exceptId });
      const [row] = await query;
      return Number(row.total ?? 0);
    } catch (error) {
      throw new DatabaseError({ error, name: "IacVariable: totalValueBytesByProjectId" });
    }
  }

  async insert(variable: IacVariable): Promise<void> {
    try {
      await this.connection.writer()(TableName.IacVariable).insert(variable.toJSON());
    } catch (error) {
      if ((error as { code?: string }).code === UNIQUE_VIOLATION) throw duplicateKey(variable);
      throw new DatabaseError({ error, name: "IacVariable: insert" });
    }
  }

  async save(variable: IacVariable): Promise<void> {
    try {
      const { id, projectId, updatedAt, ...changes } = variable.toJSON();
      await this.connection.writer()(TableName.IacVariable).where({ id }).update(changes);
    } catch (error) {
      if ((error as { code?: string }).code === UNIQUE_VIOLATION) throw duplicateKey(variable);
      throw new DatabaseError({ error, name: "IacVariable: save" });
    }
  }

  async delete(variable: IacVariable): Promise<void> {
    try {
      await this.connection.writer()(TableName.IacVariable).where({ id: variable.id }).delete();
    } catch (error) {
      throw new DatabaseError({ error, name: "IacVariable: delete" });
    }
  }
}
