import type { TAuditLogs } from "@app/db/schemas";
import { RuleViolationError } from "@app/domains/lib/errors";
import { EventType } from "@app/domains/platform/audit-log-core/ce/module";
import { FakeProjectsService } from "@app/domains/platform/projects/ce/testing/fake-projects-service";

import { InMemoryAuditLogStore } from "../../testing/in-memory-audit-log-store";
import type { TClickHouseAuditLogReader } from "../dependencies";
import { AuditLogAnalyticsService } from "./service";

const query = {
  orgId: "org-1",
  projectId: "p1",
  eventTypes: [EventType.GET_SECRET],
  startDate: "2026-12-01T00:00:00.000Z",
  endDate: "2026-12-02T00:00:00.000Z"
};

const clickHouseReader = () => {
  const countProjectEventsByDateAndActor = vi.fn(async () => []);
  const reader: TClickHouseAuditLogReader = {
    backend: "clickhouse",
    find: async () => [],
    countMatches: async () => 0,
    openBatches: () => ({ next: async () => [] }),
    countProjectEventsByDateAndActor,
    countProjectEventsByAuthMethod: async () => [],
    countOrgEventsByDate: async () => [{ date: "2026-12-01", count: 3 }],
    countOrgIdentityEventsByAuthMethod: async () => []
  };
  return { reader, countProjectEventsByDateAndActor };
};

describe("AuditLogAnalyticsService", () => {
  test("should count from Postgres and refuse org-wide counts when ClickHouse is not configured", async () => {
    // Setup
    const postgres = new InMemoryAuditLogStore();
    const countByAuthMethod = vi.spyOn(postgres, "countProjectEventsByAuthMethod");
    const service = new AuditLogAnalyticsService(postgres, null, new FakeProjectsService());

    // Action
    await service.countProjectEventsByAuthMethod(query);
    const orgCount = service.countOrgEventsByDate(query);

    // Assert
    expect(service.supportsOrgWideCounts()).toBe(false);
    expect(countByAuthMethod).toHaveBeenCalledWith(query);
    await expect(orgCount).rejects.toThrow(RuleViolationError);
  });

  test("should count everything from ClickHouse when it stores the logs", async () => {
    // Setup
    const clickHouse = clickHouseReader();
    const service = new AuditLogAnalyticsService(clickHouse.reader, clickHouse.reader, new FakeProjectsService());

    // Action
    await service.countProjectEventsByDateAndActor(query);
    const orgCounts = await service.countOrgEventsByDate(query);

    // Assert
    expect(service.supportsOrgWideCounts()).toBe(true);
    expect(clickHouse.countProjectEventsByDateAndActor).toHaveBeenCalledWith(query);
    expect(orgCounts).toEqual([{ date: "2026-12-01", count: 3 }]);
  });

  test("should count projects from Postgres and the org from ClickHouse when ClickHouse is configured but does not store the logs", async () => {
    // Setup
    const postgres = new InMemoryAuditLogStore();
    const countByDateAndActor = vi.spyOn(postgres, "countProjectEventsByDateAndActor");
    const clickHouse = clickHouseReader();
    const service = new AuditLogAnalyticsService(postgres, clickHouse.reader, new FakeProjectsService());

    // Action
    await service.countProjectEventsByDateAndActor(query);
    const orgCounts = await service.countOrgEventsByDate(query);

    // Assert
    expect(service.supportsOrgWideCounts()).toBe(true);
    expect(countByDateAndActor).toHaveBeenCalledWith(query);
    expect(clickHouse.countProjectEventsByDateAndActor).not.toHaveBeenCalled();
    expect(orgCounts).toEqual([{ date: "2026-12-01", count: 3 }]);
  });

  test("should list a project's events of the given types, newest first, up to the limit", async () => {
    // Setup
    const postgres = new InMemoryAuditLogStore();
    const row = (eventType: string, createdAt: string): TAuditLogs => ({
      id: crypto.randomUUID(),
      actor: "user",
      actorMetadata: {},
      ipAddress: null,
      eventType,
      eventMetadata: {},
      userAgent: null,
      userAgentType: null,
      expiresAt: null,
      createdAt: new Date(createdAt),
      updatedAt: new Date(createdAt),
      orgId: "org-1",
      projectId: "p1",
      projectName: null
    });
    const first = row(EventType.GET_SECRET, "2026-12-01T01:00:00.000Z");
    const second = row(EventType.GET_SECRET, "2026-12-01T02:00:00.000Z");
    const third = row(EventType.GET_SECRET, "2026-12-01T03:00:00.000Z");
    await postgres.insertBatch([first, second, third, row(EventType.CREATE_SECRET, "2026-12-01T04:00:00.000Z")]);
    const service = new AuditLogAnalyticsService(postgres, null, new FakeProjectsService());

    // Action
    const logs = await service.listProjectEvents({ ...query, limit: 2 });

    // Assert
    expect(logs.map((log) => log.id)).toEqual([third.id, second.id]);
  });
});
