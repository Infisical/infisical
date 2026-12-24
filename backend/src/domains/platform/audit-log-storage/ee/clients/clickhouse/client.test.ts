import type { ClickHouseClient as TClickHouseDriver } from "@clickhouse/client";

import { DependencyTimeoutError } from "@app/domains/lib/errors";
import { EventType } from "@app/domains/platform/audit-log-core/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import { DatabaseError } from "@app/lib/errors";

import { AuditLogFilter } from "../../models/audit-log-filter";
import { ClickHouseClient } from "./client";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

type TQuery = { query: string; query_params: Record<string, unknown>; clickhouse_settings?: unknown };

const createHarness = (rows: unknown[] = []) => {
  const query = vi.fn<(input: TQuery) => Promise<{ json: () => Promise<unknown[]> }>>(async () => ({
    json: async () => rows
  }));
  const client = new ClickHouseClient({ query } as unknown as TClickHouseDriver, "audit_logs", {});
  return { client, query };
};

const squash = (sql: string) => sql.replace(/\s+/g, " ").trim();

const range = { startDate: "2026-12-01T00:00:00.000Z", endDate: "2026-12-02T00:00:00.000Z" };

const fullRead = {
  filter: AuditLogFilter.create({
    orgId: "org-1",
    projectId: "p1",
    ...range,
    eventTypes: [EventType.GET_SECRET],
    userAgentType: "web",
    actorType: ActorType.IDENTITY,
    actorId: "i1",
    eventMetadata: { secretKey: "K", "bad.key": "x" },
    environment: "dev",
    secretPath: "/app",
    secretKey: "DB_URL"
  }),
  scopes: [
    { anyOf: [{ kind: "value" as const, key: "accountId", values: ["a1"] }] },
    { anyOf: [{ kind: "caseInsensitiveValue" as const, key: "commonName", value: "x" }] }
  ]
};

const FULL_WHERE =
  "orgId = {orgId:UUID} AND createdAt >= {startDate:DateTime64(6)} AND createdAt < {endDate:DateTime64(6)} AND projectId = {projectId:String} AND userAgentType = {userAgentType:String} AND actor = {actorType:String} AND JSONExtractString(actorMetadata, {actorMetaKey:String}) = {actorId:String} AND eventType IN ({eventTypes:Array(String)}) AND JSONExtractString(eventMetadata, {metaKey0:String}) = {metaVal0:String} AND (JSONExtractString(eventMetadata, 'accountId') IN ({scope0_0:Array(String)})) AND (lowerUTF8(JSONExtractString(eventMetadata, 'commonName')) = {scope1_0:String}) AND JSONExtractString(eventMetadata, 'environment') = {envFilter:String} AND JSONExtractString(eventMetadata, 'secretPath') = {secretPathFilter:String} AND (JSONExtractString(eventMetadata, 'secretKey') = {secretKeyFilter:String} OR arrayExists(x -> JSONExtractString(x, 'secretKey') = {secretKeyFilter:String}, JSONExtractArrayRaw(eventMetadata, 'secrets')))";

const FULL_PARAMS = {
  orgId: "org-1",
  startDate: "2026-12-01T00:00:00.000",
  endDate: "2026-12-02T00:00:00.000",
  projectId: "p1",
  userAgentType: "web",
  actorType: ActorType.IDENTITY,
  actorMetaKey: "identityId",
  actorId: "i1",
  eventTypes: [EventType.GET_SECRET],
  metaKey0: "secretKey",
  metaVal0: "K",
  scope0_0: ["a1"],
  scope1_0: "x",
  envFilter: "dev",
  secretPathFilter: "/app",
  secretKeyFilter: "DB_URL"
};

