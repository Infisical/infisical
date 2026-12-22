import { TableName } from "@app/db/schemas";
import { TIacVariables } from "@app/db/schemas/iac-variables";
import { TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { StateConflictError } from "@app/domains/lib/errors";
import { DatabaseError } from "@app/lib/errors";

import { IacVariable, IacVariableCategory } from "../models/iac-variable";
import { TIacStackRef, TIacVariableScope, TIacVariableStore } from "../services/dependencies";

const UNIQUE_VIOLATION = "23505";

const toModel = (row: TIacVariables) =>
  IacVariable.restore({
    id: row.id,
    projectId: row.projectId,
    stackId: row.stackId ?? null,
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
    message: `This ${variable.stackId ? "stack" : "project"} already has ${variable.category === IacVariableCategory.Terraform ? "a Terraform" : "an environment"} variable named '${variable.key}'`
  });

export class IacVariableStore implements TIacVariableStore {
  constructor(private readonly connection: TStoreConnection) {}

  async listByScope(scope: TIacVariableScope, options?: TReadOptions): Promise<IacVariable[]> {
    try {
      const rows = await this.connection
        .reader(options)(TableName.IacVariable)
        .where(scope)
        .orderBy([{ column: "category" }, { column: "key" }]);
      return rows.map(toModel);
    } catch (error) {
      throw new DatabaseError({ error, name: "IacVariable: listByScope" });
    }
  }

  async listForStack({ projectId, stackId }: TIacStackRef, options?: TReadOptions): Promise<IacVariable[]> {
    try {
      const rows = await this.connection
        .reader(options)(TableName.IacVariable)
        .where({ projectId })
        .andWhere((qb) => void qb.whereNull("stackId").orWhere({ stackId }))
        .orderBy([{ column: "category" }, { column: "key" }]);
      return rows.map(toModel);
    } catch (error) {
      throw new DatabaseError({ error, name: "IacVariable: listForStack" });
    }
  }

  async findById(scope: TIacVariableScope, id: string, options?: TReadOptions): Promise<IacVariable | null> {
    try {
      const row = await this.connection
        .reader(options)(TableName.IacVariable)
        .where({ ...scope, id })
        .first();
      return row ? toModel(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "IacVariable: findById" });
    }
  }

  async countByScope(scope: TIacVariableScope): Promise<number> {
    try {
      const [row] = await this.connection
        .writer()(TableName.IacVariable)
        .where(scope)
        .count<{ count: string }[]>("* as count");
      return Number(row.count);
    } catch (error) {
      throw new DatabaseError({ error, name: "IacVariable: countByScope" });
    }
  }

  async totalValueBytesByScope(scope: TIacVariableScope, exceptId?: string): Promise<number> {
    try {
      const query = this.connection
        .writer()(TableName.IacVariable)
        .where(scope)
        .sum<{ total: string | null }[]>({ total: this.connection.writer().raw('octet_length("encryptedValue")') });
      if (exceptId) void query.whereNot({ id: exceptId });
      const [row] = await query;
      return Number(row.total ?? 0);
    } catch (error) {
      throw new DatabaseError({ error, name: "IacVariable: totalValueBytesByScope" });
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
      const { id, projectId, stackId, updatedAt, ...changes } = variable.toJSON();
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
