import { Knex } from "knex";

import { OrgMembershipRole, ProjectMembershipRole, TableName } from "@app/db/schemas";
import {
  AUDIT_LOG_EXPORT_COUNT_HEADER,
  AUDIT_LOG_EXPORT_TRUNCATED_HEADER,
  AuditLogExportFormat
} from "@app/ee/services/audit-log/audit-log-export-fns";
import { EventType } from "@app/ee/services/audit-log/audit-log-types";
import { ActorType } from "@app/lib/auth/actor-types";

import { spyOnAuditLogs, waitForAuditLog } from "e2e-test/testUtils/audit-logs";
import { createIsolatedOrgAndProject, createProject } from "e2e-test/testUtils/fixtures";
import { createIdentityActor } from "e2e-test/testUtils/identities";
import { overrideLicenseFeatures } from "e2e-test/testUtils/license";
import { createSecretV2 } from "e2e-test/testUtils/secrets";
import { addUserMembership, createUser, createUserAccessToken, deleteUsers } from "e2e-test/testUtils/users";

const getTestDb = () => (globalThis as unknown as { testDb: Knex }).testDb;

describe("GET /api/v1/organization/audit-logs/export", () => {
  let orgId: string;
  let projectId: string;
  let authToken: string;
  let cleanup: () => Promise<void>;
  let restoreLicense: () => void;

  beforeAll(async () => {
    restoreLicense = overrideLicenseFeatures({
      auditLogs: true,
      auditLogsRetentionDays: 30
    });
    ({ orgId, projectId, authToken, cleanup } = await createIsolatedOrgAndProject("audit-log-export-route"));
  });

  afterAll(async () => {
    restoreLicense();
    await cleanup();
  });

  test("exports filtered audit logs as JSON and CSV with headers and records export event", async () => {
    const startDate = new Date(Date.now() - 5_000);
    await createSecretV2({
      authToken,
      workspaceId: projectId,
      environmentSlug: "dev",
      secretPath: "/",
      key: "EXPORT_TEST_KEY",
      value: "val-1"
    });
    await createSecretV2({
      authToken,
      workspaceId: projectId,
      environmentSlug: "dev",
      secretPath: "/",
      key: "OTHER_EXCLUDED_KEY",
      value: "val-2"
    });

    await waitForAuditLog({
      authToken,
      projectId,
      eventType: EventType.CREATE_SECRET,
      startDate,
      describe: "seeded create-secret event",
      match: (log) => log.event.metadata.secretKey === "EXPORT_TEST_KEY"
    });
    await waitForAuditLog({
      authToken,
      projectId,
      eventType: EventType.CREATE_SECRET,
      startDate,
      describe: "seeded excluded create-secret event",
      match: (log) => log.event.metadata.secretKey === "OTHER_EXCLUDED_KEY"
    });

    const spy = spyOnAuditLogs();
    try {
      const endDate = new Date(Date.now() + 5_000);
      const query = {
        projectId,
        eventType: EventType.CREATE_SECRET,
        secretKey: "EXPORT_TEST_KEY",
        startDate: startDate.toISOString(),
        endDate: endDate.toISOString(),
        format: AuditLogExportFormat.Json
      };

      const jsonRes = await testServer.inject({
        method: "GET",
        url: "/api/v1/organization/audit-logs/export",
        headers: { authorization: `Bearer ${authToken}` },
        query
      });
      expect(jsonRes.statusCode, jsonRes.payload).toBe(200);
      expect(jsonRes.headers["content-type"]).toContain("application/json");
      expect(jsonRes.headers["content-disposition"]).toMatch(/^attachment; filename="audit-logs-\d{4}-\d{2}-\d{2}\.json"$/);
      expect(jsonRes.headers["x-content-type-options"]).toBe("nosniff");
      expect(jsonRes.headers["cache-control"]).toContain("no-store");
      expect(jsonRes.headers[AUDIT_LOG_EXPORT_COUNT_HEADER.toLowerCase()]).toBe("1");
      expect(jsonRes.headers[AUDIT_LOG_EXPORT_TRUNCATED_HEADER.toLowerCase()]).toBe("false");
      expect(String(jsonRes.headers["access-control-expose-headers"])).toContain(AUDIT_LOG_EXPORT_TRUNCATED_HEADER);

      const jsonBody = JSON.parse(jsonRes.payload) as Array<{ event: { type: string; metadata: { secretKey: string } } }>;
      expect(jsonBody).toHaveLength(1);
      expect(jsonBody[0].event.type).toBe(EventType.CREATE_SECRET);
      expect(jsonBody[0].event.metadata.secretKey).toBe("EXPORT_TEST_KEY");

      const csvRes = await testServer.inject({
        method: "GET",
        url: "/api/v1/organization/audit-logs/export",
        headers: { authorization: `Bearer ${authToken}` },
        query: { ...query, format: AuditLogExportFormat.Csv }
      });
      expect(csvRes.statusCode, csvRes.payload).toBe(200);
      expect(csvRes.headers["content-type"]).toContain("text/csv");
      const csvLines = csvRes.payload.trim().split("\n");
      expect(csvLines).toHaveLength(2);
      expect(csvLines[1]).toContain("EXPORT_TEST_KEY");
      expect(csvRes.payload).not.toContain("OTHER_EXCLUDED_KEY");

      const exportEvents = spy.events(EventType.EXPORT_AUDIT_LOGS);
      expect(exportEvents).toHaveLength(2);
      expect(exportEvents[0]).toMatchObject({ projectId });
      expect(exportEvents[0].event.metadata).toMatchObject({
        format: AuditLogExportFormat.Json,
        exportedCount: 1,
        truncated: false,
        completed: true,
        filters: {
          eventType: [EventType.CREATE_SECRET],
          secretKey: "EXPORT_TEST_KEY"
        }
      });
      expect(exportEvents[0].event.metadata).not.toHaveProperty("projectId");
      expect(exportEvents[0].event.metadata).not.toHaveProperty("secretKey");
    } finally {
      spy.restore();
    }

    await waitForAuditLog({
      authToken,
      projectId,
      eventType: EventType.EXPORT_AUDIT_LOGS,
      startDate,
      describe: "persisted export-audit-logs event",
      match: (log) =>
        (log.event.metadata.filters as { secretKey?: string } | undefined)?.secretKey === "EXPORT_TEST_KEY"
    });

    const countBySecretKey = await testServer.inject({
      method: "GET",
      url: "/api/v1/organization/audit-logs/count",
      headers: { authorization: `Bearer ${authToken}` },
      query: {
        projectId,
        secretKey: "EXPORT_TEST_KEY",
        startDate: startDate.toISOString(),
        endDate: new Date(Date.now() + 5_000).toISOString()
      }
    });
    expect(countBySecretKey.statusCode, countBySecretKey.payload).toBe(200);
    expect(countBySecretKey.json().count).toBe(1);
  }, 15_000);

  test("rejects HEAD, invalid query combinations, one-sided out-of-range dates, and foreign projectId", async () => {
    const headRes = await testServer.inject({
      method: "HEAD",
      url: "/api/v1/organization/audit-logs/export",
      headers: { authorization: `Bearer ${authToken}` }
    });
    expect(headRes.statusCode).toBe(404);

    const invalidFormat = await testServer.inject({
      method: "GET",
      url: "/api/v1/organization/audit-logs/export",
      headers: { authorization: `Bearer ${authToken}` },
      query: { format: "xml" }
    });
    expect(invalidFormat.statusCode).toBe(422);

    const oldStartOnly = await testServer.inject({
      method: "GET",
      url: "/api/v1/organization/audit-logs/export",
      headers: { authorization: `Bearer ${authToken}` },
      query: { startDate: "2020-01-01T00:00:00.000Z" }
    });
    expect(oldStartOnly.statusCode).toBe(422);

    const envWithoutProject = await testServer.inject({
      method: "GET",
      url: "/api/v1/organization/audit-logs/export",
      headers: { authorization: `Bearer ${authToken}` },
      query: { environment: "prod" }
    });
    expect(envWithoutProject.statusCode).toBe(422);

    const unsafeActor = await testServer.inject({
      method: "GET",
      url: "/api/v1/organization/audit-logs/export",
      headers: { authorization: `Bearer ${authToken}` },
      query: { actor: "user\u200bid" }
    });
    expect(unsafeActor.statusCode).toBe(422);

    const blankProject = await testServer.inject({
      method: "GET",
      url: "/api/v1/organization/audit-logs/export",
      headers: { authorization: `Bearer ${authToken}` },
      query: { projectId: "   " }
    });
    expect(blankProject.statusCode).toBe(422);

    const longSecretKey = await testServer.inject({
      method: "GET",
      url: "/api/v1/organization/audit-logs/export",
      headers: { authorization: `Bearer ${authToken}` },
      query: { projectId, secretKey: "K".repeat(300) }
    });
    expect(longSecretKey.statusCode).toBe(200);

    const invalidMetadataKey = await testServer.inject({
      method: "GET",
      url: "/api/v1/organization/audit-logs/export",
      headers: { authorization: `Bearer ${authToken}` },
      query: { eventMetadata: "bad-key=1" }
    });
    expect(invalidMetadataKey.statusCode).toBe(422);

    const unknownProject = await testServer.inject({
      method: "GET",
      url: "/api/v1/organization/audit-logs/export",
      headers: { authorization: `Bearer ${authToken}` },
      query: { projectId: "00000000-0000-4000-8000-000000000001" }
    });
    expect(unknownProject.statusCode).toBe(404);

    const otherOrg = await createIsolatedOrgAndProject("audit-log-export-other-org");
    try {
      const foreignProject = await testServer.inject({
        method: "GET",
        url: "/api/v1/organization/audit-logs/export",
        headers: { authorization: `Bearer ${authToken}` },
        query: { projectId: otherOrg.projectId }
      });
      expect(foreignProject.statusCode).toBe(403);
    } finally {
      await otherOrg.cleanup();
    }
  });

  test("paginates across the 1,000-row boundary in Postgres with equal microsecond timestamps", async () => {
    const db = getTestDb();
    const tag = "pg_cursor_tiebreak";
    const tieTimestamp = "2026-12-10T10:03:22.123456Z";
    const rows = Array.from({ length: 1005 }, (_, i) => {
      const id = `00000000-0000-4000-8000-${String(2000 - i).padStart(12, "0")}`;
      const isTied = i >= 998 && i <= 1002;
      const createdAt = isTied ? tieTimestamp : new Date(Date.UTC(2026, 11, 10, 10, 20, 0) - i * 1000).toISOString();
      return {
        id,
        actor: ActorType.USER,
        actorMetadata: JSON.stringify({ userId: "u-tie", email: "john.smith@example.com" }),
        ipAddress: "198.51.100.10",
        eventType: EventType.GET_SECRET,
        eventMetadata: JSON.stringify({ tag, seq: i }),
        userAgent: "e2e",
        userAgentType: "cli",
        createdAt,
        updatedAt: createdAt,
        orgId,
        projectId,
        projectName: "CursorTest"
      };
    });

    await db.batchInsert(TableName.AuditLog, rows, 250);
    const spy = spyOnAuditLogs();
    try {
      const res = await testServer.inject({
        method: "GET",
        url: "/api/v1/organization/audit-logs/export",
        headers: { authorization: `Bearer ${authToken}` },
        query: {
          projectId,
          eventMetadata: `tag=${tag}`,
          startDate: "2026-12-10T00:00:00.000Z",
          endDate: "2026-12-10T23:59:59.000Z",
          format: AuditLogExportFormat.Json
        }
      });
      expect(res.statusCode, res.payload).toBe(200);
      expect(res.headers[AUDIT_LOG_EXPORT_COUNT_HEADER.toLowerCase()]).toBe("1005");
      expect(res.headers[AUDIT_LOG_EXPORT_TRUNCATED_HEADER.toLowerCase()]).toBe("false");

      const exported = JSON.parse(res.payload) as Array<{ id: string }>;
      expect(exported).toHaveLength(1005);
      expect(new Set(exported.map((r) => r.id)).size).toBe(1005);
      const tiedIds = exported
        .map((r) => r.id)
        .filter((id) => rows.slice(998, 1003).some((row) => row.id === id));
      expect(tiedIds).toEqual(rows.slice(998, 1003).map((r) => r.id));

      const exportEvents = spy.events(EventType.EXPORT_AUDIT_LOGS);
      expect(exportEvents).toHaveLength(1);
      expect(exportEvents[0].event.metadata).toMatchObject({
        exportedCount: 1005,
        truncated: false,
        completed: true,
        filters: {
          eventMetadata: { tag }
        }
      });
    } finally {
      spy.restore();
      await db(TableName.AuditLog).where({ orgId, projectId }).whereRaw(`"eventMetadata"->>'tag' = ?`, [tag]).del();
    }
  });

  test("enforces role boundaries, machine identity access, plan restriction, and OpenAPI response headers", async () => {
    const createdUserIds: string[] = [];
    const secondProjectId = await createProject(authToken, "audit-log-export-second");
    try {
      const noAccessUser = await createUser("audit-export-no-access");
      createdUserIds.push(noAccessUser.userId);
      await addUserMembership({ userId: noAccessUser.userId, orgId, role: OrgMembershipRole.NoAccess });
      await addUserMembership({
        userId: noAccessUser.userId,
        orgId,
        projectId,
        role: ProjectMembershipRole.NoAccess
      });
      const noAccessToken = await createUserAccessToken({ userId: noAccessUser.userId, orgId });

      const noAccessOrgRes = await testServer.inject({
        method: "GET",
        url: "/api/v1/organization/audit-logs/export",
        headers: { authorization: `Bearer ${noAccessToken}` }
      });
      expect(noAccessOrgRes.statusCode).toBe(403);

      const noAccessProjRes = await testServer.inject({
        method: "GET",
        url: "/api/v1/organization/audit-logs/export",
        headers: { authorization: `Bearer ${noAccessToken}` },
        query: { projectId }
      });
      expect(noAccessProjRes.statusCode).toBe(403);

      const scopedUser = await createUser("audit-export-single-project");
      createdUserIds.push(scopedUser.userId);
      await addUserMembership({ userId: scopedUser.userId, orgId, role: OrgMembershipRole.NoAccess });
      await addUserMembership({
        userId: scopedUser.userId,
        orgId,
        projectId,
        role: ProjectMembershipRole.Admin
      });
      const scopedToken = await createUserAccessToken({ userId: scopedUser.userId, orgId });

      const scopedAllowed = await testServer.inject({
        method: "GET",
        url: "/api/v1/organization/audit-logs/export",
        headers: { authorization: `Bearer ${scopedToken}` },
        query: { projectId }
      });
      expect(scopedAllowed.statusCode, scopedAllowed.payload).toBe(200);

      const scopedOrgBlocked = await testServer.inject({
        method: "GET",
        url: "/api/v1/organization/audit-logs/export",
        headers: { authorization: `Bearer ${scopedToken}` }
      });
      expect(scopedOrgBlocked.statusCode).toBe(403);

      const scopedOtherProjBlocked = await testServer.inject({
        method: "GET",
        url: "/api/v1/organization/audit-logs/export",
        headers: { authorization: `Bearer ${scopedToken}` },
        query: { projectId: secondProjectId }
      });
      expect(scopedOtherProjBlocked.statusCode).toBe(403);

      const identity = await createIdentityActor({
        orgId,
        authToken,
        role: OrgMembershipRole.Member
      });
      const identityRes = await testServer.inject({
        method: "GET",
        url: "/api/v1/organization/audit-logs/export",
        headers: { authorization: `Bearer ${identity.authToken}` },
        query: { format: AuditLogExportFormat.Csv }
      });
      expect(identityRes.statusCode, identityRes.payload).toBe(200);

      const blockedIdentity = await createIdentityActor({
        orgId,
        authToken,
        role: OrgMembershipRole.NoAccess
      });
      const blockedIdentityRes = await testServer.inject({
        method: "GET",
        url: "/api/v1/organization/audit-logs/export",
        headers: { authorization: `Bearer ${blockedIdentity.authToken}` }
      });
      expect(blockedIdentityRes.statusCode).toBe(403);

      const restoreDisabledPlan = overrideLicenseFeatures({
        auditLogs: false,
        auditLogsRetentionDays: 0
      });
      try {
        const noPlanRes = await testServer.inject({
          method: "GET",
          url: "/api/v1/organization/audit-logs/export",
          headers: { authorization: `Bearer ${authToken}` }
        });
        expect(noPlanRes.statusCode).toBe(400);
      } finally {
        restoreDisabledPlan();
      }

      const spec = testServer.swagger() as {
        paths?: Record<string, { get?: { responses?: Record<string, { headers?: Record<string, unknown> }> } }>;
      };
      const exportHeaders = spec.paths?.["/api/v1/organization/audit-logs/export"]?.get?.responses?.["200"]?.headers;
      expect(exportHeaders).toMatchObject({
        [AUDIT_LOG_EXPORT_COUNT_HEADER]: {
          description: expect.any(String),
          schema: { type: "integer" }
        },
        [AUDIT_LOG_EXPORT_TRUNCATED_HEADER]: {
          description: expect.any(String),
          schema: { type: "boolean" }
        }
      });
    } finally {
      await deleteUsers(createdUserIds);
    }
  });
});
