import { Knex } from "knex";

import { TDbClient } from "@app/db";
import { TableName } from "@app/db/schemas";
import { DatabaseError } from "@app/lib/errors";
import { ormify, TOrmify } from "@app/lib/knex";

export type TTrustedIpDALFactory = TOrmify<TableName.TrustedIps> & {
  countByProjectId: (projectId: string, tx?: Knex) => Promise<number>;
};

export const trustedIpDALFactory = (db: TDbClient): TTrustedIpDALFactory => {
  const trustedIpOrm = ormify(db, TableName.TrustedIps);

  const countByProjectId = async (projectId: string, tx?: Knex) => {
    try {
      const result = (await (tx || db)(TableName.TrustedIps).where({ projectId }).count("id").first()) as
        | { count?: string | number }
        | undefined;
      return Number(result?.count ?? 0);
    } catch (error) {
      throw new DatabaseError({ error, name: "CountTrustedIpsByProjectId" });
    }
  };

  return { ...trustedIpOrm, countByProjectId };
};
