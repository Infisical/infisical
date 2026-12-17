import snowflake from "snowflake-sdk";

import { executeSnowflakeSql } from "@app/services/app-connection/snowflake";

import { type OneShotOptions } from "../pam-data-explorer-session-handler";
import { type TSchemaColumn, type TTableRef } from "../pam-data-explorer-ws-types";
import {
  columnsForTablesQuery,
  SCHEMAS_QUERY,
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
  withClient(opts, (client) => executeSnowflakeSql<{ name: string }>(client, SCHEMAS_QUERY));

export const fetchTablesOneShot = (
  opts: OneShotOptions,
  schema: string
): Promise<{ name: string; tableType: string }[]> =>
  withClient(opts, (client) =>
    executeSnowflakeSql<{ name: string; tableType: string }>(client, TABLES_QUERY, [schema])
  );

export const fetchTableListOneShot = (opts: OneShotOptions, schema: string, limit: number): Promise<TTableRef[]> =>
  withClient(opts, (client) => executeSnowflakeSql<TTableRef>(client, tableListQuery(limit), [schema]));

export const fetchColumnsForTablesOneShot = (
  opts: OneShotOptions,
  tables: TTableRef[],
  limit: number
): Promise<TSchemaColumn[]> =>
  withClient(opts, (client) =>
    executeSnowflakeSql<TSchemaColumn>(
      client,
      columnsForTablesQuery(tables.length, limit),
      tables.flatMap((t) => [t.schemaName, t.tableName])
    )
  );

export const verifyReachabilityOneShot = (opts: OneShotOptions): Promise<void> =>
  withClient(opts, async (client) => {
    await executeSnowflakeSql(client, "SELECT 1");
  });
