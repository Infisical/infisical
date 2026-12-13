import { TableName } from "@app/db/schemas";
import { TIacWorkspaces } from "@app/db/schemas/iac-workspaces";
import { TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { IacEngine, IacWorkspace, TIacEngineLock } from "../models/iac-workspace";
import { TIacWorkspaceStore } from "../services/dependencies";

const toModel = (row: TIacWorkspaces) =>
  IacWorkspace.restore({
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

const toRow = (workspace: IacWorkspace) => {
  const { engineLock, ...record } = workspace.toJSON();
  return { ...record, engineLock: engineLock ? JSON.stringify(engineLock) : null };
};

export class IacWorkspaceStore implements TIacWorkspaceStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findByProjectId(projectId: string, options?: TReadOptions): Promise<IacWorkspace | null> {
    try {
      const row = await this.connection.reader(options)(TableName.IacWorkspace).where({ projectId }).first();
      return row ? toModel(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "IacWorkspace: findByProjectId" });
    }
  }

  async insert(workspace: IacWorkspace): Promise<void> {
    try {
      await this.connection.writer()(TableName.IacWorkspace).insert(toRow(workspace));
    } catch (error) {
      throw new DatabaseError({ error, name: "IacWorkspace: insert" });
    }
  }

  async save(workspace: IacWorkspace): Promise<void> {
    try {
      const { id, projectId, orgId, ...changes } = toRow(workspace);
      await this.connection.writer()(TableName.IacWorkspace).where({ id }).update(changes);
    } catch (error) {
      throw new DatabaseError({ error, name: "IacWorkspace: save" });
    }
  }
}
