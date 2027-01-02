import { RuleViolationError } from "@app/domains/lib/errors";
import { defineAiLookup } from "@app/domains/platform/ai/ce/module";
import { BadRequestError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";

import {
  buildDataExplorerSqlPrompt,
  buildSchemaContext,
  DATA_EXPLORER_AI_CONTEXT_LIMITS,
  DATA_EXPLORER_COLUMNS_LOOKUP,
  DATA_EXPLORER_SQL_SYSTEM_PROMPT,
  DATA_EXPLORER_SQL_TOOL,
  formatLookupResult,
  rankTables,
  resolveLookupTables,
  stripSqlFence
} from "./pam-data-explorer-ai-fns";
import {
  DataExplorerServerMessageType,
  DataExplorerSqlGenerationMode,
  type TDataExplorerServerMessage,
  type TGenerateSqlRequest,
  type TSchemaColumn,
  type TTableRef
} from "./pam-data-explorer-ws-types";
import { AiGenerationLimit, TSessionContext } from "./pam-web-access-types";

const TABLE_LIST_CACHE_MS = 60_000;
// Ends before the browser's 75-second wait, which holds no cancel of its own
const SQL_GENERATION_DEADLINE_MS = 70_000;

const untilAborted = <T>(promise: Promise<T>, signal: AbortSignal) =>
  new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error("aborted"));
    if (signal.aborted) onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      }
    );
  });

type TSqlGeneratorParams = Pick<TSessionContext, "sessionId" | "reserveAiGeneration" | "generateStructuredOutput"> & {
  dialectName: string;
  isAvailable: boolean;
  fetchTableList: (schema: string, limit: number) => Promise<TTableRef[]>;
  fetchColumnsForTables: (tables: TTableRef[], limit: number) => Promise<TSchemaColumn[]>;
  sendResponse: (msg: TDataExplorerServerMessage) => void;
};

/**
 * Writes SQL for a data explorer session with the organization's AI model, one request at a time. It reads the
 * session's tables and columns through the given fetchers, so it works the same whether the platform or the
 * gateway runs the session.
 */