describe("ClickHouseClient.find", () => {
  test("should query every filter field, skipping an unsafe metadata key, one page newest first", async () => {
    // Setup
    const { client, query } = createHarness();

    // Action
    await client.find(fullRead, { limit: 50, offset: 100 });

    // Assert
    const [{ query: sql, query_params: params }] = query.mock.calls[0];
    expect(squash(sql)).toBe(
      `SELECT id, actor, actorMetadata, ipAddress, eventType, eventMetadata, userAgent, userAgentType, orgId, projectId, expiresAt, createdAt FROM audit_logs WHERE ${FULL_WHERE} ORDER BY createdAt DESC LIMIT {limit:UInt32} OFFSET {offset:UInt32}`
    );
    expect(params).toEqual({ ...FULL_PARAMS, limit: 50, offset: 100 });
  });

  test("should exclude the excluded event types", async () => {
    // Setup
    const { client, query } = createHarness();
    const filter = AuditLogFilter.restore({
      orgId: "org-1",
      ...range,
      excludedEventTypes: [EventType.GET_SECRETS],
      matchesNothing: false
    });

    // Action
    await client.find({ filter, scopes: [] }, { limit: 20, offset: 0 });

    // Assert
    const [{ query: sql, query_params: params }] = query.mock.calls[0];
    expect(squash(sql)).toContain(
      "createdAt < {endDate:DateTime64(6)} AND eventType NOT IN ({excludeEventTypes:Array(String)}) ORDER BY"
    );
    expect(params.excludeEventTypes).toEqual([EventType.GET_SECRETS]);
  });

  test("should map a row with its fields parsed and no project name", async () => {
    // Setup
    const { client } = createHarness([
      {
        id: "l1",
        actor: "user",
        actorMetadata: '{"userId":"u1"}',
        ipAddress: "",
        eventType: EventType.GET_SECRET,
        eventMetadata: "",
        userAgent: "",
        userAgentType: "",
        createdAt: "2026-12-01 10:00:00.000000",
        orgId: "org-1",
        projectId: "",
        expiresAt: "2026-12-31 10:00:00.000000"
      }
    ]);

    // Action
    const [log] = await client.find(
      { filter: AuditLogFilter.create({ orgId: "org-1", ...range }), scopes: [] },
      {
        limit: 20,
        offset: 0
      }
    );

    // Assert
    expect(log).toEqual({
      id: "l1",
      actor: "user",
      actorMetadata: { userId: "u1" },
      ipAddress: null,
      eventType: EventType.GET_SECRET,
      eventMetadata: null,
      userAgent: null,
      userAgentType: null,
      createdAt: new Date("2026-12-01 10:00:00.000000"),
      orgId: "org-1",
      projectId: null,
      projectName: null,
      expiresAt: new Date("2026-12-31 10:00:00.000000")
    });
  });

  test("should answer a DatabaseError when the query fails", async () => {
    // Setup
    const { client, query } = createHarness();
    query.mockRejectedValueOnce(new Error("connection refused"));

    // Action
    const result = client.find(
      { filter: AuditLogFilter.create({ orgId: "org-1", ...range }), scopes: [] },
      {
        limit: 20,
        offset: 0
      }
    );

    // Assert
    await expect(result).rejects.toThrow(DatabaseError);
  });
});

describe("ClickHouseClient.countMatches", () => {
  test("should count at most the limit within 10 seconds", async () => {
    // Setup
    const { client, query } = createHarness([{ count: "10001" }]);

    // Action
    const count = await client.countMatches(fullRead, 10_001);

    // Assert
    const [{ query: sql, query_params: params, clickhouse_settings: settings }] = query.mock.calls[0];
    expect(squash(sql)).toBe(
      `SELECT count() AS count FROM ( SELECT 1 FROM audit_logs WHERE ${FULL_WHERE} LIMIT {matchCap:UInt32} )`
    );
    expect(params).toEqual({ ...FULL_PARAMS, matchCap: 10_001 });
    expect(settings).toEqual({ max_execution_time: 10 });
    expect(count).toBe(10_001);
  });

  test("should answer a timeout with a refusal that asks for more filters", async () => {
    // Setup
    const { client, query } = createHarness();
    query.mockRejectedValueOnce(new Error("Timeout exceeded: elapsed 10.1 seconds"));

    // Action
    const result = client.countMatches(fullRead, 10_001);

    // Assert
    await expect(result).rejects.toThrow(
      new DependencyTimeoutError({ message: "Failed to count audit logs due to timeout. Add more search filters." })
    );
  });

  test("should answer any other failure with a DatabaseError", async () => {
    // Setup
    const { client, query } = createHarness();
    query.mockRejectedValueOnce(new Error("connection refused"));

    // Action
    const result = client.countMatches(fullRead, 10_001);

    // Assert
    await expect(result).rejects.toThrow(DatabaseError);
  });
});

