import { beforeEach, describe, expect, test, vi } from "vitest";

import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { BadRequestError } from "@app/lib/errors";

import { AuditLogEventClass } from "./audit-log-event-classes";
import { auditLogServiceFactory } from "./audit-log-service";
import { EventType } from "./audit-log-types";

const appCfg = { CLICKHOUSE_AUDIT_LOG_ENABLED: false };

vi.mock("@app/lib/config/env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/config/env")>()),
  getConfig: () => appCfg
}));

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

const actor = { org: { id: "org-1" } } as never;

const filter = {
  startDate: "2026-12-01T00:00:00.000Z",
  endDate: "2026-12-02T00:00:00.000Z",
  eventType: [EventType.CREATE_SECRET]
};

const createHarness = () => {
  const countMatches = vi.fn(async () => ({ count: 105, truncated: false }));
  const clickHouseCountMatches = vi.fn(async () => ({ count: 10_000, truncated: true }));
  const assert = vi.fn();
  const licenseService = new FakeLicenseService();
  licenseService.setPlan("org-1", { auditLogs: true });

  const service = auditLogServiceFactory({
    auditLogDAL: { countMatches } as never,
    clickhouseAuditLogDAL: { countMatches: clickHouseCountMatches } as never,
    orgPermissionService: { getOrgPermission: async () => ({ assert }) } as never,
    projectPermissionService: {} as never,
    auditLogQueue: {} as never,
    auditLogSettingsService: {} as never,
    licenseService,
    instanceConfigService: {} as never,
    queueService: { start: vi.fn(), queue: vi.fn() } as never,
    keyStore: {} as never,
    smtpService: {} as never,
    userDAL: {} as never,
    inAppNotificationService: {} as never,
    certificateDAL: {} as never,
    certificateRequestDAL: {} as never
  });

  return { service, countMatches, clickHouseCountMatches, assert, licenseService };
};

describe("countAuditLogs", () => {
  beforeEach(() => {
    appCfg.CLICKHOUSE_AUDIT_LOG_ENABLED = false;
  });

  test("returns the postgres count for the caller's org", async () => {
    const { service, countMatches, clickHouseCountMatches } = createHarness();

    const result = await service.countAuditLogs({ actor, filter });

    expect(result).toEqual({ count: 105, truncated: false });
    expect(clickHouseCountMatches).not.toHaveBeenCalled();
    expect(countMatches).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: "org-1",
        startDate: filter.startDate,
        endDate: filter.endDate,
        eventType: [EventType.CREATE_SECRET]
      })
    );
  });

  test("returns the capped clickhouse count when clickhouse is enabled", async () => {
    appCfg.CLICKHOUSE_AUDIT_LOG_ENABLED = true;
    const { service, countMatches, clickHouseCountMatches } = createHarness();

    const result = await service.countAuditLogs({ actor, filter });

    expect(result).toEqual({ count: 10_000, truncated: true });
    expect(countMatches).not.toHaveBeenCalled();
    expect(clickHouseCountMatches).toHaveBeenCalledOnce();
  });

  test("returns zero when the event class matches none of the event types", async () => {
    const { service, countMatches } = createHarness();

    const result = await service.countAuditLogs({
      actor,
      filter: {
        ...filter,
        eventClass: [AuditLogEventClass.Authorization],
        eventType: [EventType.GET_SECRETS]
      }
    });

    expect(result).toEqual({ count: 0, truncated: false });
    expect(countMatches).not.toHaveBeenCalled();
  });

  test("refuses the count when the plan has no audit logs", async () => {
    const { service, countMatches, licenseService } = createHarness();
    licenseService.setPlan("org-1", { auditLogs: false });

    await expect(service.countAuditLogs({ actor, filter })).rejects.toThrow(BadRequestError);
    expect(countMatches).not.toHaveBeenCalled();
  });

  test("does not count when the caller cannot read audit logs", async () => {
    const { service, countMatches, assert } = createHarness();
    assert.mockImplementation(() => {
      throw new Error("nope");
    });

    await expect(service.countAuditLogs({ actor, filter })).rejects.toThrow("nope");
    expect(countMatches).not.toHaveBeenCalled();
  });
});