export const createSqlGenerator = ({
  dialectName,
  sessionId,
  isAvailable,
  fetchTableList,
  fetchColumnsForTables,
  reserveAiGeneration,
  generateStructuredOutput,
  sendResponse
}: TSqlGeneratorParams) => {
  const sqlGenerations = new Map<string, AbortController>();
  const tableListCache = new Map<string, { fetchedAt: number; tables: Promise<TTableRef[]> }>();

  const getTableList = (schema: string) => {
    const now = Date.now();
    for (const [key, entry] of tableListCache) {
      if (now - entry.fetchedAt >= TABLE_LIST_CACHE_MS) tableListCache.delete(key);
    }
    const cached = tableListCache.get(schema);
    if (cached) return cached.tables;
    const tables = fetchTableList(schema, DATA_EXPLORER_AI_CONTEXT_LIMITS.tableList);
    tableListCache.set(schema, { fetchedAt: Date.now(), tables });
    tables.catch(() => tableListCache.delete(schema));
    return tables;
  };

  const fetchColumns = async (tables: TTableRef[]) => {
    if (!tables.length) return [];
    const columns = await fetchColumnsForTables(tables, DATA_EXPLORER_AI_CONTEXT_LIMITS.columns);
    if (columns.length < DATA_EXPLORER_AI_CONTEXT_LIMITS.columns) return columns;
    // The limit can cut the last table's columns short, so leave that table for a lookup
    const last = columns[columns.length - 1];
    return columns.filter((c) => c.schemaName !== last.schemaName || c.tableName !== last.tableName);
  };

  const sendGenerationError = (id: string, error: string) =>
    sendResponse({ type: DataExplorerServerMessageType.Error, id, error });

  const generateSql = async (request: TGenerateSqlRequest) => {
    if (request.mode === DataExplorerSqlGenerationMode.Generate && !request.prompt) {
      sendGenerationError(request.id, "Describe the query you want.");
      return;
    }
    if (request.mode === DataExplorerSqlGenerationMode.Fix && !request.error) {
      sendGenerationError(request.id, "There's no query error to fix.");
      return;
    }
    const controller = new AbortController();
    sqlGenerations.set(request.id, controller);
    let isPastDeadline = false;
    const deadline = setTimeout(() => {
      isPastDeadline = true;
      controller.abort();
    }, SQL_GENERATION_DEADLINE_MS);
    try {
      const refusedBy = await untilAborted(reserveAiGeneration(), controller.signal);
      if (refusedBy) {
        sendGenerationError(
          request.id,
          refusedBy === AiGenerationLimit.Org
            ? "Your organization has made too many AI requests in the last minute. Wait a moment and try again."
            : "Too many AI requests in the last minute. Wait a moment and try again."
        );
        return;
      }
      let schemaContext: ReturnType<typeof buildSchemaContext> | null = null;
      let tableList: TTableRef[] = [];
      if (request.schema) {
        try {
          tableList = await untilAborted(getTableList(request.schema), controller.signal);
          const ranked = rankTables(tableList, {
            schema: request.schema,
            openTable: request.table
          });
          const columns = await untilAborted(
            fetchColumns(ranked.slice(0, DATA_EXPLORER_AI_CONTEXT_LIMITS.columnTables)),
            controller.signal
          );
          schemaContext = buildSchemaContext(ranked, columns, {
            isTableListTruncated: tableList.length >= DATA_EXPLORER_AI_CONTEXT_LIMITS.tableList
          });
        } catch (err) {
          if (!controller.signal.aborted) {
            logger.warn(err, `Failed to read ${dialectName} tables for AI context [sessionId=${sessionId}]`);
          }
        }
      }
      if (controller.signal.aborted) throw new Error("aborted");

      const answer = await generateStructuredOutput({
        system: DATA_EXPLORER_SQL_SYSTEM_PROMPT,
        prompt: buildDataExplorerSqlPrompt({ dialect: dialectName, request, schemaContext }),
        tool: DATA_EXPLORER_SQL_TOOL,
        lookups: [
          defineAiLookup({
            ...DATA_EXPLORER_COLUMNS_LOOKUP,
            run: async ({ tables }) => {
              const resolved = resolveLookupTables(tables, tableList);
              return formatLookupResult(resolved.tables, await fetchColumns(resolved.tables), resolved.notFound);
            }
          })
        ],
        signal: controller.signal
      });
      if (controller.signal.aborted) return;

      const sql = answer.sql ? stripSqlFence(answer.sql) : "";
      if (sql) {
        const explanation =
          request.mode === DataExplorerSqlGenerationMode.Fix ? answer.explanation?.trim() || undefined : undefined;
        sendResponse({ type: DataExplorerServerMessageType.GeneratedSql, id: request.id, sql, explanation });
      } else {
        sendGenerationError(request.id, answer.error || "The AI model didn't return any SQL. Rephrase and try again.");
      }
    } catch (err) {
      if (isPastDeadline) {
        sendGenerationError(
          request.id,
          `The AI model didn't answer within ${SQL_GENERATION_DEADLINE_MS / 1000} seconds. Try again.`
        );
        return;
      }
      if (controller.signal.aborted) return;
      if (err instanceof RuleViolationError || err instanceof BadRequestError) {
        sendGenerationError(request.id, err.message);
      } else {
        logger.error(err, `Failed to generate ${dialectName} SQL [sessionId=${sessionId}]`);
        sendGenerationError(request.id, "Couldn't generate SQL. Try again.");
      }
    } finally {
      clearTimeout(deadline);
      sqlGenerations.delete(request.id);
    }
  };

  return {
    generate: (request: TGenerateSqlRequest) => {
      if (!isAvailable) {
        sendGenerationError(request.id, "AI isn't available in this session.");
        return;
      }
      if (sqlGenerations.size > 0) {
        sendGenerationError(request.id, "Wait for the current AI request to finish, or stop it.");
        return;
      }
      void generateSql(request);
    },
    cancel: (id: string) => {
      sqlGenerations.get(id)?.abort();
      sqlGenerations.delete(id);
    },
    abortAll: () => {
      for (const generation of sqlGenerations.values()) generation.abort();
      sqlGenerations.clear();
    }
  };
};
