import pg, { QueryResultRow } from "pg";
import Cursor from "pg-cursor";

import { logger } from "@app/lib/logger";

import { type ControllerParams } from "../pam-data-explorer-session-handler";
import {
  DataExplorerClientMessageType,
  DataExplorerServerMessageType,
  type TConnectionController,
  type TTabScopedMessage
} from "../pam-data-explorer-ws-types";
import { DATA_EXPLORER_MAX_RESULT_BYTES, estimateRowBytes } from "../pam-web-access-fns";
import {
  buildSearchPathStartupOption,
  sendCancelRequest,
  splitPostgresStatements
} from "./pam-postgres-data-explorer-fns";
import {
  getColumnNamesQuery,
  getTableColumnsQuery,
  getTableConstraintsQuery,
  TColumnNameRow,
  TColumnRow,
  TConstraintRow,
  toTableDetail
} from "./pam-postgres-data-explorer-metadata";

const pgTypes = {
  getTypeParser: (oid: number) => {
    if (oid === 16)
      return (val: string | Buffer) => {
        const raw = typeof val === "string" ? val : val.toString("utf8");
        return raw === "t" ? "true" : "false";
      };
    return (val: string | Buffer) => (typeof val === "string" ? val : val.toString("hex"));
  }
};

const MAX_ROWS = 1000;
const MAX_NOTICES = 50;
const MAX_METADATA_ROWS = 10_000;
// The gateway's exact row limit wording. A prefix alone isn't enough, since the user's SQL can RAISE any text.
const GATEWAY_ROW_LIMIT_NOTICE =
  /^Infisical: returned \d{1,10} (rows and held back the rest|of \d{1,20} rows) \(Max Rows Returned\)$/;
const FIRST_BATCH_ROWS = 10;
const MAX_BATCH_ROWS = 250;

const readCursorRows = async (cursor: Cursor): Promise<{ rows: Record<string, unknown>[]; isTruncated: boolean }> => {
  const rows: Record<string, unknown>[] = [];
  let bytes = 0;
  let isTruncated = false;
  // pg-cursor holds every row of a batch until the read resolves, so rows past the cap are emptied as they arrive
  const drop = (row: Record<string, unknown>) => {
    // eslint-disable-next-line no-param-reassign
    for (const key of Object.keys(row)) row[key] = null;
  };
  cursor.on("row", (row: Record<string, unknown>) => {
    if (isTruncated || rows.length === MAX_ROWS) {
      isTruncated = true;
      drop(row);
      return;
    }
    bytes += estimateRowBytes(row);
    if (bytes > DATA_EXPLORER_MAX_RESULT_BYTES) {
      isTruncated = true;
      drop(row);
      return;
    }
    rows.push(row);
  });

  let batchSize = FIRST_BATCH_ROWS;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    const batch = await cursor.read(batchSize);
    if (isTruncated) return { rows, isTruncated };
    if (batch.length < batchSize) return { rows, isTruncated: false };
    // Grows instead of guessing from earlier rows, because rows past the cap still cross the network before they
    // are dropped and the first rows can be much narrower or wider than the rest
    batchSize = Math.min(batchSize * 2, MAX_BATCH_ROWS, MAX_ROWS + 1 - rows.length);
  }
};

