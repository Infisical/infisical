// WebSocket message types for the Data Explorer

export type DataExplorerClientMessage =
  // Metadata (no connectionId) -- served by short-lived BE database connections
  | { type: "get-schemas"; id: string }
  | { type: "get-tables"; id: string; schema: string }
  // Tab-scoped — routed to a specific BE controller
  | { type: "get-table-detail"; id: string; connectionId: string; schema: string; table: string }
  | { type: "query"; id: string; connectionId: string; sql: string }
  // Cancel is fire-and-forget; gains connectionId for routing but not id
  | { type: "cancel"; connectionId: string }
  // Lifecycle
  | { type: "open-connection"; id: string }
  | { type: "close-connection"; connectionId: string }
  // Keepalive sent while the browser tab is visible; resets the BE idle timer
  | { type: "activity" }
  | ({ type: "generate-sql"; id: string } & GenerateSqlRequest)
  | { type: "cancel-generate-sql"; id: string };

export enum SqlGenerationMode {
  Generate = "generate",
  Fix = "fix"
}

export const AI_PROMPT_MAX_LENGTH = 2000;
export const AI_ERROR_MAX_LENGTH = 4000;

export type GenerateSqlRequest = {
  mode: SqlGenerationMode;
  prompt: string;
  schema?: string;
  table?: string;
  editorText: string;
  selection?: string;
  error?: { message: string };
};

const AI_EDITOR_MAX_LENGTH = 50 * 1024;
// The server closes the socket on any message over 64 KB
const AI_REQUEST_MAX_BYTES = 60 * 1024;

export enum AiQueryAssistAccess {
  Allowed = "allowed",
  NoModel = "no-model",
  NoAccess = "no-access"
}

export const AI_REQUEST_TOO_LARGE_MESSAGE =
  "This SQL is too long to send to the AI. Select the query you want and try again.";

const isAiRequestTooLarge = (request: GenerateSqlRequest) =>
  request.editorText.length > AI_EDITOR_MAX_LENGTH ||
  (request.selection?.length ?? 0) > AI_EDITOR_MAX_LENGTH ||
  new TextEncoder().encode(JSON.stringify(request)).length > AI_REQUEST_MAX_BYTES;

export const fitAiRequest = (request: GenerateSqlRequest): GenerateSqlRequest | null => {
  if (!isAiRequestTooLarge(request)) return request;
  if (!request.selection) return null;
  const selectionOnly = { ...request, editorText: "" };
  return isAiRequestTooLarge(selectionOnly) ? null : selectionOnly;
};

export const aiEditorPayload = (mode: SqlGenerationMode, editorText: string, selection: string) => {
  if (!selection) return { editorText };
  if (selection !== editorText) return { editorText, selection };
  return mode === SqlGenerationMode.Fix ? { editorText } : { editorText: "", selection };
};

export type DataExplorerServerMessage =
  | { type: "schemas"; id: string; data: SchemaInfo[] }
  | { type: "tables"; id: string; data: TableInfo[] }
  | {
      type: "table-detail";
      id: string;
      connectionId: string;
      transactionOpen: boolean;
      data: TableDetail;
    }
  | {
      type: "query-result";
      id: string;
      connectionId: string;
      rows: Record<string, unknown>[];
      fields: FieldInfo[];
      rowCount: number | null;
      isTruncated: boolean;
      transactionOpen: boolean;
      command: string;
      executionTimeMs: number;
      messages?: string[];
    }
  | {
      type: "error";
      id: string;
      connectionId?: string;
      transactionOpen?: boolean;
      error: string;
      detail?: string;
      hint?: string;
      messages?: string[];
    }
  | {
      type: "connection-opened";
      id: string;
      connectionId: string;
      nativeConnectionId: number | null;
    }
  | { type: "connection-open-failed"; id: string; error: string }
  | { type: "connection-closed"; connectionId: string; reason: string }
  | { type: "generated-sql"; id: string; sql: string; explanation?: string }
  | { type: "ready"; aiQueryAssist?: boolean; aiQueryAssistAccess?: AiQueryAssistAccess }
  | { type: "session_end"; reason: string };

export type SchemaInfo = {
  name: string;
};

export type TableInfo = {
  name: string;
  tableType: string;
};

export type ColumnInfo = {
  name: string;
  type: string;
  nullable: boolean;
  identityGeneration: string | null;
};

export type ForeignKeyInfo = {
  constraintName: string;
  columns: string[];
  targetSchema: string;
  targetTable: string;
  targetColumns: string[];
};

export type TableDetail = {
  columns: ColumnInfo[];
  primaryKeys: string[];
  foreignKeys: ForeignKeyInfo[];
};

export type FieldInfo = {
  name: string;
};
