import crypto from "crypto";

import { BadRequestError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";
import { defineAiLookup } from "@app/services/ai/ai-structured-output-fns";
import { OrgAiAccess } from "@app/services/ai/ai-types";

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
  DataExplorerClientMessageSchema,
  DataExplorerClientMessageType,
  DataExplorerServerMessageType,
  DataExplorerSqlGenerationMode,
  type TConnectionController,
  type TDataExplorerServerMessage,
  type TGenerateSqlRequest,
  type TSchemaColumn,
  type TTableRef
} from "./pam-data-explorer-ws-types";
import { parseClientMessage } from "./pam-web-access-fns";
import {
  AiGenerationLimit,
  SessionEndReason,
  TerminalServerMessageType,
  TSessionContext,
  TSessionHandlerResult
} from "./pam-web-access-types";

const MAX_CONNECTIONS_PER_WS = 20;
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

export type OneShotOptions = {
  relayPort: number;
  username: string;
  database?: string;
  // A dialect the gateway serves over HTTP rather than a wire protocol reads its target from here
  connectionDetails: Record<string, unknown>;
  // The gateway caps the explorer's own metadata queries at the account's Max Rows Returned too
  maxRowsReturned?: number | null;
};

export type ControllerParams = OneShotOptions & {
  sessionId: string;
  connectionId: string;
  sendResponse: (msg: TDataExplorerServerMessage) => void;
  onUnexpectedTermination: (reason: string) => void;
};

export type TDataExplorerDialectConfig = {
  dialectName: string;
  createController: (params: ControllerParams) => Promise<TConnectionController>;
  fetchSchemas: (opts: OneShotOptions) => Promise<{ name: string }[]>;
  fetchTables: (opts: OneShotOptions, schema: string) => Promise<{ name: string; tableType: string }[]>;
  fetchTableList: (opts: OneShotOptions, schema: string, limit: number) => Promise<TTableRef[]>;
  fetchColumnsForTables: (opts: OneShotOptions, tables: TTableRef[], limit: number) => Promise<TSchemaColumn[]>;
  verifyReachability: (opts: OneShotOptions) => Promise<void>;
  extractErrorFields: (err: unknown) => { message?: string; detail?: string; hint?: string };
};

