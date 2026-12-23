import { LookupAddress } from "node:dns";
import { EventEmitter } from "node:events";
import net from "node:net";

import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";

import { initLogger } from "@app/lib/logger";

import { TResolvedService } from "../../../agent-vault-proxy/agent-vault-proxy-types";
import { AgentVaultCredentialType, AgentVaultServiceType } from "../../../agent-vault/agent-vault-enums";
import { McpResponse, TMcpRequest } from "../../mcp-request";
import { MCP_LIMITS } from "../../protection";
import { serializeManagedSessionLogRow, TManagedSessionLogRow } from "../../session-logs/mcp-session-log-chunk-fns";
import { MCP_SESSION_LOG_MAX_ROW_BYTES } from "../../session-logs/mcp-session-log-constants";
import { MCP_TEXT } from "../../texts";
import { callPostgresTool, TPostgresCallDeps } from "./postgres-call";
import { runPostgresQuery, TPostgresRunLimits, TPostgresTarget } from "./postgres-run";
import {
  describePostgresTool,
  parsePostgresArguments,
  POSTGRES_LOGGED_STATEMENT_BYTES,
  postgresRowsResult
} from "./postgres-tool";

const config = vi.hoisted(() => ({
  isDevelopmentMode: false,
  isTestMode: true,
  ALLOW_INTERNAL_IP_CONNECTIONS: true
}));
vi.mock("@app/lib/config/env", () => ({ getConfig: () => config }));

const hook = vi.hoisted(() => ({ ask: vi.fn() }));
vi.mock("../../hooks", async (original) => ({
  ...(await original<typeof import("../../hooks")>()),
  askMcpHook: (...args: unknown[]) => hook.ask(...args) as unknown
}));

// A Postgres server that speaks just enough of the protocol, and misbehaves on request.
const int32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeInt32BE(n);
  return b;
};
const int16 = (n: number) => {
  const b = Buffer.alloc(2);
  b.writeInt16BE(n);
  return b;
};
const cstr = (s: string) => Buffer.from(`${s}\0`);
const message = (type: string, body: Buffer = Buffer.alloc(0)) =>
  Buffer.concat([Buffer.from(type), int32(body.length + 4), body]);
const rowDescription = (columns: string[]) =>
  message(
    "T",
    Buffer.concat([
      int16(columns.length),
      ...columns.map((name) =>
        Buffer.concat([cstr(name), int32(0), int16(0), int32(25), int16(-1), int32(-1), int16(0)])
      )
    ])
  );
const dataRow = (values: (string | null)[]) =>
  message(
    "D",
    Buffer.concat([
      int16(values.length),
      ...values.map((value) => {
        if (value === null) return int32(-1);
        const bytes = Buffer.from(value);
        return Buffer.concat([int32(bytes.length), bytes]);
      })
    ])
  );
const commandComplete = (tag: string) => message("C", cstr(tag));
const ready = () => message("Z", Buffer.from("I"));
const errorResponse = (code: string, text: string) =>
  message("E", Buffer.concat([Buffer.from(`SERROR\0C${code}\0M${text}\0`), Buffer.from([0])]));

type TFakeConnection = {
  socket: net.Socket;
  send: (...buffers: Buffer[]) => void;
  // Rows the default script has sent for the open portal.
  position: number;
};

type TFakeScript = {
  columns?: string[];
  rows?: (string | null)[][];
  tag?: string;
  // Asks for a cleartext password, so a test can see which one arrives.
  askPassword?: boolean;
  // Replaces what follows AuthenticationOk (BackendKeyData, ReadyForQuery).
  afterLogin?: (c: TFakeConnection) => void;
  // Handles a message before the default script; returns true when it did.
  onMessage?: (type: string, body: Buffer, c: TFakeConnection) => boolean;
};

