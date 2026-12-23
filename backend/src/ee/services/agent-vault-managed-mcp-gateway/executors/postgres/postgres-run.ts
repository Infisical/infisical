import pg from "pg";
import Cursor from "pg-cursor";

import { TResolvedNativeTarget } from "../../../agent-vault-proxy/agent-vault-proxy-types";
import { BudgetedSocket } from "./postgres-budgeted-socket";
import { GuardedPostgresClient, postgresSslConfig, sendPostgresCancel, TPostgresAddress } from "./postgres-connect";

export const POSTGRES_CELL_TRUNCATED_MARKER = "...[truncated]";
const MAX_COMMAND_LENGTH = 64;
// What the reply adds around the columns and rows in both of its copies: the tool result's members, the lines above the
// data, the boundary tags, and the result's own keys, command and counts.
const REPLY_OVERHEAD_BYTES = 1024;
// Received bytes kept free after the last batch for the database's answer to the close: its tag, ReadyForQuery or an
// error.
const SOCKET_RESERVE_BYTES = 16 * 1024;

export type TPostgresRunLimits = Record<
  | "dbSocketBudgetBytes"
  | "dbConnectTimeoutMs"
  | "dbMaxRows"
  | "dbMaxReplyBytes"
  | "dbMaxCellBytes"
  | "dbFirstBatchRows"
  | "dbMaxBatchRows",
  number
>;

export type TPostgresTarget = TPostgresAddress & {
  port: number;
  database: string;
  user: string;
  password: string;
  tls: TResolvedNativeTarget["tls"];
};

export type TPostgresRows = {
  columns: string[];
  rows: (string | null)[][];
  // From the database's CommandComplete: null and "" when the gateway stopped reading before the statement finished.
  rowCount: number | null;
  command: string;
  truncated: boolean;
};

// Why the connection ended before the database confirmed the statement.
export type TPostgresCut = "budget" | "copy" | "protocol" | "lost";

export type TPostgresRunOutcome = { loggedIn: boolean } & (
  | { kind: "rows"; result: TPostgresRows }
  | { kind: "sql-error"; message: string; code: string }
  | { kind: "login-rejected" }
  | { kind: "connect-failed"; errorClass: string }
  | { kind: "cut"; cut: TPostgresCut }
  // The signal ended the call; `sent` says whether the statement may have reached the database.
  | { kind: "aborted"; sent: boolean }
);

// Every value as the text Postgres sent, so nothing is parsed into a Date, a JSON tree or a Buffer: pg-cursor reads
// the type parsers from its own config and never from the client's.
const RAW_TEXT_TYPES = {
  getTypeParser: (oid: number) => {
    if (oid === 16) {
      return (value: string | Buffer) =>
        (typeof value === "string" ? value : value.toString("utf8")) === "t" ? "true" : "false";
    }
    return (value: string | Buffer) => (typeof value === "string" ? value : value.toString("hex"));
  }
};

// SQLSTATE classes 28 (invalid authorization) is the server refusing the credential.
const LOGIN_REJECTED_CODES = new Set(["28000", "28P01"]);

/** pg-cursor reading text rows as arrays, which refuses COPY by closing the connection: it has no COPY handlers. */
class GuardedCursor extends Cursor<(string | null)[]> {
  private errorAfterDone: Error | null = null;

  private failClose: ((error: Error) => void) | null = null;

  constructor(
    text: string,
    private readonly onCopy: () => void
  ) {
    super(text, null, { rowMode: "array", types: RAW_TEXT_TYPES });
  }

  handleCopyInResponse() {
    this.onCopy();
  }

  handleCopyData() {
    this.onCopy();
  }

  // pg-cursor ignores an error once it has sent Close and Sync, and pg then hands the ReadyForQuery after it to no one.
  // A commit the database refuses at Sync (a serialization failure, a deferred constraint) would otherwise read as
  // success after the row cap, or leave a read waiting until the deadline.
  handleError(error: Error) {
    if (this.state !== "done") {
      super.handleError(error);
      return;
    }
    this.errorAfterDone ??= error;
    // eslint-disable-next-line no-underscore-dangle
    const pending = this._cb;
    // eslint-disable-next-line no-underscore-dangle
    this._cb = null;
    pending?.(error);
    this.failClose?.(error);
  }

  /** Closes the portal and resolves once the database answered, or rejects with the error it answered with. */
  async closeConfirmed() {
    await new Promise<void>((resolve, reject) => {
      this.failClose = reject;
      this.close().then(resolve, reject);
    });
    if (this.errorAfterDone) throw this.errorAfterDone;
  }
}

export const capPostgresText = (value: string, maxBytes: number) => {
  // Fast path: no string this short in UTF-16 units can pass the byte cap.
  if (value.length * 3 <= maxBytes) return { value, cut: false };
  const bytes = Buffer.from(value, "utf8");
  if (bytes.length <= maxBytes) return { value, cut: false };
  let end = maxBytes;
  // eslint-disable-next-line no-bitwise
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1;
  return { value: `${bytes.subarray(0, end).toString("utf8")}${POSTGRES_CELL_TRUNCATED_MARKER}`, cut: true };
};

