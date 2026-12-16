import { TableName } from "@app/db/schemas";
import { TIacStacks } from "@app/db/schemas/iac-stacks";
import { TReadOptions, toCount, TStoreConnection } from "@app/domains/lib/data-access";
import { StateConflictError } from "@app/domains/lib/errors";
import { DatabaseError } from "@app/lib/errors";

import { IacEngine, IacStack, TIacEngineLock } from "../models/iac-stack";
import { TIacStackRef, TIacStackStore } from "../services/dependencies";

const UNIQUE_VIOLATION = "23505";

const toModel = (row: TIacStacks) =>
  IacStack.restore({
    id: row.id,
    projectId: row.projectId,
    name: row.name,
    description: row.description,
    engine: row.engine as IacEngine,
    engineVersion: row.engineVersion,
    customImage: row.customImage ?? null,
    customCommand: row.customCommand ?? null,
    workingDirectory: row.workingDirectory,
    autoApply: row.autoApply,
    branch: row.branch ?? null,
    triggerPaths: row.triggerPaths,
    currentStateVersionId: row.currentStateVersionId ?? null,
    lockId: row.lockId ?? null,
    lockedByRunId: row.lockedByRunId ?? null,
    lockedByUserId: row.lockedByUserId ?? null,
    lockReason: row.lockReason ?? null,
    lockedAt: row.lockedAt ?? null,
    engineLock: (row.engineLock as TIacEngineLock | null) ?? null,
    createdAt: row.createdAt
  });

const toRow = (stack: IacStack) => {
  const { engineLock, ...record } = stack.toJSON();
  return { ...record, engineLock: engineLock ? JSON.stringify(engineLock) : null };
};

const duplicateName = (stack: IacStack) =>
  new StateConflictError({ message: `This project already has a stack named '${stack.name}'` });

export class IacStackStore implements TIacStackStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findById({ projectId, stackId }: TIacStackRef, options?: TReadOptions): Promise<IacStack | null> {
    try {
      const row = await this.connection
        .reader(options)(TableName.IacStack)
        .where({ projectId, id: stackId })
        .first();
      return row ? toModel(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "IacStack: findById" });
    }
  }

  async listByProjectId(projectId: string, options?: TReadOptions): Promise<IacStack[]> {
    try {
      const rows = await this.connection
        .reader(options)(TableName.IacStack)
        .where({ projectId })
        .orderBy([{ column: "name" }, { column: "id" }]);
      return rows.map(toModel);
    } catch (error) {
      throw new DatabaseError({ error, name: "IacStack: listByProjectId" });
    }
  }

  async countByProjectId(projectId: string): Promise<number> {
    try {
      const [row] = await this.connection
        .writer()(TableName.IacStack)
        .where({ projectId })
        .count<{ count: string }[]>("* as count");
      return toCount(row.count);
    } catch (error) {
      throw new DatabaseError({ error, name: "IacStack: countByProjectId" });
    }
  }

  async insert(stack: IacStack): Promise<void> {
    try {
      await this.connection.writer()(TableName.IacStack).insert(toRow(stack));
    } catch (error) {
      if ((error as { code?: string }).code === UNIQUE_VIOLATION) throw duplicateName(stack);
      throw new DatabaseError({ error, name: "IacStack: insert" });
    }
  }

  async save(stack: IacStack): Promise<void> {
    try {
      const { id, projectId, createdAt, ...changes } = toRow(stack);
      await this.connection.writer()(TableName.IacStack).where({ id }).update(changes);
    } catch (error) {
      if ((error as { code?: string }).code === UNIQUE_VIOLATION) throw duplicateName(stack);
      throw new DatabaseError({ error, name: "IacStack: save" });
    }
  }

  async delete(stack: IacStack): Promise<void> {
    try {
      await this.connection.writer()(TableName.IacStack).where({ id: stack.id }).delete();
    } catch (error) {
      throw new DatabaseError({ error, name: "IacStack: delete" });
    }
  }
}