const startFakePostgres = async (script: TFakeScript) => {
  const columns = script.columns ?? ["v"];
  const rows = script.rows ?? [["a"]];
  const state = {
    connections: 0,
    startups: [] as Record<string, string>[],
    passwords: [] as string[],
    cancels: [] as { processId: number; secretKey: number }[]
  };
  const sockets = new Set<net.Socket>();

  const login = (c: TFakeConnection) => {
    c.send(message("R", int32(0)));
    if (script.afterLogin) script.afterLogin(c);
    else c.send(message("K", Buffer.concat([int32(4242), int32(777)])), ready());
  };

  const defaultMessage = (type: string, body: Buffer, c: TFakeConnection) => {
    if (type === "P") c.send(message("1"));
    else if (type === "B") {
      // eslint-disable-next-line no-param-reassign
      c.position = 0;
      c.send(message("2"));
    } else if (type === "D") c.send(columns.length ? rowDescription(columns) : message("n"));
    else if (type === "E") {
      const maxRows = body.readInt32BE(body.indexOf(0) + 1);
      const end = maxRows > 0 ? Math.min(rows.length, c.position + maxRows) : rows.length;
      const out = rows.slice(c.position, end).map(dataRow);
      // eslint-disable-next-line no-param-reassign
      c.position = end;
      if (end < rows.length) c.send(...out, message("s"));
      else c.send(...out, commandComplete(script.tag ?? `SELECT ${rows.length}`));
    } else if (type === "C") c.send(message("3"));
    else if (type === "S") c.send(ready());
    else if (type === "X") c.socket.end();
  };

  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
    const c: TFakeConnection = {
      socket,
      send: (...buffers) => {
        if (!socket.destroyed) socket.write(Buffer.concat(buffers));
      },
      position: 0
    };
    let buffer = Buffer.alloc(0);
    let phase: "startup" | "password" | "ready" = "startup";
    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        if (phase === "startup") {
          if (buffer.length < 8) return;
          const length = buffer.readInt32BE(0);
          if (buffer.length < length) return;
          const code = buffer.readInt32BE(4);
          const body = buffer.subarray(8, length);
          buffer = buffer.subarray(length);
          if (code === 80877103) {
            socket.write("N");
          } else if (code === 80877102) {
            state.cancels.push({ processId: body.readInt32BE(0), secretKey: body.readInt32BE(4) });
            socket.end();
            return;
          } else {
            state.connections += 1;
            const params: Record<string, string> = {};
            const parts = body.toString("utf8").split("\0");
            for (let i = 0; i + 1 < parts.length && parts[i]; i += 2) params[parts[i]] = parts[i + 1];
            state.startups.push(params);
            if (script.askPassword) {
              phase = "password";
              c.send(message("R", int32(3)));
            } else {
              phase = "ready";
              login(c);
            }
          }
        } else {
          if (buffer.length < 5) return;
          const type = String.fromCharCode(buffer[0]);
          const length = buffer.readInt32BE(1);
          if (buffer.length < 1 + length) return;
          const body = buffer.subarray(5, 1 + length);
          buffer = buffer.subarray(1 + length);
          if (phase === "password" && type === "p") {
            state.passwords.push(body.subarray(0, body.length - 1).toString("utf8"));
            phase = "ready";
            login(c);
          } else if (!script.onMessage?.(type, body, c)) {
            defaultMessage(type, body, c);
          }
        }
      }
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address() as net.AddressInfo;
  const stop = async () => {
    sockets.forEach((socket) => socket.destroy());
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  };
  return { port, state, stop };
};

const LIMITS: TPostgresRunLimits = { ...MCP_LIMITS };

const target = (port: number, overrides: Partial<TPostgresTarget> = {}): TPostgresTarget => ({
  connectHost: "127.0.0.1",
  hostname: "127.0.0.1",
  port,
  database: "app",
  user: "agent",
  password: "secret",
  tls: { enabled: false, verify: false, ca: null },
  ...overrides
});

const run = (port: number, sql: string, { timeoutMs = 5_000 } = {}) =>
  runPostgresQuery(target(port), sql, { signal: AbortSignal.timeout(timeoutMs), limits: LIMITS });

let uncaught: unknown[] = [];
const onUncaught = (error: unknown) => uncaught.push(error);
let stops: (() => Promise<void>)[] = [];
const fake = async (script: TFakeScript = {}) => {
  const server = await startFakePostgres(script);
  stops.push(server.stop);
  return server;
};

beforeAll(() => {
  initLogger();
});

beforeEach(() => {
  uncaught = [];
  process.on("uncaughtException", onUncaught);
  config.ALLOW_INTERNAL_IP_CONNECTIONS = true;
  hook.ask.mockReset();
});

afterEach(async () => {
  process.off("uncaughtException", onUncaught);
  await Promise.all(stops.map((stop) => stop()));
  stops = [];
  expect(uncaught).toEqual([]);
});

