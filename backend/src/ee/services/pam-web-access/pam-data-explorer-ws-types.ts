import { z } from "zod";

export enum DataExplorerClientMessageType {
  Control = "control",
  GetSchemas = "get-schemas",
  GetTables = "get-tables",
  GetTableDetail = "get-table-detail",
  Query = "query",
  Cancel = "cancel",
  OpenConnection = "open-connection",
  CloseConnection = "close-connection",
  Activity = "activity",
  GenerateSql = "generate-sql",
  CancelGenerateSql = "cancel-generate-sql"
}

export enum DataExplorerSqlGenerationMode {
  Generate = "generate",
  Fix = "fix"
}

export const DATA_EXPLORER_AI_LIMITS = {
  promptMaxLength: 2000,
  errorMaxLength: 4000
};

export enum DataExplorerServerMessageType {
  Schemas = "schemas",
  Tables = "tables",
  TableDetail = "table-detail",
  QueryResult = "query-result",
  Error = "error",
  ConnectionOpened = "connection-opened",
  ConnectionOpenFailed = "connection-open-failed",
  ConnectionClosed = "connection-closed",
  GeneratedSql = "generated-sql"
}

const CorrelatedBaseSchema = z.object({ id: z.string().uuid() });
const TabScopedBaseSchema = CorrelatedBaseSchema.extend({ connectionId: z.string().uuid() });

const ControlSchema = z.object({ type: z.literal(DataExplorerClientMessageType.Control), data: z.string() });

const GetSchemasRequestSchema = CorrelatedBaseSchema.extend({
  type: z.literal(DataExplorerClientMessageType.GetSchemas)
});

const GetTablesRequestSchema = CorrelatedBaseSchema.extend({
  type: z.literal(DataExplorerClientMessageType.GetTables),
  schema: z.string()
});

const GetTableDetailRequestSchema = TabScopedBaseSchema.extend({
  type: z.literal(DataExplorerClientMessageType.GetTableDetail),
  schema: z.string(),
  table: z.string()
});

const QueryRequestSchema = TabScopedBaseSchema.extend({
  type: z.literal(DataExplorerClientMessageType.Query),
  sql: z.string().max(50 * 1024)
});

const CancelSchema = z.object({
  type: z.literal(DataExplorerClientMessageType.Cancel),
  connectionId: z.string().uuid()
});

const OpenConnectionSchema = CorrelatedBaseSchema.extend({
  type: z.literal(DataExplorerClientMessageType.OpenConnection)
});

const CloseConnectionSchema = z.object({
  type: z.literal(DataExplorerClientMessageType.CloseConnection),
  connectionId: z.string().uuid()
});

const ActivitySchema = z.object({
  type: z.literal(DataExplorerClientMessageType.Activity)
});

const GenerateSqlRequestSchema = CorrelatedBaseSchema.extend({
  type: z.literal(DataExplorerClientMessageType.GenerateSql),
  mode: z.nativeEnum(DataExplorerSqlGenerationMode),
  prompt: z.string().trim().max(DATA_EXPLORER_AI_LIMITS.promptMaxLength),
  schema: z.string().max(255).optional(),
  table: z.string().max(255).optional(),
  editorText: z.string().max(50 * 1024),
  selection: z
    .string()
    .max(50 * 1024)
    .optional(),
  error: z
    .object({
      message: z.string().max(DATA_EXPLORER_AI_LIMITS.errorMaxLength),
      detail: z.string().max(DATA_EXPLORER_AI_LIMITS.errorMaxLength).optional(),
      hint: z.string().max(DATA_EXPLORER_AI_LIMITS.errorMaxLength).optional()
    })
    .optional()
});

const CancelGenerateSqlSchema = CorrelatedBaseSchema.extend({
  type: z.literal(DataExplorerClientMessageType.CancelGenerateSql)
});

export const DataExplorerClientMessageSchema = z.discriminatedUnion("type", [
  ControlSchema,
  GetSchemasRequestSchema,
  GetTablesRequestSchema,
  GetTableDetailRequestSchema,
  QueryRequestSchema,
  CancelSchema,
  OpenConnectionSchema,
  CloseConnectionSchema,
  ActivitySchema,
  GenerateSqlRequestSchema,
  CancelGenerateSqlSchema
]);

