import { TDbClient } from "@app/db";
import { TableName } from "@app/db/schemas";
import { ormify } from "@app/lib/knex";

export type TSecretImportVersionDALFactory = ReturnType<typeof secretImportVersionDALFactory>;

export const secretImportVersionDALFactory = (db: TDbClient) => {
  const secretImportVersionOrm = ormify(db, TableName.SecretImportVersion);

  return secretImportVersionOrm;
};
