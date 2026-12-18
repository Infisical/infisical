import { TableName } from "@app/db/schemas";
import { TIacCloudCredentials } from "@app/db/schemas/iac-cloud-credentials";
import { TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { IacCloudCredential, IacCloudProvider } from "../models/iac-cloud-credential";
import { TIacCloudCredentialStore, TIacStackRef, TIacVariableScope } from "../services/dependencies";

const toModel = (row: TIacCloudCredentials) =>
  IacCloudCredential.restore({
    id: row.id,
    projectId: row.projectId,
    stackId: row.stackId ?? null,
    provider: row.provider as IacCloudProvider,
    appConnectionId: row.appConnectionId,
    planAppConnectionId: row.planAppConnectionId ?? null,
    region: row.region,
    sessionDurationSeconds: row.sessionDurationSeconds
  });

export class IacCloudCredentialStore implements TIacCloudCredentialStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findByScope(scope: TIacVariableScope, options?: TReadOptions): Promise<IacCloudCredential | null> {
    try {
      const row = await this.connection.reader(options)(TableName.IacCloudCredential).where(scope).first();
      return row ? toModel(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "IacCloudCredential: findByScope" });
    }
  }

  async listForStack({ projectId, stackId }: TIacStackRef, options?: TReadOptions): Promise<IacCloudCredential[]> {
    try {
      const rows = await this.connection
        .reader(options)(TableName.IacCloudCredential)
        .where({ projectId })
        .andWhere((qb) => void qb.whereNull("stackId").orWhere({ stackId }));
      return rows.map(toModel);
    } catch (error) {
      throw new DatabaseError({ error, name: "IacCloudCredential: listForStack" });
    }
  }

  async insert(credential: IacCloudCredential): Promise<void> {
    try {
      await this.connection.writer()(TableName.IacCloudCredential).insert(credential.toJSON());
    } catch (error) {
      throw new DatabaseError({ error, name: "IacCloudCredential: insert" });
    }
  }

  async save(credential: IacCloudCredential): Promise<void> {
    try {
      const { id, projectId, stackId, provider, ...changes } = credential.toJSON();
      await this.connection.writer()(TableName.IacCloudCredential).where({ id }).update(changes);
    } catch (error) {
      throw new DatabaseError({ error, name: "IacCloudCredential: save" });
    }
  }

  async delete(credential: IacCloudCredential): Promise<void> {
    try {
      await this.connection.writer()(TableName.IacCloudCredential).where({ id: credential.id }).delete();
    } catch (error) {
      throw new DatabaseError({ error, name: "IacCloudCredential: delete" });
    }
  }
}
