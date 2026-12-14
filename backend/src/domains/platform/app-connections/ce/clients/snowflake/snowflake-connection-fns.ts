import RE2 from "re2";
import snowflake from "snowflake-sdk";

import { RuleViolationError } from "@app/domains/lib/errors";
import { sanitizeString } from "@app/lib/fn";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { SnowflakeConnectionMethod } from "../../models/providers/snowflake/snowflake-connection-enums";
import {
  TSnowflakeConnection,
  TSnowflakeConnectionConfig
} from "../../models/providers/snowflake/snowflake-connection-types";

const noop = () => {};

// Disable stage array-binding uploads in favor of inline binds.
export const SNOWFLAKE_ARRAY_BINDING_THRESHOLD_DISABLED = Number.MAX_SAFE_INTEGER;

const SNOWFLAKE_EXCLUDED_DATABASES = new Set(["SNOWFLAKE", "SNOWFLAKE_SAMPLE_DATA"]);
const SNOWFLAKE_EXCLUDED_SCHEMAS = new Set(["INFORMATION_SCHEMA"]);

export const SNOWFLAKE_SHOW_PAGE_SIZE = 100;

const LEADING_SQL_COMMENTS_RE = new RE2(/^(?:[\s\v\u00A0\uFEFF]|(?:--|\/\/)[^\n]*|\/\*[\s\S]*?(?:\*\/|$))*/);

// Matches snowflake-sdk's 3-char prefix check on both raw and comment-stripped SQL.
const startsWithPutOrGet = (sqlText: string) => ["PUT", "GET"].includes(sqlText.trim().substring(0, 3).toUpperCase());

export const isSnowflakeFileTransferStatement = (sqlText: string) =>
  startsWithPutOrGet(sqlText) || startsWithPutOrGet(sqlText.replace(LEADING_SQL_COMMENTS_RE, ""));

export const assertNotSnowflakeFileTransferStatement = (
  sqlText: string,
  message = "PUT and GET file transfer statements are not supported"
) => {
  if (isSnowflakeFileTransferStatement(sqlText)) {
    throw new RuleViolationError({ message });
  }
};

const escapeSnowflakeStringLiteral = (value: string) => value.replace(/'/g, "''");

export const quoteSnowflakeIdent = (name: string) => `"${name.replace(/"/g, '""')}"`;

const withTimeout = async <T>(promise: Promise<T>, ms: number, onTimeout: () => Error): Promise<T> => {
  let timeoutHandle: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timeoutHandle = setTimeout(() => reject(onTimeout()), ms);
      })
    ]);
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle);
  }
};

export const getSnowflakeConnectionListItem = () => {
  return {
    name: "Snowflake" as const,
    app: AppConnectionProvider.Snowflake as const,
    methods: Object.values(SnowflakeConnectionMethod) as [SnowflakeConnectionMethod.UsernameAndToken]
  };
};

export const getSnowflakeClient = async (credentials: TSnowflakeConnection["credentials"]) => {
  const client = snowflake.createConnection({
    account: credentials.account,
    username: credentials.username,
    password: credentials.password,
    application: "Infisical",
    arrayBindingThreshold: SNOWFLAKE_ARRAY_BINDING_THRESHOLD_DISABLED
  });

  try {
    await client.connectAsync();

    const isValid = await withTimeout(
      client.isValidAsync(),
      10_000,
      () => new RuleViolationError({ message: "Snowflake connection validation timed out" })
    );

    if (!isValid) {
      throw new RuleViolationError({
        message:
          "Snowflake connection is not valid - heartbeat failed; verify credentials, network access, and that the account is not locked"
      });
    }

    return client;
  } catch (err) {
    client.destroy(noop);
    throw err;
  }
};

export const executeSnowflakeSql = <TRow = Record<string, unknown>>(
  client: snowflake.Connection,
  sqlText: string,
  binds?: snowflake.Binds
): Promise<TRow[]> =>
  new Promise((resolve, reject) => {
    assertNotSnowflakeFileTransferStatement(sqlText);
    client.execute({
      sqlText,
      binds,
      complete: (err, _stmt, rows) => {
        if (err) return reject(err);
        return resolve((rows ?? []) as TRow[]);
      }
    });
  });