export type TGenerateSqlRequest = z.infer<typeof GenerateSqlRequestSchema>;

export type TTableRef = { schemaName: string; tableName: string };

export type TSchemaColumn = { schemaName: string; tableName: string; name: string; type: string };

export type TDataExplorerClientMessage = z.infer<typeof DataExplorerClientMessageSchema>;

export const SchemasResponseSchema = CorrelatedBaseSchema.extend({
  type: z.literal(DataExplorerServerMessageType.Schemas),
  data: z.array(z.object({ name: z.string() }))
});

export const TablesResponseSchema = CorrelatedBaseSchema.extend({
  type: z.literal(DataExplorerServerMessageType.Tables),
  data: z.array(z.object({ name: z.string(), tableType: z.string() }))
});

export const TableDetailResponseSchema = TabScopedBaseSchema.extend({
  type: z.literal(DataExplorerServerMessageType.TableDetail),
  transactionOpen: z.boolean(),
  data: z.object({
    columns: z.array(
      z.object({
        name: z.string(),
        type: z.string(),
        nullable: z.boolean(),
        identityGeneration: z.string().nullable()
      })
    ),
    primaryKeys: z.array(z.string()),
    foreignKeys: z.array(
      z.object({
        constraintName: z.string(),
        columns: z.array(z.string()),
        targetSchema: z.string(),
        targetTable: z.string(),
        targetColumns: z.array(z.string())
      })
    )
  })
});

export const QueryResultResponseSchema = TabScopedBaseSchema.extend({
  type: z.literal(DataExplorerServerMessageType.QueryResult),
  rows: z.array(z.record(z.string(), z.unknown())),
  fields: z.array(z.object({ name: z.string() })),
  rowCount: z.number().nullable(),
  isTruncated: z.boolean(),
  transactionOpen: z.boolean(),
  command: z.string(),
  executionTimeMs: z.number(),
  // Server notices shown under the results, such as PRINT output or why a script stopped early
  messages: z.array(z.string()).optional()
});

export const ErrorResponseSchema = CorrelatedBaseSchema.extend({
  type: z.literal(DataExplorerServerMessageType.Error),
  connectionId: z.string().uuid().optional(),
  transactionOpen: z.boolean().optional(),
  error: z.string(),
  detail: z.string().optional(),
  hint: z.string().optional(),
  messages: z.array(z.string()).optional()
});

export const ConnectionOpenedResponseSchema = CorrelatedBaseSchema.extend({
  type: z.literal(DataExplorerServerMessageType.ConnectionOpened),
  connectionId: z.string().uuid(),
  nativeConnectionId: z.number().nullable()
});

export const ConnectionOpenFailedResponseSchema = CorrelatedBaseSchema.extend({
  type: z.literal(DataExplorerServerMessageType.ConnectionOpenFailed),
  error: z.string()
});

export const ConnectionClosedResponseSchema = z.object({
  type: z.literal(DataExplorerServerMessageType.ConnectionClosed),
  connectionId: z.string().uuid(),
  reason: z.string()
});

export const GeneratedSqlResponseSchema = CorrelatedBaseSchema.extend({
  type: z.literal(DataExplorerServerMessageType.GeneratedSql),
  sql: z.string(),
  explanation: z.string().optional()
});

export type TDataExplorerServerMessage = z.infer<
  | typeof SchemasResponseSchema
  | typeof TablesResponseSchema
  | typeof TableDetailResponseSchema
  | typeof QueryResultResponseSchema
  | typeof ErrorResponseSchema
  | typeof ConnectionOpenedResponseSchema
  | typeof ConnectionOpenFailedResponseSchema
  | typeof ConnectionClosedResponseSchema
  | typeof GeneratedSqlResponseSchema
>;

export type TTabScopedMessage = Extract<
  TDataExplorerClientMessage,
  {
    type:
      | DataExplorerClientMessageType.GetTableDetail
      | DataExplorerClientMessageType.Query
      | DataExplorerClientMessageType.Cancel;
  }
>;

export type TConnectionController = {
  connectionId: string;
  nativeConnectionId: number | null;
  handleMessage: (msg: TTabScopedMessage) => void;
  dispose: () => void;
  isDisposing: () => boolean;
};
