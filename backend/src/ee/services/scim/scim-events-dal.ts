import { TDbClient } from "@app/db";
import { TableName } from "@app/db/schemas";
import { ormify, TOrmify } from "@app/lib/knex";

export type TScimEventsDALFactory = TOrmify<TableName.ScimEvents>;

export const scimEventsDALFactory = (db: TDbClient): TScimEventsDALFactory => ormify(db, TableName.ScimEvents);
