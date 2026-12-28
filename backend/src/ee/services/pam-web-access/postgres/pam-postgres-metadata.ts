import pg from "pg";

import { logger } from "@app/lib/logger";

import { type OneShotOptions } from "../pam-data-explorer-session-handler";
import { type TSchemaColumn, type TTableRef } from "../pam-data-explorer-ws-types";
import {
  COLUMNS_FOR_TABLES_ORDER,
  getColumnsForTablesQuery,
  getSchemasQuery,
  getTableListQuery,
  getTablesQuery,
  queryAllRows,
  TABLE_LIST_ORDER,
  toTables
} from "./pam-postgres-data-explorer-metadata";

const buildClient = ({ relayPort, username, database }: OneShotOptions): pg.Client => {
  const client = new pg.Client({
    host: "localhost",
    port: relayPort,
    user: username,
    database,
    password: "",
    ssl: false,
    connectionTimeoutMillis: 10_000,
    statement_timeout: 30_000
  });
  client.on("error", (err) => {
    logger.debug(err, "one-shot pg client error");
  });
  return client;
};

const withClient = async <T>(opts: OneShotOptions, fn: (client: pg.Client) => Promise<T>): Promise<T> => {
  const client = buildClient(opts);
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end().catch(() => {});
  }
};

export const fetchSchemasOneShot = (opts: OneShotOptions): Promise<{ name: string }[]> =>
  withClient(opts, (client) => queryAllRows<{ name: string }>(client, getSchemasQuery(), "name"));

export const fetchTablesOneShot = (
  opts: OneShotOptions,
  schema: string
): Promise<{ name: string; tableType: string }[]> =>
  withClient(opts, async (client) =>
    toTables(await queryAllRows<{ name: string; relkind: string }>(client, getTablesQuery(schema), "name"))
  );

export const fetchTableListOneShot = (opts: OneShotOptions, schema: string, limit: number): Promise<TTableRef[]> =>
  withClient(opts, (client) => queryAllRows<TTableRef>(client, getTableListQuery(schema, limit), TABLE_LIST_ORDER));

export const fetchColumnsForTablesOneShot = (
  opts: OneShotOptions,
  tables: TTableRef[],
  limit: number
): Promise<TSchemaColumn[]> =>
  withClient(opts, async (client) => {
    const rows = await queryAllRows<TSchemaColumn & { attnum: number }>(
      client,
      getColumnsForTablesQuery(tables, limit),
      COLUMNS_FOR_TABLES_ORDER
    );
    return rows.map(({ schemaName, tableName, name, type }) => ({ schemaName, tableName, name, type }));
  });

export const verifyReachabilityOneShot = (opts: OneShotOptions): Promise<void> =>
  withClient(opts, async (client) => {
    await client.query("SELECT 1");
  });