describe("reading a result", () => {
  test("returns rows as text, with the command tag, once the database confirmed it", async () => {
    const server = await fake({
      columns: ["id", "name"],
      rows: [
        ["1", "ana"],
        ["2", null]
      ]
    });
    expect(await run(server.port, "SELECT id, name FROM users")).toEqual({
      loggedIn: true,
      kind: "rows",
      result: {
        columns: ["id", "name"],
        rows: [
          ["1", "ana"],
          ["2", null]
        ],
        rowCount: 2,
        command: "SELECT",
        truncated: false
      }
    });
  });

  test("one huge row is cut at the socket budget, without the pod holding it", async () => {
    const huge = 200 * 1024 * 1024;
    let sent = 0;
    const server = await fake({
      onMessage: (type, _body, c) => {
        if (type !== "E") return false;
        // A DataRow that says it is 200 MB, then as many bytes as the client will take.
        c.send(Buffer.concat([Buffer.from("D"), int32(huge + 10), int16(1), int32(huge)]));
        const chunk = Buffer.alloc(64 * 1024, 120);
        const pump = () => {
          while (!c.socket.destroyed && sent < huge) {
            sent += chunk.length;
            if (!c.socket.write(chunk)) {
              c.socket.once("drain", pump);
              return;
            }
          }
        };
        pump();
        return true;
      }
    });
    const before = process.memoryUsage();
    let peak = 0;
    const sampler = setInterval(() => {
      const now = process.memoryUsage();
      peak = Math.max(peak, now.heapUsed + now.arrayBuffers - before.heapUsed - before.arrayBuffers);
    }, 5);
    const outcome = await run(server.port, "SELECT big FROM blobs");
    clearInterval(sampler);
    expect(outcome).toEqual({ loggedIn: true, kind: "cut", cut: "budget" });
    expect(sent).toBeLessThan(64 * 1024 * 1024);
    expect(peak).toBeLessThan(64 * 1024 * 1024);
  });

  test("wide rows come back truncated, never as an error", async () => {
    const wide = "w".repeat(10 * 1024);
    const server = await fake({ rows: Array.from({ length: 300 }, () => [wide]) });
    const outcome = await run(server.port, "SELECT doc FROM docs");
    if (outcome.kind !== "rows") throw new Error(`expected rows, got ${outcome.kind}`);
    expect(outcome.result.truncated).toBe(true);
    expect(outcome.result.rows.length).toBeGreaterThan(0);
    expect(outcome.result.rows.length).toBeLessThan(300);
    expect(outcome.result.rows[0][0]).toBe(`${"w".repeat(MCP_LIMITS.dbMaxCellBytes)}...[truncated]`);
    expect(Buffer.byteLength(postgresRowsResult(outcome.result))).toBeLessThanOrEqual(MCP_LIMITS.dbMaxReplyBytes);
  });

  test.each([
    ["40 rows of 80 KiB", 40, 80],
    ["20 rows of 300 KiB", 20, 300]
  ])("%s come back truncated instead of tripping the socket budget", async (_name, count, kib) => {
    const wide = "y".repeat(kib * 1024);
    const server = await fake({ rows: Array.from({ length: count }, () => [wide]) });
    const outcome = await run(server.port, "SELECT doc FROM docs");
    if (outcome.kind !== "rows") throw new Error(`expected rows, got ${JSON.stringify(outcome)}`);
    expect(outcome.result.truncated).toBe(true);
    expect(outcome.result.rows.length).toBeGreaterThan(0);
    expect(outcome.result.rows.length).toBeLessThan(count);
    expect(outcome.result.rowCount).toBeNull();
    expect(Buffer.byteLength(postgresRowsResult(outcome.result))).toBeLessThanOrEqual(MCP_LIMITS.dbMaxReplyBytes);
    expect(server.state.cancels).toEqual([]);
  });

  test("values full of quotes keep the whole reply within its cap, escaped copy included", async () => {
    const quotes = '"'.repeat(MCP_LIMITS.dbMaxCellBytes);
    const server = await fake({
      columns: ["q", "b"],
      rows: Array.from({ length: 50 }, () => [quotes, "\\".repeat(1024)])
    });
    const outcome = await run(server.port, "SELECT q FROM t");
    if (outcome.kind !== "rows") throw new Error(`expected rows, got ${outcome.kind}`);
    expect(outcome.result.truncated).toBe(true);
    expect(outcome.result.rows.length).toBeGreaterThan(0);
    expect(Buffer.byteLength(postgresRowsResult(outcome.result))).toBeLessThanOrEqual(MCP_LIMITS.dbMaxReplyBytes);
  });

  test("column names count against the reply even with no rows", async () => {
    const columns = Array.from({ length: 1_600 }, (_, i) => `c${i}_${"n".repeat(58)}`);
    const server = await fake({ columns, rows: [] });
    const outcome = await run(server.port, "SELECT * FROM very_wide");
    if (outcome.kind !== "rows") throw new Error(`expected rows, got ${outcome.kind}`);
    expect(outcome.result.truncated).toBe(true);
    expect(outcome.result.columns.length).toBeGreaterThan(0);
    expect(outcome.result.columns.length).toBeLessThan(columns.length);
    expect(outcome.result.columns).toEqual(columns.slice(0, outcome.result.columns.length));
    expect(Buffer.byteLength(postgresRowsResult(outcome.result))).toBeLessThanOrEqual(MCP_LIMITS.dbMaxReplyBytes);
  });

  test("rows are not kept when their column names don't all fit", async () => {
    const columns = Array.from({ length: 1_600 }, (_, i) => `c${i}_${"n".repeat(58)}`);
    const server = await fake({ columns, rows: [columns.map(() => "v")] });
    const outcome = await run(server.port, "SELECT * FROM very_wide");
    if (outcome.kind !== "rows") throw new Error(`expected rows, got ${outcome.kind}`);
    expect(outcome.result.truncated).toBe(true);
    expect(outcome.result.rows).toEqual([]);
    expect(Buffer.byteLength(postgresRowsResult(outcome.result))).toBeLessThanOrEqual(MCP_LIMITS.dbMaxReplyBytes);
  });

  test("counts every row of a result read in several batches, not only the last batch's", async () => {
    const rows = Array.from({ length: 25 }, (_, i) => [String(i)]);
    const server = await fake({
      rows,
      tag: "UPDATE 25",
      onMessage: (type, body, c) => {
        if (type !== "E") return false;
        const maxRows = body.readInt32BE(body.indexOf(0) + 1);
        const end = Math.min(rows.length, c.position + maxRows);
        const out = rows.slice(c.position, end).map(dataRow);
        const fetched = end - c.position;
        // eslint-disable-next-line no-param-reassign
        c.position = end;
        // As PostgreSQL does, a resumed portal's tag counts only the rows of its last Execute.
        c.send(...out, end < rows.length ? message("s") : commandComplete(`UPDATE ${fetched}`));
        return true;
      }
    });
    const outcome = await run(server.port, "UPDATE t SET x = 1 RETURNING id");
    if (outcome.kind !== "rows") throw new Error(`expected rows, got ${outcome.kind}`);
    expect(outcome.result).toMatchObject({ command: "UPDATE", rowCount: 25, truncated: false });
    expect(outcome.result.rows).toHaveLength(25);
  });

  test("stops at 1,000 rows and closes the portal rather than cancelling", async () => {
    const server = await fake({ rows: Array.from({ length: 5_000 }, (_, i) => [String(i)]) });
    const outcome = await run(server.port, "SELECT n FROM numbers");
    if (outcome.kind !== "rows") throw new Error(`expected rows, got ${outcome.kind}`);
    expect(outcome.result.rows).toHaveLength(1_000);
    expect(outcome.result.truncated).toBe(true);
    // Closed before the statement finished, so the database never sent its tag.
    expect(outcome.result.command).toBe("");
    expect(outcome.result.rowCount).toBeNull();
    expect(server.state.cancels).toEqual([]);
  });

  test("exactly 1,000 rows are all returned and not marked truncated", async () => {
    const server = await fake({ rows: Array.from({ length: 1_000 }, (_, i) => [String(i)]) });
    const outcome = await run(server.port, "SELECT n FROM numbers");
    if (outcome.kind !== "rows") throw new Error(`expected rows, got ${outcome.kind}`);
    expect(outcome.result.rows).toHaveLength(1_000);
    expect(outcome.result.truncated).toBe(false);
  });

  test("an SQL error comes back with its SQLSTATE", async () => {
    const server = await fake({
      onMessage: (type, _body, c) => {
        if (type !== "E") return false;
        c.send(errorResponse("42P01", 'relation "nope" does not exist'));
        return true;
      }
    });
    expect(await run(server.port, "SELECT * FROM nope")).toEqual({
      loggedIn: true,
      kind: "sql-error",
      code: "42P01",
      message: 'relation "nope" does not exist'
    });
  });
});

