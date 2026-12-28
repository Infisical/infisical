import { TableName, TUserSecretActivation } from "@app/db/schemas";
import { TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { SecretsActivation } from "../models/secrets-activation";
import { TSecretsActivationStore } from "../services/dependencies";

export class SecretsActivationStore implements TSecretsActivationStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findForUpdate({ userId, orgId }: { userId: string; orgId: string }): Promise<SecretsActivation | null> {
    try {
      const row = (await this.connection
        .writer()(TableName.UserSecretActivation)
        .where({ userId, orgId })
        .forUpdate()
        .first()) as TUserSecretActivation | undefined;
      return row ? SecretsActivation.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindOneForUpdate - UserActivation" });
    }
  }

  async upsert(activation: SecretsActivation): Promise<SecretsActivation> {
    const { userId, orgId, firstSecretCreatedAt } = activation.toJSON();
    try {
      const [row] = (await this.connection
        .writer()(TableName.UserSecretActivation)
        .insert({ userId, orgId, firstSecretCreatedAt })
        .onConflict(["userId", "orgId"])
        .merge()
        .returning("*")) as TUserSecretActivation[];
      return SecretsActivation.restore(row);
    } catch (error) {
      throw new DatabaseError({ error, name: "Upsert user secrets activation" });
    }
  }

  async save(activation: SecretsActivation): Promise<SecretsActivation> {
    const { id, firstSecretCreatedAt, returnedAfterThreeDaysAt, returnedAfterSevenDaysAt } = activation.toJSON();
    try {
      const [row] = (await this.connection
        .writer()(TableName.UserSecretActivation)
        .where("id", id)
        .update({ firstSecretCreatedAt, returnedAfterThreeDaysAt, returnedAfterSevenDaysAt })
        .returning("*")) as TUserSecretActivation[];
      return SecretsActivation.restore(row);
    } catch (error) {
      throw new DatabaseError({ error, name: "Save user secrets activation" });
    }
  }
}
