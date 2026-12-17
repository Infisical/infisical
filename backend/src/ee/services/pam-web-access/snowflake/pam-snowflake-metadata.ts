import snowflake from "snowflake-sdk";

import { executeSnowflakeSql } from "@app/domains/platform/app-connections/ce/module";

import { type OneShotOptions } from "../pam-data-explorer-session-handler";
import { type TSchemaColumn, type TTableRef } from "../pam-data-explorer-ws-types";
import {
  COLUMNS_FOR_TABLES_ORDER,
  columnsForTablesQuery,
  executeAllSnowflakeRows,
  SCHEMAS_QUERY,
  TABLE_LIST_ORDER,
  tableListQuery,
  TABLES_QUERY
} from "./pam-snowflake-data-explorer-metadata";
import { connectThroughRelay } from "./pam-snowflake-relay-client";

export const snowflakeAccountOf = (opts: OneShotOptions) => (opts.connectionDetails as { account: string }).account;

const withClient = async <T>(opts: OneShotOptions, fn: (client: snowflake.Connection) => Promise<T>): Promise<T> => {
  const client = await connectThroughRelay(opts.relayPort, snowflakeAccountOf(opts));
  try {
    return await fn(client);
  } finally {
    client.destroy(() => {});
  }
};

export const fetchSchemasOneShot = (opts: OneShotOptions): Promise<{ name: string }[]> =>
  withClient(opts, (client) =>
    executeAllSnowflakeRows<{ name: string }>(client, SCHEMAS_QUERY, [], '"name"', opts.maxRowsReturned)
  );

export const fetchTablesOneShot = (
  opts: OneShotOptions,
  schema: string
): Promise<{ name: string; tableType: string }[]> =>
  withClient(opts, (client) =>
    executeAllSnowflakeRows<{ name: string; tableType: string }>(
      client,
      TABLES_QUERY,
      [schema],
      '"name"',
      opts.maxRowsReturned
    )
  );

export const fetchTableListOneShot = (opts: OneShotOptions, schema: string, limit: number): Promise<TTableRef[]> =>
  withClient(opts, async (client) => {
    const rows = await executeAllSnowflakeRows<TTableRef>(
      client,
      tableListQuery(limit),
      [schema],
      TABLE_LIST_ORDER,
      opts.maxRowsReturned
    );
    return rows.map(({ schemaName, tableName }) => ({ schemaName, tableName }));
  });

export const fetchColumnsForTablesOneShot = (
  opts: OneShotOptions,
  tables: TTableRef[],
  limit: number
): Promise<TSchemaColumn[]> =>
  withClient(opts, async (client) => {
    const rows = await executeAllSnowflakeRows<TSchemaColumn>(
      client,
      columnsForTablesQuery(tables.length, limit),
      tables.flatMap((t) => [t.schemaName, t.tableName]),
      COLUMNS_FOR_TABLES_ORDER,
      opts.maxRowsReturned
    );
    return rows.map(({ schemaName, tableName, name, type }) => ({ schemaName, tableName, name, type }));
  });

export const verifyReachabilityOneShot = (opts: OneShotOptions): Promise<void> =>
  withClient(opts, async (client) => {
    await executeSnowflakeSql(client, "SELECT 1");
  });