export const createPostgresConnectionController = async (
  params: ControllerParams,
  { lexicalFallback = false } = {}
): Promise<TConnectionController> => {
  const {
    relayPort,
    username,
    database,
    connectionDetails,
    sessionId,
    connectionId,
    sendResponse,
    onUnexpectedTermination
  } = params;
  const { schema } = connectionDetails as { schema?: unknown };

  const pgClient = new pg.Client({
    host: "localhost",
    port: relayPort,
    user: username,
    database,
    password: "",
    ssl: false,
    connectionTimeoutMillis: 30_000,
    statement_timeout: 30_000,
    // A startup option rather than a SET, so it is in place before the first statement and the session recording
    // doesn't show a query the user never ran
    options: typeof schema === "string" && schema ? buildSearchPathStartupOption(schema) : undefined,
    types: pgTypes
  });

  await pgClient.connect();

  // From the server's BackendKeyData, which @types/pg doesn't declare
  const { processID, secretKey } = pgClient as unknown as { processID: number | null; secretKey: number | null };

  // CockroachDB's SHOW SYNTAX parses a script without running it
  const countCockroachdbStatements = async (script: string) => {
    const { rows } = await pgClient.query<{ field: string; message: string }>(
      `SHOW SYNTAX ${pgClient.escapeLiteral(script)}`
    );
    const field = (name: string) => rows.find((row) => row.field === name)?.message;
    const error = field("error");
    if (error) throw Object.assign(new Error(error), { detail: field("detail"), hint: field("hint") });
    return rows.filter((row) => row.field === "sql").length;
  };

  let isInTransaction = false;
  let disposing = false;

  // Max Rows Returned caps metadata queries too, which would drop a wide table's last columns. When the gateway
  // reports it held rows back, read the rest in pages of the size it let through.
  const queryAllRows = async <T extends QueryResultRow>(
    query: { text: string; values: unknown[] },
    orderBy: string
  ): Promise<T[]> => {
    let isLimited = false;
    const onNotice = (notice: { message?: string }) => {
      if (notice.message && GATEWAY_ROW_LIMIT_NOTICE.test(notice.message)) isLimited = true;
    };
    pgClient.on("notice", onNotice);
    try {
      const { rows } = await pgClient.query<T>(query.text, query.values);
      if (!isLimited || rows.length === 0) return rows;
      const pageSize = rows.length;
      for (let offset = pageSize; offset < MAX_METADATA_ROWS; offset += pageSize) {
        // eslint-disable-next-line no-await-in-loop
        const { rows: page } = await pgClient.query<T>(
          `SELECT * FROM (${query.text}) page ORDER BY ${orderBy} LIMIT ${pageSize} OFFSET ${offset}`,
          query.values
        );
        rows.push(...page);
        if (page.length < pageSize) break;
      }
      return rows;
    } finally {
      pgClient.off("notice", onNotice);
    }
  };

  const sendQueryError = async (id: string, err: unknown) => {
    const pgErr = err as { message?: string; detail?: string; hint?: string };

    try {
      await pgClient.query("ROLLBACK");
    } catch {
      // ROLLBACK fails if there was no active transaction
    }

    isInTransaction = false;

    sendResponse({
      type: DataExplorerServerMessageType.Error,
      id,
      connectionId,
      transactionOpen: false,
      error: pgErr.message ?? "Query execution failed",
      detail: pgErr.detail,
      hint: pgErr.hint
    });
  };

  const cancelRunningQuery = async () => {
    if (processID === null || secretKey === null) return;
    try {
      await sendCancelRequest(relayPort, processID, secretKey);
    } catch (err) {
      logger.debug(err, `Failed to cancel backend query [sessionId=${sessionId}] [connectionId=${connectionId}]`);
    }
  };

  let processingPromise: Promise<void> = Promise.resolve();

  const handleMessage = (message: TTabScopedMessage) => {
    if (message.type === DataExplorerClientMessageType.Cancel) {
      if (disposing) return;
      void cancelRunningQuery();
      return;
    }

    processingPromise = processingPromise
      .then(async () => {
        if (disposing) return;

        switch (message.type) {
          case DataExplorerClientMessageType.GetTableDetail: {
            try {
              const columnsQuery = getTableColumnsQuery(message.schema, message.table);
              const constraintsQuery = getTableConstraintsQuery(message.schema, message.table);
              const columns = await queryAllRows<TColumnRow>(columnsQuery, "attnum");
              const constraints = await queryAllRows<TConstraintRow>(constraintsQuery, "conname");
              const targetIds = [
                ...new Set(constraints.filter((con) => con.contype === "f").map((con) => String(con.confrelid)))
              ];
              let targetColumnNames: TColumnNameRow[] = [];
              if (targetIds.length) {
                const namesQuery = getColumnNamesQuery(targetIds);
                targetColumnNames = await queryAllRows<TColumnNameRow>(namesQuery, "attrelid, attnum");
              }
              const detail = toTableDetail(columns, constraints, targetColumnNames);
              sendResponse({
                type: DataExplorerServerMessageType.TableDetail,
                id: message.id,
                connectionId,
                transactionOpen: isInTransaction,
                data: detail
              });
            } catch (err) {
              await sendQueryError(message.id, err);
            }
            break;
          }

          case DataExplorerClientMessageType.Query: {
            // Only the gateway's row limit notice: column masking doesn't apply to notice text, so a routine's
            // RAISE NOTICE could carry a masked value.
            const notices: string[] = [];
            const onNotice = (notice: { message?: string }) => {
              if (notices.length < MAX_NOTICES && notice.message && GATEWAY_ROW_LIMIT_NOTICE.test(notice.message)) {
                notices.push(notice.message);
              }
            };
            pgClient.on("notice", onNotice);
            try {
              const startTime = performance.now();
              const stmtTexts = await splitPostgresStatements(
                message.sql,
                lexicalFallback ? { countStatementsOnServer: countCockroachdbStatements } : {}
              );

              let lastRows: Record<string, unknown>[] = [];
              let lastFields: { name: string }[] = [];
              let lastRowCount: number | null = null;
              let lastCommand = "";
              let lastIsTruncated = false;

              for (const stmtSql of stmtTexts) {
                const cursor = pgClient.query(new Cursor(stmtSql.trim(), null, { types: pgTypes }));
                // eslint-disable-next-line no-await-in-loop
                const { rows: stmtRows, isTruncated: stmtIsTruncated } = await readCursorRows(cursor);
                // eslint-disable-next-line no-await-in-loop
                await cursor.close();

                // eslint-disable-next-line no-underscore-dangle
                const cursorResult = cursor._result;
                const cmd = (cursorResult.command ?? "").toUpperCase();
                if (cmd === "BEGIN" || cmd === "START") isInTransaction = true;
                if (cmd === "COMMIT" || cmd === "ROLLBACK") isInTransaction = false;

                lastRows = stmtRows;
                lastFields = (cursorResult.fields ?? []).map((f) => ({ name: f.name }));
                // Postgres reports the rows of the last fetch only, so count what was read when rows came back
                lastRowCount = lastFields.length > 0 ? stmtRows.length : cursorResult.rowCount;
                lastCommand = cursorResult.command ?? "";
                lastIsTruncated = stmtIsTruncated;
              }

              const executionTimeMs = Math.round(performance.now() - startTime);
              sendResponse({
                type: DataExplorerServerMessageType.QueryResult,
                id: message.id,
                connectionId,
                rows: lastRows,
                fields: lastFields,
                rowCount: lastRowCount,
                isTruncated: lastIsTruncated,
                transactionOpen: isInTransaction,
                command: lastCommand,
                executionTimeMs,
                messages: notices.length > 0 ? notices : undefined
              });
            } catch (err) {
              await sendQueryError(message.id, err);
            } finally {
              pgClient.off("notice", onNotice);
            }
            break;
          }

          default:
            break;
        }
      })
      .catch((err) => {
        logger.error(err, `Error processing Postgres message [sessionId=${sessionId}] [connectionId=${connectionId}]`);
      });
  };

  pgClient.on("error", (err) => {
    if (disposing) return;
    logger.error(err, `Tab connection error [sessionId=${sessionId}] [connectionId=${connectionId}]`);
    disposing = true;
    onUnexpectedTermination(err.message || "Database connection error");
  });

  pgClient.on("end", () => {
    if (disposing) return;
    disposing = true;
    onUnexpectedTermination("Database connection ended");
  });

  const dispose = () => {
    if (disposing) return;
    disposing = true;
    void pgClient.end().catch((err) => {
      logger.debug(err, `Error closing pg client [sessionId=${sessionId}] [connectionId=${connectionId}]`);
    });
  };

  return {
    connectionId,
    nativeConnectionId: processID,
    handleMessage,
    dispose,
    isDisposing: () => disposing
  };
};