describe("a server that doesn't follow the protocol", () => {
  test("never sending ReadyForQuery ends at the deadline, with a cancel sent for the statement", async () => {
    const server = await fake({
      onMessage: (type, _body, c) => {
        if (type === "E") {
          c.send(dataRow(["a"]), commandComplete("SELECT 1"));
          return true;
        }
        return type === "S";
      }
    });
    const started = Date.now();
    expect(await run(server.port, "SELECT 1", { timeoutMs: 300 })).toEqual({
      loggedIn: true,
      kind: "aborted",
      sent: true
    });
    expect(Date.now() - started).toBeLessThan(2_000);
    await vi.waitFor(() => expect(server.state.cancels).toEqual([{ processId: 4242, secretKey: 777 }]));
  });

  test.each([
    [
      "COPY FROM STDIN",
      (c: TFakeConnection) => c.send(message("G", Buffer.concat([Buffer.from([0]), int16(1), int16(0)])))
    ],
    [
      "COPY TO STDOUT",
      (c: TFakeConnection) =>
        c.send(
          message("H", Buffer.concat([Buffer.from([0]), int16(1), int16(0)])),
          ...Array.from({ length: 5 }, (_, i) => message("d", Buffer.from(`row ${i}\n`))),
          message("c"),
          commandComplete("COPY 5")
        )
    ]
  ])("%s is refused by closing the connection, with no uncaught exception", async (_name, reply) => {
    const server = await fake({
      columns: [],
      onMessage: (type, _body, c) => {
        if (type !== "E") return false;
        reply(c);
        return true;
      }
    });
    expect(await run(server.port, "COPY t FROM STDIN")).toEqual({ loggedIn: true, kind: "cut", cut: "copy" });
  });

  test("a row sent during login fails the connection instead of throwing", async () => {
    const server = await fake({ afterLogin: (c) => c.send(rowDescription(["v"]), dataRow(["x"]), ready()) });
    expect(await run(server.port, "SELECT 1")).toMatchObject({ loggedIn: false, kind: "connect-failed" });
  });

  test("a row with more values than its description closes the connection instead of throwing", async () => {
    const server = await fake({
      onMessage: (type, _body, c) => {
        if (type !== "E") return false;
        c.send(dataRow(["x", "y", "z"]));
        return true;
      }
    });
    expect(await run(server.port, "SELECT 1")).toEqual({ loggedIn: true, kind: "cut", cut: "protocol" });
  });

  test("a write whose connection drops after CommandComplete is an unknown outcome, not a success", async () => {
    const server = await fake({
      columns: [],
      rows: [],
      tag: "UPDATE 3",
      onMessage: (type, _body, c) => {
        if (type !== "S") return false;
        c.socket.destroy();
        return true;
      }
    });
    expect(await run(server.port, "UPDATE accounts SET balance = 0")).toEqual({
      loggedIn: true,
      kind: "cut",
      cut: "lost"
    });
  });

  test("a commit refused at Sync after the row cap is the SQL error, never the rows", async () => {
    const server = await fake({
      rows: Array.from({ length: 1_500 }, (_, i) => [String(i)]),
      tag: "UPDATE 1500",
      onMessage: (type, _body, c) => {
        if (type !== "S") return false;
        c.send(errorResponse("40001", "could not serialize access due to concurrent update"), ready());
        return true;
      }
    });
    expect(await run(server.port, "UPDATE t SET x = 1 RETURNING id")).toEqual({
      loggedIn: true,
      kind: "sql-error",
      code: "40001",
      message: "could not serialize access due to concurrent update"
    });
  });

  test("a small write whose commit is refused at Sync is the SQL error, without waiting for the deadline", async () => {
    const server = await fake({
      columns: ["id"],
      rows: [["1"], ["2"], ["3"]],
      tag: "INSERT 0 3",
      onMessage: (type, _body, c) => {
        if (type !== "S") return false;
        c.send(errorResponse("23503", "insert or update violates foreign key constraint"), ready());
        return true;
      }
    });
    const started = Date.now();
    expect(await run(server.port, "INSERT INTO t VALUES (1), (2), (3) RETURNING id", { timeoutMs: 3_000 })).toEqual({
      loggedIn: true,
      kind: "sql-error",
      code: "23503",
      message: "insert or update violates foreign key constraint"
    });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(server.state.cancels).toEqual([]);
  });

  test("success is reported only once the database answered the close", async () => {
    let readyAt = 0;
    const server = await fake({
      rows: [["1"], ["2"]],
      onMessage: (type, _body, c) => {
        if (type !== "S" || c.position === 0) return false;
        setTimeout(() => {
          readyAt = Date.now();
          c.send(ready());
        }, 200);
        return true;
      }
    });
    const outcome = await run(server.port, "SELECT n FROM numbers");
    expect(outcome.kind).toBe("rows");
    expect(readyAt).toBeGreaterThan(0);
  });
});