export const createDataExplorerSessionHandler = (config: TDataExplorerDialectConfig) => {
  const {
    dialectName,
    createController,
    fetchSchemas,
    fetchTables,
    fetchTableList,
    fetchColumnsForTables,
    verifyReachability,
    extractErrorFields
  } = config;

  return async (
    ctx: TSessionContext,
    params: { connectionDetails: Record<string, unknown>; credentials: Record<string, unknown> }
  ): Promise<TSessionHandlerResult> => {
    const {
      socket,
      relayPort,
      resourceName,
      sessionId,
      sendMessage,
      sendSessionEnd,
      onCleanup,
      maxRowsReturned,
      getAiAccess,
      reserveAiGeneration,
      generateStructuredOutput
    } = ctx;
    const connectionDetails = params.connectionDetails as { host: string; port: number; database?: string };
    const credentials = params.credentials as { username: string; password: string };

    const oneShotOpts: OneShotOptions = {
      relayPort,
      username: credentials.username,
      database: connectionDetails.database,
      connectionDetails: params.connectionDetails,
      maxRowsReturned
    };

    await verifyReachability(oneShotOpts);

    const aiQueryAssistAccess = await getAiAccess().catch((err) => {
      logger.warn(err, `Failed to read the org AI model [sessionId=${sessionId}]`);
      return OrgAiAccess.NoModel;
    });
    const aiQueryAssist = aiQueryAssistAccess === OrgAiAccess.Allowed;

    const dbLabel = connectionDetails.database ? ` (${connectionDetails.database})` : "";
    sendMessage({
      type: TerminalServerMessageType.Ready,
      data: `Connected to ${resourceName}${dbLabel} as ${credentials.username}\n\n`,
      aiQueryAssist,
      aiQueryAssistAccess
    });

    logger.info(`${dialectName} web access session established [sessionId=${sessionId}]`);

    const sendResponse = (msg: TDataExplorerServerMessage) => {
      try {
        if (socket.readyState === socket.OPEN) {
          socket.send(JSON.stringify(msg));
        }
      } catch (err) {
        logger.error(err, `Failed to send WebSocket message [sessionId=${sessionId}]`);
      }
    };

    const controllers = new Map<string, TConnectionController | null>();
    let metadataPromise: Promise<void> = Promise.resolve();

    const openTabConnection = async (requestId: string) => {
      if (controllers.size >= MAX_CONNECTIONS_PER_WS) {
        sendResponse({
          type: DataExplorerServerMessageType.ConnectionOpenFailed,
          id: requestId,
          error: `Maximum ${MAX_CONNECTIONS_PER_WS} connections per session reached`
        });
        return;
      }

      const connectionId = crypto.randomUUID();
      controllers.set(connectionId, null);
      try {
        const controller = await createController({
          ...oneShotOpts,
          sessionId,
          connectionId,
          sendResponse,
          onUnexpectedTermination: (reason) => {
            if (!controllers.has(connectionId)) return;
            controllers.delete(connectionId);
            sendResponse({
              type: DataExplorerServerMessageType.ConnectionClosed,
              connectionId,
              reason
            });
          }
        });
        if (!controllers.has(connectionId)) {
          controller.dispose();
          return;
        }
        controllers.set(connectionId, controller);
        sendResponse({
          type: DataExplorerServerMessageType.ConnectionOpened,
          id: requestId,
          connectionId,
          nativeConnectionId: controller.nativeConnectionId
        });
      } catch (err) {
        controllers.delete(connectionId);
        const msg = err instanceof Error ? err.message : "Failed to open connection";
        logger.error(err, `Failed to open ${dialectName} tab connection [sessionId=${sessionId}]`);
        sendResponse({
          type: DataExplorerServerMessageType.ConnectionOpenFailed,
          id: requestId,
          error: msg
        });
      }
    };

    const queueMetadata = <T>(
      requestId: string,
      fetcher: () => Promise<T>,
      onSuccess: (rows: T) => TDataExplorerServerMessage,
      fallbackError: string
    ) => {
      metadataPromise = metadataPromise
        .then(async () => {
          try {
            const rows = await fetcher();
            sendResponse(onSuccess(rows));
          } catch (err) {
            const { message: errMsg, detail, hint } = extractErrorFields(err);
            sendResponse({
              type: DataExplorerServerMessageType.Error,
              id: requestId,
              error: errMsg ?? fallbackError,
              detail,
              hint
            });
          }
        })
        .catch(() => {});
    };

    const sqlGenerations = new Map<string, AbortController>();
    const tableListCache = new Map<string, { fetchedAt: number; tables: Promise<TTableRef[]> }>();

    const getTableList = (schema: string) => {
      const now = Date.now();
      for (const [key, entry] of tableListCache) {
        if (now - entry.fetchedAt >= TABLE_LIST_CACHE_MS) tableListCache.delete(key);
      }
      const cached = tableListCache.get(schema);
      if (cached) return cached.tables;
      const tables = fetchTableList(oneShotOpts, schema, DATA_EXPLORER_AI_CONTEXT_LIMITS.tableList);
      tableListCache.set(schema, { fetchedAt: Date.now(), tables });
      tables.catch(() => tableListCache.delete(schema));
      return tables;
    };

    const fetchColumns = async (tables: TTableRef[]) => {
      if (!tables.length) return [];
      const columns = await fetchColumnsForTables(oneShotOpts, tables, DATA_EXPLORER_AI_CONTEXT_LIMITS.columns);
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
      const refusedBy = await reserveAiGeneration();
      if (refusedBy) {
        sqlGenerations.delete(request.id);
        if (!controller.signal.aborted) {
          sendGenerationError(
            request.id,
            refusedBy === AiGenerationLimit.Org
              ? "Your organization has made too many AI requests in the last minute. Wait a moment and try again."
              : "Too many AI requests in the last minute. Wait a moment and try again."
          );
        }
        return;
      }
      let isPastDeadline = false;
      const deadline = setTimeout(() => {
        isPastDeadline = true;
        controller.abort();
      }, SQL_GENERATION_DEADLINE_MS);
      try {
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
          sendGenerationError(
            request.id,
            answer.error || "The AI model didn't return any SQL. Rephrase and try again."
          );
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
        if (err instanceof BadRequestError) {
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

    socket.on("message", (rawData: Buffer | ArrayBuffer | Buffer[]) => {
      const message = parseClientMessage(rawData, DataExplorerClientMessageSchema);
      if (!message) return;

      switch (message.type) {
        case DataExplorerClientMessageType.Control: {
          if (message.data === "quit") {
            sendSessionEnd(SessionEndReason.UserQuit);
            onCleanup();
            socket.close();
          }
          break;
        }

        case DataExplorerClientMessageType.OpenConnection: {
          void openTabConnection(message.id);
          break;
        }

        case DataExplorerClientMessageType.CloseConnection: {
          const controller = controllers.get(message.connectionId);
          if (!controller) return;
          controllers.delete(message.connectionId);
          controller.dispose();
          break;
        }

        case DataExplorerClientMessageType.Cancel: {
          const controller = controllers.get(message.connectionId);
          if (!controller || controller.isDisposing()) {
            logger.debug(
              `Cancel on missing/disposing connection [sessionId=${sessionId}] [connectionId=${message.connectionId}]`
            );
            return;
          }
          controller.handleMessage(message);
          break;
        }

        case DataExplorerClientMessageType.GetSchemas: {
          queueMetadata(
            message.id,
            () => fetchSchemas(oneShotOpts),
            (rows) => ({ type: DataExplorerServerMessageType.Schemas, id: message.id, data: rows }),
            "Failed to fetch schemas"
          );
          break;
        }

        case DataExplorerClientMessageType.GetTables: {
          queueMetadata(
            message.id,
            () => fetchTables(oneShotOpts, message.schema),
            (rows) => ({ type: DataExplorerServerMessageType.Tables, id: message.id, data: rows }),
            "Failed to fetch tables"
          );
          break;
        }

        case DataExplorerClientMessageType.GetTableDetail:
        case DataExplorerClientMessageType.Query: {
          const controller = controllers.get(message.connectionId);
          if (!controller || controller.isDisposing()) {
            sendResponse({
              type: DataExplorerServerMessageType.Error,
              id: message.id,
              connectionId: message.connectionId,
              error: "Connection not found"
            });
            return;
          }
          controller.handleMessage(message);
          break;
        }

        case DataExplorerClientMessageType.Activity: {
          break;
        }

        case DataExplorerClientMessageType.GenerateSql: {
          if (!aiQueryAssist) {
            sendGenerationError(message.id, "AI isn't available in this session.");
            return;
          }
          if (sqlGenerations.size > 0) {
            sendGenerationError(message.id, "Wait for the current AI request to finish, or stop it.");
            return;
          }
          void generateSql(message);
          break;
        }

        case DataExplorerClientMessageType.CancelGenerateSql: {
          sqlGenerations.get(message.id)?.abort();
          sqlGenerations.delete(message.id);
          break;
        }

        default:
          break;
      }
    });

    return {
      cleanup: async () => {
        for (const generation of sqlGenerations.values()) generation.abort();
        sqlGenerations.clear();
        const snapshot = Array.from(controllers.values());
        controllers.clear();
        for (const controller of snapshot) {
          if (controller) {
            try {
              controller.dispose();
            } catch (err) {
              logger.debug(err, `Error disposing ${dialectName} controller [sessionId=${sessionId}]`);
            }
          }
        }
      }
    };
  };
};