const isDatabaseError = (error: unknown): error is pg.DatabaseError =>
  error instanceof pg.DatabaseError && typeof error.code === "string" && error.code.length === 5;

const connectErrorClass = (error: unknown) => {
  const { name, code, message } = (error ?? {}) as { name?: string; code?: string; message?: string };
  if (typeof code === "string" && code.startsWith("ERR_TLS")) return "tls";
  if (message === "timeout expired") return "timeout";
  if (code === "ECONNREFUSED") return "refused";
  if (message?.includes("does not support SSL")) return "no-tls";
  if (name === "PostgresBudgetExceededError") return "budget";
  return "connection";
};

// What a value adds to the reply, which carries it twice: as structuredContent, and in the text block, where its JSON
// is escaped again as part of a string. The second copy's quotes stand in for the comma each copy adds.
const replyBytes = (value: unknown) => {
  const json = JSON.stringify(value);
  return Buffer.byteLength(json) + Buffer.byteLength(JSON.stringify(json));
};

// A DataRow's size on the wire: its type, length and value count, then each value's length and bytes.
const dataRowBytes = (row: (string | null)[]) =>
  row.reduce((sum, cell) => sum + 4 + (cell === null ? 0 : Buffer.byteLength(String(cell))), 7);

/**
 * Reads up to the row and reply caps, one row first and then in batches that grow toward the most, as PAM's data
 * explorer does. Rows past a cap still cross the network until the batch ends, so they are emptied as they arrive, and
 * each batch is sized to what the socket budget has left for rows as wide as the widest so far, so wide rows end the
 * read as truncated rather than tripping the budget. Only one row larger than the budget has left still trips it.
 */
const readCursorRows = async (cursor: GuardedCursor, limits: TPostgresRunLimits, received: () => number) => {
  const rows: (string | null)[][] = [];
  let sent = 0;
  let dropped = false;
  let cellsCut = false;
  let widestRow = 0;
  let header: { columns: string[]; replyLeft: number } | null = null;

  // The column names count against the reply even with no rows. Names that don't all fit are cut to those that do, and
  // then no row is kept, since its values would no longer line up with them.
  const fitHeader = () => {
    if (header) return header;
    let replyLeft = limits.dbMaxReplyBytes - REPLY_OVERHEAD_BYTES;
    const columns: string[] = [];
    // eslint-disable-next-line no-underscore-dangle
    for (const field of cursor._result.fields) {
      const name = capPostgresText(String(field.name), limits.dbMaxCellBytes).value;
      const size = replyBytes(name);
      if (size > replyLeft) {
        dropped = true;
        break;
      }
      replyLeft -= size;
      columns.push(name);
    }
    header = { columns, replyLeft };
    return header;
  };

  cursor.on("row", (row) => {
    sent += 1;
    const fitted = fitHeader();
    if (dropped || rows.length >= limits.dbMaxRows) {
      dropped = true;
      // eslint-disable-next-line no-param-reassign
      row.length = 0;
      return;
    }
    widestRow = Math.max(widestRow, dataRowBytes(row));
    for (let i = 0; i < row.length; i += 1) {
      const cell = row[i];
      if (cell !== null) {
        const capped = capPostgresText(String(cell), limits.dbMaxCellBytes);
        // eslint-disable-next-line no-param-reassign
        row[i] = capped.value;
        if (capped.cut) cellsCut = true;
      }
    }
    const size = replyBytes(row);
    if (size > fitted.replyLeft) {
      dropped = true;
      // eslint-disable-next-line no-param-reassign
      row.length = 0;
      return;
    }
    fitted.replyLeft -= size;
    rows.push(row);
  });

  let batchSize = 1;
  let growth = limits.dbFirstBatchRows;
  for (;;) {
    const before = received();
    // eslint-disable-next-line no-await-in-loop
    const batch = await cursor.read(batchSize);
    if (dropped || batch.length < batchSize) break;
    // The socket's own count also covers what the rows alone don't: TLS framing and notices.
    const widest = Math.max(widestRow, (received() - before) / batch.length);
    const fits = Math.floor((limits.dbSocketBudgetBytes - SOCKET_RESERVE_BYTES - received()) / widest);
    if (fits < 1) {
      dropped = true;
      break;
    }
    batchSize = Math.min(growth, fits, limits.dbMaxBatchRows, limits.dbMaxRows + 1 - rows.length);
    growth = Math.min(growth * 2, limits.dbMaxBatchRows);
  }
  const { columns } = fitHeader();
  return { rows, sent, truncated: dropped || cellsCut, columns };
};