describe("ClickHouseClient.openBatches", () => {
  const chRow = (id: string) => ({
    id,
    actor: ActorType.USER,
    actorMetadata: JSON.stringify({ userId: "u-1" }),
    ipAddress: "198.51.100.1",
    eventType: EventType.CREATE_SECRET,
    eventMetadata: JSON.stringify({ secretKey: "K1" }),
    userAgent: "cli",
    userAgentType: "cli",
    createdAt: "2026-12-01 12:00:00.123456",
    orgId: "org-1",
    projectId: "p1",
    expiresAt: ""
  });

  test("should read deduplicated batches in UTC, each after the last row's microsecond time and id", async () => {
    // Setup
    const previousTimezone = process.env.TZ;
    process.env.TZ = "America/Argentina/Cordoba";
    const { client, query } = createHarness();
    query
      .mockResolvedValueOnce({ json: async () => [chRow("00000000-0000-4000-8000-000000000002")] })
      .mockResolvedValueOnce({ json: async () => [chRow("00000000-0000-4000-8000-000000000001")] });
    const batches = client.openBatches({ filter: AuditLogFilter.create({ orgId: "org-1", ...range }), scopes: [] });

    try {
      // Action
      const first = await batches.next(1, 10_000);
      const second = await batches.next(1, 2_500);

      // Assert
      expect(first[0].createdAt.toISOString()).toBe("2026-12-01T12:00:00.123Z");
      expect(first[0].projectName).toBeNull();
      expect(second[0].id).toBe("00000000-0000-4000-8000-000000000001");
      const secondCall = query.mock.calls[1][0];
      expect(squash(secondCall.query)).toContain(
        "FROM audit_logs FINAL WHERE orgId = {orgId:UUID} AND createdAt >= {startDate:DateTime64(6, 'UTC')} AND createdAt < {endDate:DateTime64(6, 'UTC')} AND createdAt <= {cursorCreatedAt:DateTime64(6, 'UTC')} AND (createdAt < {cursorCreatedAt:DateTime64(6, 'UTC')} OR id < {cursorId:UUID}) ORDER BY createdAt DESC, id DESC LIMIT {limit:UInt32}"
      );
      expect(secondCall.query_params).toMatchObject({
        cursorCreatedAt: "2026-12-01 12:00:00.123456",
        cursorId: "00000000-0000-4000-8000-000000000002",
        limit: 1
      });
      expect(secondCall.clickhouse_settings).toEqual({ max_execution_time: 3, session_timezone: "UTC" });
    } finally {
      if (previousTimezone === undefined) delete process.env.TZ;
      else process.env.TZ = previousTimezone;
    }
  });

  test("should answer a timeout with the export's refusal", async () => {
    // Setup
    const { client, query } = createHarness();
    query.mockRejectedValueOnce(new Error("Timeout error."));

    // Action
    const result = client
      .openBatches({ filter: AuditLogFilter.create({ orgId: "org-1", ...range }), scopes: [] })
      .next(1, 1_000);

    // Assert
    await expect(result).rejects.toThrow(
      new DependencyTimeoutError({ message: "Failed to export audit logs due to timeout. Add more search filters." })
    );
  });
});

describe("ClickHouseClient project counts", () => {
  test("should group by the actor's extracted keys and drop the empty ones", async () => {
    // Setup
    const { client, query } = createHarness([
      {
        date: "2026-12-01",
        actor: "identity",
        userId: "",
        email: "",
        username: "",
        identityId: "i1",
        name: "bot",
        count: "4"
      }
    ]);

    // Action
    const counts = await client.countProjectEventsByDateAndActor({
      orgId: "org-1",
      projectId: "p1",
      eventTypes: [EventType.GET_SECRET],
      ...range
    });

    // Assert
    expect(query.mock.calls[0][0].query_params).toEqual({
      orgId: "org-1",
      projectId: "p1",
      startDate: "2026-12-01T00:00:00.000",
      endDate: "2026-12-02T00:00:00.000",
      eventTypes: [EventType.GET_SECRET]
    });
    expect(counts).toEqual([
      { date: "2026-12-01", actor: "identity", actorMetadata: { identityId: "i1", name: "bot" }, count: 4 }
    ]);
  });
});
