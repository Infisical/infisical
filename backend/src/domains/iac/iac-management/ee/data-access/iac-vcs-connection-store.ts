import { TableName } from "@app/db/schemas";
import { TIacVcsConnections } from "@app/db/schemas/iac-vcs-connections";
import { TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { IacVcsConnection, IacVcsProvider } from "../models/iac-vcs-connection";
import { TIacVcsConnectionStore } from "../services/dependencies";

const toModel = (row: TIacVcsConnections) =>
  IacVcsConnection.restore({
    id: row.id,
    projectId: row.projectId,
    provider: row.provider as IacVcsProvider,
    appConnectionId: row.appConnectionId,
    repository: row.repository,
    branch: row.branch,
    triggerPaths: row.triggerPaths,
    speculativePlansEnabled: row.speculativePlansEnabled,
    postPlanComments: row.postPlanComments,
    installationId: row.installationId
  });

// One event starts at most this many runs, however many projects track the repository.
const MAX_PROJECTS_PER_REPOSITORY = 100;

export class IacVcsConnectionStore implements TIacVcsConnectionStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findByProjectId(projectId: string, options?: TReadOptions): Promise<IacVcsConnection | null> {
    try {
      const row = await this.connection.reader(options)(TableName.IacVcsConnection).where({ projectId }).first();
      return row ? toModel(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "IacVcsConnection: findByProjectId" });
    }
  }

  async findByInstallationAndRepository(
    installationId: string,
    repository: string,
    options?: TReadOptions
  ): Promise<IacVcsConnection[]> {
    try {
      const rows = await this.connection
        .reader(options)(TableName.IacVcsConnection)
        .where({ installationId })
        .whereRaw(`lower("repository") = ?`, [repository.toLowerCase()])
        .orderBy("createdAt", "asc")
        .limit(MAX_PROJECTS_PER_REPOSITORY);
      return rows.map(toModel);
    } catch (error) {
      throw new DatabaseError({ error, name: "IacVcsConnection: findByInstallationAndRepository" });
    }
  }

  async insert(connection: IacVcsConnection): Promise<void> {
    try {
      await this.connection.writer()(TableName.IacVcsConnection).insert(connection.toJSON());
    } catch (error) {
      throw new DatabaseError({ error, name: "IacVcsConnection: insert" });
    }
  }

  async save(connection: IacVcsConnection): Promise<void> {
    try {
      const { id, projectId, provider, ...changes } = connection.toJSON();
      await this.connection.writer()(TableName.IacVcsConnection).where({ id }).update(changes);
    } catch (error) {
      throw new DatabaseError({ error, name: "IacVcsConnection: save" });
    }
  }

  async delete(connection: IacVcsConnection): Promise<void> {
    try {
      await this.connection.writer()(TableName.IacVcsConnection).where({ id: connection.id }).delete();
    } catch (error) {
      throw new DatabaseError({ error, name: "IacVcsConnection: delete" });
    }
  }
}