describe("what reaches the database", () => {
  const savedEnv = { ...process.env };
  afterEach(() => {
    process.env = { ...savedEnv };
  });

  test("only the service's own credential and fields, whatever PG* variables the pod has", async () => {
    Object.assign(process.env, {
      PGPASSWORD: "from-env",
      PGUSER: "env-user",
      PGDATABASE: "env-db",
      PGOPTIONS: "-c statement_timeout=1",
      PGAPPNAME: "env-app"
    });
    const server = await fake({ askPassword: true });
    const outcome = await runPostgresQuery(target(server.port, { password: "" }), "SELECT 1", {
      signal: AbortSignal.timeout(5_000),
      limits: LIMITS
    });
    expect(outcome.kind).toBe("rows");
    expect(server.state.passwords).toEqual([""]);
    expect(server.state.startups).toEqual([
      { user: "agent", database: "app", application_name: "infisical-agent-vault", client_encoding: "UTF8" }
    ]);
  });
});

// The whole tool call, as the aggregator makes it.
const ORG_ID = "22222222-2222-4222-8222-222222222222";

class FakeServerResponse extends EventEmitter {
  status = 0;

  body = "";

  destroyed = false;

  writableFinished = false;

  writableLength = 0;

  writeHead(status: number) {
    this.status = status;
    return this;
  }

