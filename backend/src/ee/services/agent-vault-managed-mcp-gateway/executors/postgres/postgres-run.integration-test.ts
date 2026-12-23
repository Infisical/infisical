import { Wait } from "testcontainers";

import { container, startOnce } from "@app/domains/lib/testing/integration";

import { MCP_LIMITS } from "../../protection";
import { runPostgresQuery, TPostgresTarget } from "./postgres-run";

type TServer = { host: string; port: number; user: string; password: string; database: string };

const startPostgres = async (): Promise<TServer> => {
  const started = await container("postgres:14-alpine")
    .withEnvironment({ POSTGRES_USER: "agent", POSTGRES_PASSWORD: "secret", POSTGRES_DB: "app" })
    .withExposedPorts(5432)
    .withWaitStrategy(Wait.forLogMessage("database system is ready to accept connections", 2))
    .start();
  return {
    host: started.getHost(),
    port: started.getMappedPort(5432),
    user: "agent",
    password: "secret",
    database: "app"
  };
};

const startCockroachDb = async (): Promise<TServer> => {
  const started = await container("cockroachdb/cockroach:latest-v24.3")
    .withCommand(["start-single-node", "--insecure"])
    .withExposedPorts(26257)
    .withWaitStrategy(Wait.forLogMessage("CockroachDB node starting"))
    .start();
  return {
    host: started.getHost(),
    port: started.getMappedPort(26257),
    user: "root",
    password: "",
    database: "defaultdb"
  };
};

describe.each([
  ["PostgreSQL", "pg-executor-postgres", startPostgres],
  ["CockroachDB", "pg-executor-cockroachdb", startCockroachDb]
] as const)("a query on %s", (_label, name, start) => {
  let server: TServer;
  beforeAll(async () => {
    server = await startOnce(name, start);
  });

  const query = async (sql: string) => {
    const target: TPostgresTarget = {
      connectHost: server.host === "localhost" ? "127.0.0.1" : server.host,
      hostname: server.host,
      port: server.port,
      user: server.user,
      password: server.password,
      database: server.database,
      tls: { enabled: false, verify: false, ca: null }
    };
    return runPostgresQuery(target, sql, { signal: AbortSignal.timeout(20_000), limits: { ...MCP_LIMITS } });
  };

  const rowsOf = async (sql: string) => {
    const outcome = await query(sql);
    if (outcome.kind !== "rows") throw new Error(`expected rows from ${sql}, got ${JSON.stringify(outcome)}`);
    return outcome.result;
  };

  beforeEach(async () => {
    await rowsOf("DROP TABLE IF EXISTS items");
    await rowsOf("CREATE TABLE items (id INT PRIMARY KEY, touched BOOL NOT NULL DEFAULT false)");
    await rowsOf("INSERT INTO items (id) SELECT generate_series(1, 1500)");
  });

  test("should stop a read at 1,000 rows", async () => {
    // Act
    const result = await rowsOf("SELECT id FROM items ORDER BY id");

    // Assert
    expect(result.rows).toHaveLength(1_000);
    expect(result.rows[0]).toEqual(["1"]);
    expect(result.truncated).toBe(true);
  });

  test("should commit an UPDATE ... RETURNING whose rows pass the cap", async () => {
    // Act
    const result = await rowsOf("UPDATE items SET touched = true RETURNING id");

    // Assert
    expect(result.rows).toHaveLength(1_000);
    expect(result.truncated).toBe(true);
    expect((await rowsOf("SELECT count(*) FROM items WHERE touched")).rows).toEqual([["1500"]]);
  });

  test("should report a write's command tag and row count", async () => {
    // Act
    const result = await rowsOf("DELETE FROM items WHERE id <= 10");

    // Assert
    expect(result).toMatchObject({ command: "DELETE", rowCount: 10, truncated: false });
  });

  test("should refuse two statements in one call", async () => {
    // Act
    const outcome = await query("SELECT 1; SELECT 2");

    // Assert
    expect(outcome).toMatchObject({ kind: "sql-error", loggedIn: true });
  });
});
