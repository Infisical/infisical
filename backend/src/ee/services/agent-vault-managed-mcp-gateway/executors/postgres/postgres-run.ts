import pg from "pg";
import Cursor from "pg-cursor";

import { TResolvedNativeTarget } from "../../../agent-vault-proxy/agent-vault-proxy-types";
import { BudgetedSocket } from "./postgres-budgeted-socket";
import { GuardedPostgresClient, postgresSslConfig, sendPostgresCancel, TPostgresAddress } from "./postgres-connect";

export const POSTGRES_CELL_TRUNCATED_MARKER = "...[truncated]";
const MAX_COMMAND_LENGTH = 64;
// What the reply adds around the result's JSON, which it carries twice: as structuredContent and in the text block.
const REPLY_OVERHEAD_BYTES = 1024;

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

/**
 * Reads up to the row and size caps, in batches that grow from the first to the most, as PAM's data explorer does.
 * Rows past a cap still cross the network until the batch ends, so they are emptied as they arrive rather than kept.
 */
const readCursorRows = async (cursor: GuardedCursor, limits: TPostgresRunLimits) => {
  const rows: (string | null)[][] = [];
  let dropped = false;
  let cellsCut = false;
  let bytes = 0;
  let budget: number | null = null;
  const columnNames = () =>
    // eslint-disable-next-line no-underscore-dangle
    cursor._result.fields.map((field) => capPostgresText(String(field.name), limits.dbMaxCellBytes).value);

  cursor.on("row", (row) => {
    budget ??=
      Math.floor(limits.dbMaxReplyBytes / 2) - REPLY_OVERHEAD_BYTES - Buffer.byteLength(JSON.stringify(columnNames()));
    if (dropped || rows.length >= limits.dbMaxRows) {
      dropped = true;
      // eslint-disable-next-line no-param-reassign
      row.length = 0;
      return;
    }
    for (let i = 0; i < row.length; i += 1) {
      const cell = row[i];
      if (cell !== null) {
        const capped = capPostgresText(String(cell), limits.dbMaxCellBytes);
        // eslint-disable-next-line no-param-reassign
        row[i] = capped.value;
        if (capped.cut) cellsCut = true;
      }
    }
    const size = Buffer.byteLength(JSON.stringify(row)) + 1;
    if (bytes + size > budget) {
      dropped = true;
      // eslint-disable-next-line no-param-reassign
      row.length = 0;
      return;
    }
    bytes += size;
    rows.push(row);
  });

  let batchSize = limits.dbFirstBatchRows;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    const batch = await cursor.read(batchSize);
    if (dropped || batch.length < batchSize) break;
    // Grows rather than guessing from earlier rows, which can be much narrower or wider than the rest.
    batchSize = Math.min(batchSize * 2, limits.dbMaxBatchRows, limits.dbMaxRows + 1 - rows.length);
  }
  return { rows, truncated: dropped || cellsCut, columns: columnNames() };
};

/**
 * Runs one statement on its own connection and reports a result only once the database confirmed it: rows only
 * after the cursor's Close and Sync are answered with ReadyForQuery, which is when an implicit transaction has
 * committed. Anything that cuts the connection before then is reported as a cut, since a write may or may not have
 * been applied. Settles when the signal aborts whatever pg is still waiting on (a promise pg-cursor never settles
 * once the socket is gone), sending the database a cancel request for a statement it may still be running.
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
    const read = await readCursorRows(cursor, limits);
    await cursor.close();
    // eslint-disable-next-line no-underscore-dangle
    const { command, rowCount } = cursor._result;
    return {
      columns: read.columns,
      rows: read.rows,
      rowCount: typeof rowCount === "number" ? rowCount : null,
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