  write(chunk: string) {
    this.body += chunk;
    return true;
  }

  end(chunk?: string) {
    if (chunk) this.body += chunk;
    this.writableFinished = true;
    this.emit("finish");
    return this;
  }

  destroy() {
    this.destroyed = true;
  }
}

const databaseService = (port: number, overrides: Partial<TResolvedService> = {}): TResolvedService => ({
  id: "service-orders",
  name: "orders",
  accessBundleName: "Engineering",
  accessBundleId: "bundle-1",
  type: AgentVaultServiceType.Postgres,
  hostPattern: null,
  native: {
    host: "db.example.test",
    port,
    nativePort: null,
    database: "app",
    tls: { enabled: false, verify: false, ca: null }
  },
  allowedMethods: null,
  allowedPathPrefixes: null,
  allowedTools: null,
  mcp: null,
  description: "The orders database.",
  credential: { type: AgentVaultCredentialType.Basic, username: "agent", password: "secret" },
  customHeaders: [],
  substitutions: [],
  personalValuesMissing: false,
  memberProvided: false,
  hook: null,
  ...overrides
});

type TReplyBody = {
  id: number;
  result: { isError?: boolean; content: { type: string; text: string }[]; structuredContent?: Record<string, unknown> };
};

const setupCall = ({ addresses = ["127.0.0.1"], dbLimits = {} as TPostgresCallDeps["dbLimits"] } = {}) => {
  const rows: TManagedSessionLogRow[] = [];
  const resolver = vi.fn(async (): Promise<LookupAddress[]> => addresses.map((address) => ({ address, family: 4 })));
  const recordToolCall = vi.fn();
  const destination = vi.fn(async (...args: [string, string]) => args.length > 0);
  let dbSlotsInUse = 0;
  const deps: TPostgresCallDeps = {
    callSlots: {
      runInDbSlot: async (_orgId, work) => {
        dbSlotsInUse += 1;
        try {
          return { value: await work() };
        } finally {
          dbSlotsInUse -= 1;
        }
      }
    },
    rateWindows: { destination },
    usage: { recordToolCall },
    dbLimits
  };
  const send = async (svc: TResolvedService, args: unknown) => {
    const raw = new FakeServerResponse();
    const req = {
      call: {
        gateway: { id: "gateway-1", orgId: ORG_ID, rootOrgId: ORG_ID, projectId: "project-1" },
        auth: {
          resolved: {
            sessionId: "session-1",
            sessionLogs: { enabled: true, sessionKey: null },
            session: {
              source: "app",
              client: null,
              label: null,
              metadata: {},
              actor: { type: "user", id: "user-1", name: "Ana", email: null },
              onBehalfOf: null
            }
          }
        },
        signal: new AbortController().signal,
        deps: {
          dns: { resolverFor: () => resolver },
          sessionLogs: { record: ({ row }: { row: TManagedSessionLogRow }) => rows.push(row) }
        },
        log: { upstreamRequests: 0, upstreamRefused: 0 }
      },
      msg: { id: "7", method: "tools/call", params: null, meta: null },
      acceptsSse: false,
      refusal: null,
      resource: "https://app.example.com/api/agent-vault/projects/project-1/mcp",
      log: { decision: "", status: 200, refusal: "none" }
    } as unknown as TMcpRequest;
    await callPostgresTool(
      deps,
      req,
      new McpResponse(raw as never),
      svc,
      args === undefined ? undefined : JSON.stringify(args)
    );
    return { reply: JSON.parse(raw.body) as TReplyBody, req };
  };
  return { send, rows, resolver, recordToolCall, destination, slotsInUse: () => dbSlotsInUse };
};

