import { TableName, TTotpConfigs } from "@app/db/schemas";
import { TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { TotpFactor } from "../models/totp-factor";
import { TNewTotpFactor, TTotpFactorStore } from "../services/dependencies";

const toModel = ({ id, userId, encryptedSecret, isVerified }: TTotpConfigs) =>
  TotpFactor.restore({ id, userId, encryptedSecret, isVerified });

export class TotpFactorStore implements TTotpFactorStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findByUser(userId: string, options?: TReadOptions): Promise<TotpFactor | null> {
    try {
      const row = (await this.connection.reader(options)(TableName.TotpConfig).where({ userId }).first()) as
        | TTotpConfigs
        | undefined;
      return row ? toModel(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find TOTP factor by user" });
    }
  }

  async hasVerifiedFactor(userId: string, options?: TReadOptions): Promise<boolean> {
    try {
      const row = await this.connection
        .reader(options)(TableName.TotpConfig)
        .where({ userId, isVerified: true })
        .select("id")
        .first();
      return Boolean(row);
    } catch (error) {
      throw new DatabaseError({ error, name: "Check verified TOTP factor" });
    }
  }

  async insert({ userId, encryptedSecret }: TNewTotpFactor): Promise<TotpFactor> {
    try {
      const [row] = (await this.connection
        .writer()(TableName.TotpConfig)
        .insert({ userId, encryptedSecret })
        .returning("*")) as TTotpConfigs[];
      return toModel(row);
    } catch (error) {
      throw new DatabaseError({ error, name: "Insert TOTP factor" });
    }
  }

  async saveVerified(factor: TotpFactor): Promise<TotpFactor> {
    try {
      const [row] = (await this.connection
        .writer()(TableName.TotpConfig)
        .where({ id: factor.id })
        .update({ isVerified: factor.isVerified })
        .returning("*")) as TTotpConfigs[];
      return toModel(row);
    } catch (error) {
      throw new DatabaseError({ error, name: "Save TOTP factor verification" });
    }
  }

  async delete(factor: TotpFactor): Promise<void> {
    try {
      await this.connection.writer()(TableName.TotpConfig).where({ id: factor.id }).delete();
    } catch (error) {
      throw new DatabaseError({ error, name: "Delete TOTP factor" });
    }
  }
}
