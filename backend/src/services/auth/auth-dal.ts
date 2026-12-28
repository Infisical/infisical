import { TDbClient } from "@app/db";
import { withTransaction } from "@app/lib/knex";

export type TAuthDALFactory = ReturnType<typeof authDALFactory>;

export const authDALFactory = (db: TDbClient) => withTransaction(db, {});