describe("a query tool call", () => {
  test("answers rows as structuredContent and as text inside an untrusted-data boundary", async () => {
    const server = await fake({ columns: ["id"], rows: [["1"]] });
    const { send, recordToolCall } = setupCall();
    const { reply } = await send(databaseService(server.port), { sql: "SELECT id FROM orders" });
    expect(reply.id).toBe(7);
    expect(reply.result.structuredContent).toEqual({
      columns: ["id"],
      rows: [["1"]],
      rowCount: 1,
      truncated: false,
      command: "SELECT"
    });
    const { text } = reply.result.content[0];
    const boundary = /<(untrusted-data-[0-9a-f-]{36})>/.exec(text)![1];
    expect(text).toBe(
      `${MCP_TEXT.databaseResultIsData}\n<${boundary}>\n${JSON.stringify(reply.result.structuredContent)}\n</${boundary}>`
    );
    expect(recordToolCall).toHaveBeenCalledTimes(1);
  });

  test("a cut result says so above the data", async () => {
    const server = await fake({ rows: Array.from({ length: 1_200 }, (_, i) => [String(i)]) });
    const { send } = setupCall();
    const { reply } = await send(databaseService(server.port), { sql: "SELECT n FROM numbers" });
    expect(reply.result.content[0].text.split("\n").slice(0, 2)).toEqual([
      MCP_TEXT.databaseResultIsData,
      MCP_TEXT.databaseResultCut
    ]);
  });

  test("connects to the address it checked, never resolving the name again", async () => {
    const server = await fake();
    const { send, resolver } = setupCall({ addresses: ["127.0.0.1"] });
    // db.example.test has no DNS record: the connection can only reach the fake through the checked address.
    const { reply } = await send(databaseService(server.port), { sql: "SELECT 1" });
    expect(reply.result.isError).toBeUndefined();
    expect(resolver).toHaveBeenCalledTimes(1);
    expect(server.state.connections).toBe(1);
  });

  test("refuses a host that resolves to a private address, without connecting or billing", async () => {
    config.ALLOW_INTERNAL_IP_CONNECTIONS = false;
    const server = await fake();
    const { send, rows, recordToolCall } = setupCall({ addresses: ["10.0.0.5"] });
    const svc = databaseService(server.port);
    const { reply } = await send(svc, { sql: "SELECT 1" });
    expect(reply.result).toEqual({
      isError: true,
      content: [{ type: "text", text: MCP_TEXT.databasePrivateHost(svc) }]
    });
    expect(server.state.connections).toBe(0);
    expect(recordToolCall).not.toHaveBeenCalled();
    expect(rows[0]).toMatchObject({ decision: "blocked", serviceType: "postgres", host: "db.example.test" });
  });

  test("a hook that denies refuses before connecting, asked with the connection", async () => {
    const server = await fake();
    hook.ask.mockImplementation(async () => ({
      allowed: false,
      refusal: { code: "hook-denied", message: "No writes on Fridays.", decision: "blocked" },
      logFields: { hook: "deny" },
      sessionLogHook: { decision: "deny", durationMs: 3 }
    }));
    const { send, rows } = setupCall();
    const svc = databaseService(server.port, {
      hook: { id: "hook-1", name: "guard", url: "https://hooks.example.com/check", secret: "s" }
    });
    const { reply } = await send(svc, { sql: "DELETE FROM orders" });
    expect(reply.result).toEqual({ isError: true, content: [{ type: "text", text: "No writes on Fridays." }] });
    expect(server.state.connections).toBe(0);
    expect(hook.ask.mock.calls[0][0]).toMatchObject({
      payload: {
        connection: { host: "db.example.test", port: server.port, database: "app" },
        service: { type: "postgres", name: "orders" }
      }
    });
    expect(rows[0]).toMatchObject({ decision: "blocked", hook: { decision: "deny", durationMs: 3 } });
  });

  test("a hook that can't be asked fails closed", async () => {
    const server = await fake();
    const { send, destination } = setupCall();
    // The hook host's rate window refuses, which is as good as no answer.
    destination.mockImplementation(async (...args) => args[1] !== "hooks.example.com");
    const svc = databaseService(server.port, {
      hook: { id: "hook-1", name: "guard", url: "https://hooks.example.com/check", secret: "s" }
    });
    const { reply } = await send(svc, { sql: "SELECT 1" });
    expect(reply.result.content[0].text).toBe(
      "The hook server for this service didn't give a usable answer, so the connection was not opened."
    );
    expect(server.state.connections).toBe(0);
    expect(hook.ask).not.toHaveBeenCalled();
  });

  test("a server that never confirms ends at the deadline, frees its slot and says the outcome is unknown", async () => {
    const server = await fake({
      onMessage: (type, _body, c) => {
        if (type === "E") {
          c.send(dataRow(["a"]), commandComplete("UPDATE 1"));
          return true;
        }
        return type === "S";
      }
    });
    const { send, slotsInUse } = setupCall({ dbLimits: { dbCallTimeoutMs: 300 } });
    const svc = databaseService(server.port);
    const { reply } = await send(svc, { sql: "UPDATE orders SET paid = true RETURNING id" });
    expect(reply.result).toEqual({
      isError: true,
      content: [{ type: "text", text: MCP_TEXT.databaseTimedOut(svc, 0.3) }]
    });
    expect(slotsInUse()).toBe(0);
  });

  test("an SQL error is the database's message with its SQLSTATE, and is billed once", async () => {
    const server = await fake({
      onMessage: (type, _body, c) => {
        if (type !== "E") return false;
        c.send(errorResponse("23505", 'duplicate key value violates unique constraint "orders_pkey"'));
        return true;
      }
    });
    const { send, recordToolCall, rows } = setupCall();
    const { reply } = await send(databaseService(server.port), { sql: "INSERT INTO orders VALUES (1)" });
    expect(reply.result.content[0].text).toBe(
      'The database returned an error: duplicate key value violates unique constraint "orders_pkey" (SQLSTATE 23505)'
    );
    expect(recordToolCall).toHaveBeenCalledTimes(1);
    expect(rows[0].native?.result).toBe('ERROR 23505: duplicate key value violates unique constraint "orders_pkey"');
  });

  test("a database that can't be reached is not billed", async () => {
    const server = await fake();
    await server.stop();
    const { send, recordToolCall } = setupCall();
    const svc = databaseService(server.port);
    const { reply } = await send(svc, { sql: "SELECT 1" });
    expect(reply.result.content[0].text).toBe(MCP_TEXT.databaseUnreachable(svc));
    expect(recordToolCall).not.toHaveBeenCalled();
  });

  test("a call without sql is refused before anything is resolved", async () => {
    const { send, resolver } = setupCall();
    const { reply } = await send(databaseService(1), { query: "SELECT 1" });
    expect(reply.result.content[0].text).toBe(MCP_TEXT.databaseSqlNeeded);
    expect(resolver).not.toHaveBeenCalled();
  });

  test("the session log row records the statement, capped so the row always fits", async () => {
    const server = await fake({ rows: [["1"]] });
    const { send, rows } = setupCall();
    const sql = `SELECT '${'"\u0001'.repeat(30_000)}'`;
    expect(Buffer.byteLength(sql)).toBeLessThanOrEqual(MCP_LIMITS.dbMaxSqlBytes);
    await send(databaseService(server.port), { sql });
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row).toMatchObject({
      method: "POSTGRES",
      host: "db.example.test",
      port: String(server.port),
      path: "",
      status: 0,
      decision: "brokered",
      service: "orders",
      serviceType: "postgres",
      native: { result: "SELECT 1, 1 row returned", truncated: true }
    });
    expect(Buffer.byteLength(JSON.stringify(row.native?.statement)) - 2).toBeLessThanOrEqual(
      POSTGRES_LOGGED_STATEMENT_BYTES
    );
    const serialized = serializeManagedSessionLogRow("gateway-1", { ...row, via: "mcp-gateway" })!;
    expect(Buffer.byteLength(serialized.rowJson)).toBeLessThanOrEqual(MCP_SESSION_LOG_MAX_ROW_BYTES);
    const stored = JSON.parse(serialized.rowJson) as Record<string, unknown>;
    // The CLI's key orders: the record's, then nativeDetail's.
    expect(Object.keys(stored)).toEqual([
      "proxyId",
      "method",
      "host",
      "port",
      "path",
      "status",
      "decision",
      "service",
      "accessBundle",
      "serviceType",
      "native",
      "via"
    ]);
    expect(Object.keys(stored.native as object)).toEqual(["statement", "result", "truncated"]);
  });
});

