import { randomUUID } from "node:crypto";

import { TResolvedService } from "../../../agent-vault-proxy/agent-vault-proxy-types";
import { jsonString, rawObjectMembers } from "../../jsonrpc";
import { MCP_LIMITS } from "../../protection";
import { MCP_TEXT } from "../../texts";
import { TMcpTool } from "../../tool-schema-fns";
import { TPostgresRows } from "./postgres-run";

// The one tool each PostgreSQL or CockroachDB service gets.
export const POSTGRES_QUERY_TOOL = "query";

const MAX_DESCRIPTION_BYTES = 2 * 1024;
// What a session log row keeps of the statement (the CLI's nativeLogInputCap), counted as the JSON it is written as, so
// a statement of quotes or control characters can't push the row past the buffer's row cap and get it dropped.
export const POSTGRES_LOGGED_STATEMENT_BYTES = 8 * 1024;
const MAX_LOGGED_ERROR_BYTES = 512;

type TDatabaseService = Pick<TResolvedService, "name" | "type" | "native" | "description">;

const capBytes = (text: string, maxBytes: number) => {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return text;
  let end = maxBytes;
  // eslint-disable-next-line no-bitwise
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1;
  return bytes.subarray(0, end).toString("utf8");
};

/**
 * The tool as tools/list offers it, built from the service alone: listing never connects to the database. Shaped like a
 * server's tool, so the listing prefixes and counts it with the rest.
 */
export const describePostgresTool = (svc: TDatabaseService): TMcpTool => {
  const adminDescription = svc.description?.trim() ? capBytes(svc.description.trim(), MAX_DESCRIPTION_BYTES) : "";
  const description = [MCP_TEXT.databaseToolDescription(svc), adminDescription].filter(Boolean).join("\n\n");
  const members = new Map<string, string>([
    ["name", JSON.stringify(POSTGRES_QUERY_TOOL)],
    ["title", JSON.stringify(MCP_TEXT.databaseToolTitle(svc))],
    ["description", JSON.stringify(description)],
    [
      "inputSchema",
      JSON.stringify({
        type: "object",
        properties: {
          sql: { type: "string", description: MCP_TEXT.databaseSqlDescription, maxLength: MCP_LIMITS.dbMaxSqlBytes }
        },
        required: ["sql"],
        additionalProperties: false
      })
    ],
    [
      "annotations",
      JSON.stringify({ readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false })
    ]
  ]);
  return { name: POSTGRES_QUERY_TOOL, members, headers: [] };
};

// The statement from the call's arguments, or the text to answer with.
export const parsePostgresArguments = (rawArguments: string | undefined): { sql: string } | { refusal: string } => {
  const tooLarge = { refusal: MCP_TEXT.databaseSqlTooLarge };
  const raw = rawArguments ? rawObjectMembers(rawArguments)?.get("sql") : undefined;
  if (raw === undefined) return { refusal: MCP_TEXT.databaseSqlNeeded };
  // Escapes take at most six bytes per character, so a longer member can't fit once decoded.
  if (raw.length > MCP_LIMITS.dbMaxSqlBytes * 6 + 2) return tooLarge;
  const sql = jsonString(raw);
  if (sql === null || !sql.trim()) return { refusal: MCP_TEXT.databaseSqlNeeded };
  if (Buffer.byteLength(sql, "utf8") > MCP_LIMITS.dbMaxSqlBytes) return tooLarge;
  return { sql };
};

// The statement as a session log row keeps it: at most POSTGRES_LOGGED_STATEMENT_BYTES once written as JSON.
export const loggedStatement = (sql: string) => {
  if (Buffer.byteLength(JSON.stringify(sql), "utf8") - 2 <= POSTGRES_LOGGED_STATEMENT_BYTES) {
    return { statement: sql, truncated: false };
  }
  let bytes = 0;
  let end = 0;
  for (const char of sql) {
    const width = Buffer.byteLength(JSON.stringify(char), "utf8") - 2;
    if (bytes + width > POSTGRES_LOGGED_STATEMENT_BYTES) {
      return { statement: sql.slice(0, end), truncated: true };
    }
    bytes += width;
    end += char.length;
  }
  return { statement: sql, truncated: false };
};

// What the session log says came back: the command tag and counts, never a row.
export const rowsLogSummary = (result: TPostgresRows) => {
  const parts: string[] = [];
  if (result.command) parts.push(result.rowCount === null ? result.command : `${result.command} ${result.rowCount}`);
  parts.push(`${result.rows.length} ${result.rows.length === 1 ? "row" : "rows"} returned`);
  if (result.truncated) parts.push("truncated");
  return parts.join(", ");
};

export const errorLogSummary = (message: string, code: string) =>
  `ERROR ${code}: ${capBytes(message, MAX_LOGGED_ERROR_BYTES)}`;

/**
 * The tool result for rows: structuredContent for clients that read it, and the same JSON as text inside a boundary no
 * value can guess, after a line telling the model it is data, laid out as the CLI lays it out. The reply cap
 * (readCursorRows) counts both copies, the text one as escaped inside the text string.
 */
export const postgresRowsResult = (result: TPostgresRows) => {
  const data = {
    columns: result.columns,
    rows: result.rows,
    rowCount: result.rowCount,
    truncated: result.truncated,
    command: result.command
  };
  const json = JSON.stringify(data);
  const boundary = `untrusted-data-${randomUUID()}`;
  const text = [
    MCP_TEXT.databaseResultIsData,
    ...(result.truncated ? [MCP_TEXT.databaseResultCut] : []),
    `<${boundary}>`,
    json,
    `</${boundary}>`
  ].join("\n");
  return `{"content":[{"type":"text","text":${JSON.stringify(text)}}],"structuredContent":${json}}`;
};
