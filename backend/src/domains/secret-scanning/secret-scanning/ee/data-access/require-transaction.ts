import { Knex } from "knex";

import type { TStoreConnection } from "@app/domains/lib/data-access";

// Outside a transaction a row or advisory lock ends with its own statement, and SET LOCAL does nothing.
export const requireTransaction = (connection: TStoreConnection, operation: string): Knex => {
  const db = connection.writer();
  if (!(db as Knex.Transaction).isTransaction) throw new Error(`${operation} must run inside a transaction`);
  return db;
};