describe("the tool's definition", () => {
  test("is built from the service alone, with the CLI's description and the admin's", () => {
    const tool = describePostgresTool(databaseService(5432));
    expect(tool.name).toBe("query");
    expect(JSON.parse(tool.members.get("title")!)).toBe("Query orders");
    expect(JSON.parse(tool.members.get("description")!)).toBe(
      "Runs one SQL statement on the orders database and returns its result, up to 1,000 rows. The statement can read or change data.\n\nThe orders database."
    );
    expect(JSON.parse(tool.members.get("inputSchema")!)).toEqual({
      type: "object",
      properties: { sql: { type: "string", description: "One SQL statement.", maxLength: 65536 } },
      required: ["sql"],
      additionalProperties: false
    });
    expect(JSON.parse(tool.members.get("annotations")!)).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false
    });
  });

  test("takes a statement up to 64 KiB", () => {
    expect(parsePostgresArguments(JSON.stringify({ sql: "x".repeat(64 * 1024) }))).toEqual({
      sql: "x".repeat(64 * 1024)
    });
    expect(parsePostgresArguments(JSON.stringify({ sql: "x".repeat(64 * 1024 + 1) }))).toEqual({
      refusal: MCP_TEXT.databaseSqlTooLarge
    });
    expect(parsePostgresArguments(JSON.stringify({ sql: 5 }))).toEqual({ refusal: MCP_TEXT.databaseSqlNeeded });
    expect(parsePostgresArguments(undefined)).toEqual({ refusal: MCP_TEXT.databaseSqlNeeded });
  });
});