export async function* paginateSnowflakeShow<TRow extends { name?: string | null }>(
  client: snowflake.Connection,
  baseQuery: string,
  pageSize: number = SNOWFLAKE_SHOW_PAGE_SIZE
): AsyncGenerator<TRow[]> {
  let cursor: string | undefined;

  while (true) {
    const sqlText = cursor
      ? `${baseQuery} LIMIT ${pageSize} FROM '${escapeSnowflakeStringLiteral(cursor)}'`
      : `${baseQuery} LIMIT ${pageSize}`;

    // eslint-disable-next-line no-await-in-loop
    const rows = await executeSnowflakeSql<TRow>(client, sqlText);
    if (rows.length === 0) return;

    yield rows;

    if (rows.length < pageSize) return;

    const lastName = rows[rows.length - 1]?.name;
    if (!lastName) return;
    cursor = lastName;
  }
}

export const withSnowflakeClient = async <T>(
  credentials: TSnowflakeConnection["credentials"],
  fn: (client: snowflake.Connection) => Promise<T>
): Promise<T> => {
  let client: snowflake.Connection | undefined;
  try {
    client = await getSnowflakeClient(credentials);
    return await fn(client);
  } finally {
    if (client) client.destroy(noop);
  }
};

export const sanitizeSnowflakeError = (
  err: unknown,
  credentials: TSnowflakeConnection["credentials"],
  errorPrefix: string
) => {
  const sanitizedErrorMessage = sanitizeString({
    unsanitizedString: (err as Error)?.message ?? "",
    tokens: [credentials.password, credentials.username, credentials.account]
  });
  return new RuleViolationError({
    message: `${errorPrefix}: ${sanitizedErrorMessage || "verify credentials and permissions"}`
  });
};

export const validateSnowflakeConnectionCredentials = async (config: TSnowflakeConnectionConfig) => {
  try {
    await withSnowflakeClient(config.credentials, async () => undefined);
    return config.credentials;
  } catch (err) {
    throw sanitizeSnowflakeError(err, config.credentials, "Unable to validate connection");
  }
};

export const listSnowflakeDatabases = async (credentials: TSnowflakeConnection["credentials"]) => {
  try {
    return await withSnowflakeClient(credentials, async (client) => {
      const databases: { name: string }[] = [];
      for await (const page of paginateSnowflakeShow<{ name?: string }>(client, "SHOW DATABASES")) {
        for (const row of page) {
          // eslint-disable-next-line no-continue
          if (!row.name) continue;
          // eslint-disable-next-line no-continue
          if (SNOWFLAKE_EXCLUDED_DATABASES.has(row.name.toUpperCase())) continue;
          databases.push({ name: row.name });
        }
      }
      return databases;
    });
  } catch (err) {
    throw sanitizeSnowflakeError(err, credentials, "Unable to list Snowflake databases");
  }
};

export const listSnowflakeSchemas = async (credentials: TSnowflakeConnection["credentials"], database: string) => {
  try {
    return await withSnowflakeClient(credentials, async (client) => {
      const schemas: { name: string }[] = [];
      for await (const page of paginateSnowflakeShow<{ name?: string }>(
        client,
        `SHOW SCHEMAS IN DATABASE ${quoteSnowflakeIdent(database)}`
      )) {
        for (const row of page) {
          // eslint-disable-next-line no-continue
          if (!row.name) continue;
          // eslint-disable-next-line no-continue
          if (SNOWFLAKE_EXCLUDED_SCHEMAS.has(row.name.toUpperCase())) continue;
          schemas.push({ name: row.name });
        }
      }
      return schemas;
    });
  } catch (err) {
    throw sanitizeSnowflakeError(err, credentials, "Unable to list Snowflake schemas");
  }
};

export const listSnowflakeUsers = async (credentials: TSnowflakeConnection["credentials"]) => {
  try {
    return await withSnowflakeClient(credentials, async (client) => {
      const users: { name: string }[] = [];
      for await (const page of paginateSnowflakeShow<{ name?: string }>(client, "SHOW USERS")) {
        for (const row of page) {
          // eslint-disable-next-line no-continue
          if (!row.name) continue;
          users.push({ name: row.name });
        }
      }
      return users;
    });
  } catch (err) {
    throw sanitizeSnowflakeError(err, credentials, "Unable to list Snowflake users");
  }
};