/**
 * Runs one statement on its own connection and reports a result only once the database confirmed it: rows only
 * after the cursor's Close and Sync are answered with ReadyForQuery and no error came before it, which is when an
 * implicit transaction has committed. An error there (the commit refused) is the statement's SQL error. Anything
 * that cuts the connection before then is reported as a cut, since a write may or may not have been applied. Settles
 * when the signal aborts whatever pg is still waiting on (a promise pg-cursor never settles once the socket is gone),
 * sending the database a cancel request for a statement it may still be running.
 */
export const runPostgresQuery = async (
  target: TPostgresTarget,
  sql: string,
  { signal, limits, onLoggedIn }: { signal: AbortSignal; limits: TPostgresRunLimits; onLoggedIn?: () => void }
): Promise<TPostgresRunOutcome> => {
  const state = {
    socket: null as BudgetedSocket | null,
    client: null as GuardedPostgresClient | null,
    cut: null as TPostgresCut | null,
    loggedIn: false,
    sent: false,
    settled: false
  };
  const kill = (reason: TPostgresCut) => {
    state.cut ??= reason;
    state.socket?.destroy();
    state.client?.destroyStream();
  };

  const client = new GuardedPostgresClient(
    {
      host: target.connectHost,
      port: target.port,
      user: target.user,
      database: target.database,
      // A function, so pg never falls back to PGPASSWORD or ~/.pgpass, even for an empty password.
      password: () => target.password,
      ssl: postgresSslConfig(target.tls, target.hostname),
      connectionTimeoutMillis: limits.dbConnectTimeoutMs,
      keepAlive: false,
      stream: () => {
        state.socket = new BudgetedSocket(limits.dbSocketBudgetBytes, () => {
          state.cut ??= "budget";
        });
        return state.socket;
      }
    },
    () => kill("protocol")
  );
  state.client = client;
  // Without a listener, an error pg emits after connecting would be thrown from the socket's handler. Every failure is
  // read from the promises below instead.
  client.on("error", () => undefined);

  let onAbort: (() => void) | null = null;
  const aborted = new Promise<"aborted">((resolve) => {
    if (signal.aborted) {
      resolve("aborted");
      return;
    }
    onAbort = () => resolve("aborted");
    signal.addEventListener("abort", onAbort, { once: true });
  });
  const ended = new Promise<"ended">((resolve) => {
    client.once("end", () => resolve("ended"));
  });

  const work = async (): Promise<TPostgresRows> => {
    await client.connect();
    state.loggedIn = true;
    if (!state.settled) onLoggedIn?.();
    const cursor = client.query(new GuardedCursor(sql, () => kill("copy")));
    state.sent = true;
    const read = await readCursorRows(cursor, limits, () => state.socket?.received ?? 0);
    await cursor.closeConfirmed();
    // eslint-disable-next-line no-underscore-dangle
    const { command, rowCount, fields } = cursor._result;
    let count: number | null = null;
    // A portal read in several batches is tagged with the last batch's rows only, so a statement that returns rows is
    // counted by every row it sent, which the tag says it finished sending.
    if (typeof rowCount === "number") count = fields.length > 0 ? read.sent : rowCount;
    return {
      columns: read.columns,
      rows: read.rows,
      rowCount: count,
      command: command ? command.slice(0, MAX_COMMAND_LENGTH) : "",
      truncated: read.truncated
    };
  };

  const settled = await Promise.race([
    work().then(
      (result) => ({ result }),
      (error: unknown) => ({ error })
    ),
    aborted,
    ended
  ]);
  state.settled = true;
  if (onAbort) signal.removeEventListener("abort", onAbort);
  const { loggedIn, sent, cut } = state;

  if (typeof settled === "object" && "result" in settled) {
    // Terminate, then make sure the socket goes even if the server never closes its side.
    void client.end().catch(() => undefined);
    const { socket } = state;
    setTimeout(() => socket?.destroy(), 1_000).unref();
    return { loggedIn, kind: "rows", result: settled.result };
  }

  const key = client.backendKey;
  if (settled === "aborted" && sent && key) {
    sendPostgresCancel({ host: target.connectHost, port: target.port, ...key });
  }
  // The statement's own error leaves the connection usable; anything else already ended it. Either way it goes now.
  state.socket?.destroy();
  client.destroyStream();

  if (settled === "aborted") return { loggedIn, kind: "aborted", sent };
  if (cut === "budget" || cut === "copy" || cut === "protocol") {
    return loggedIn ? { loggedIn, kind: "cut", cut } : { loggedIn, kind: "connect-failed", errorClass: cut };
  }
  const error = settled === "ended" ? null : settled.error;
  if (isDatabaseError(error)) {
    if (!loggedIn && LOGIN_REJECTED_CODES.has(error.code!)) return { loggedIn, kind: "login-rejected" };
    return { loggedIn, kind: "sql-error", message: error.message, code: error.code! };
  }
  if (!loggedIn) return { loggedIn, kind: "connect-failed", errorClass: connectErrorClass(error) };
  return { loggedIn, kind: "cut", cut: "lost" };
};
