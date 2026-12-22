import { type OneShotOptions } from "../pam-data-explorer-session-handler";
import { type TSchemaColumn, type TTableRef } from "../pam-data-explorer-ws-types";
import { verifyRelayReachable, withOneShotClient } from "./pam-clickhouse-client";
import {
  COLUMNS_FOR_TABLES_QUERY,
  SCHEMAS_QUERY,
  TABLE_LIST_QUERY,
  TABLES_QUERY
} from "./pam-clickhouse-data-explorer-metadata";

const relayTarget = (opts: OneShotOptions) => ({ relayPort: opts.relayPort, database: opts.database });

export const fetchSchemasOneShot = (opts: OneShotOptions): Promise<{ name: string }[]> =>
  withOneShotClient(relayTarget(opts), async (client) => {
    const result = await client.query({ query: SCHEMAS_QUERY, format: "JSON" });
    return (await result.json<{ name: string }>()).data;
  });

export const fetchTablesOneShot = (
  opts: OneShotOptions,
  schema: string
): Promise<{ name: string; tableType: string }[]> =>
  withOneShotClient(relayTarget(opts), async (client) => {
    const result = await client.query({
      query: TABLES_QUERY,
      format: "JSON",
      query_params: { schema }
    });
    return (await result.json<{ name: string; tableType: string }>()).data;
  });

export const fetchTableListOneShot = (opts: OneShotOptions, schema: string, limit: number): Promise<TTableRef[]> =>
  withOneShotClient(relayTarget(opts), async (client) => {
    const result = await client.query({ query: TABLE_LIST_QUERY, format: "JSON", query_params: { schema, limit } });
    return (await result.json<TTableRef>()).data;
  });

export const fetchColumnsForTablesOneShot = (
  opts: OneShotOptions,
  tables: TTableRef[],
  limit: number
): Promise<TSchemaColumn[]> =>
  withOneShotClient(relayTarget(opts), async (client) => {
    const result = await client.query({
      query: COLUMNS_FOR_TABLES_QUERY,
      format: "JSON",
      query_params: { schemas: tables.map((t) => t.schemaName), tables: tables.map((t) => t.tableName), limit }
    });
    return (await result.json<TSchemaColumn>()).data;
  });

export const verifyReachabilityOneShot = (opts: OneShotOptions): Promise<void> =>
  verifyRelayReachable(relayTarget(opts));
