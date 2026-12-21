import type { Readable } from "node:stream";

import { beforeEach, describe, expect, test, vi } from "vitest";

import { TAuditLogs } from "@app/db/schemas";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { ActorType } from "@app/lib/auth/actor-types";
import { BadRequestError, GatewayTimeoutError } from "@app/lib/errors";

import { AuditLogEventClass } from "./audit-log-event-classes";
import {
  AUDIT_LOG_EXPORT_BATCH_SIZE,
  AUDIT_LOG_EXPORT_FORMATTERS,
  AUDIT_LOG_EXPORT_MAX_ROWS,
  AuditLogExportFormat,
  buildAuditLogExportFilename
} from "./audit-log-export-fns";
import { auditLogServiceFactory } from "./audit-log-service";
import { EventType, TAuditLogBatchCursor, TAuditLogRow } from "./audit-log-types";

const appCfg = { CLICKHOUSE_AUDIT_LOG_ENABLED: false };

vi.mock("@app/lib/config/env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/config/env")>()),
  getConfig: () => appCfg
}));

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

const actor = { org: { id: "org-1" } } as never;
const baseFilter = {
  startDate: "2026-12-01T00:00:00.000Z",
  endDate: "2026-12-02T00:00:00.000Z",
  eventType: [EventType.CREATE_SECRET]
};

const readStream = async (stream: Readable): Promise<string> => {
  let out = "";
  for await (const chunk of stream) {
    out += String(chunk);
  }
  return out;
};

const makeRawRow = (index: number, createdAtOverride?: Date): TAuditLogs => {
  const createdAt = createdAtOverride ?? new Date(Date.UTC(2026, 11, 1, 12, 0, 0) - index * 1000);
  const descendingSuffix = String(999_999 - index).padStart(12, "0");
  return {
    id: `00000000-0000-4000-8000-${descendingSuffix}`,
    actor: ActorType.USER,
    actorMetadata: { userId: "user-1", email: "john.smith@example.com" },
    ipAddress: "198.51.100.10",
    eventType: EventType.CREATE_SECRET,
    eventMetadata: { secretKey: `SECRET_${index}`, environment: "prod" },
    userAgent: "Mozilla/5.0",
    userAgentType: "web",
    createdAt,
    updatedAt: createdAt,
    orgId: "org-1",
    projectId: "proj-1",
    projectName: "Core",
    expiresAt: null
  };
};

const sliceByCursor = (dataset: TAuditLogs[], limit: number, cursor?: TAuditLogBatchCursor) => {
  const filtered = cursor
    ? dataset.filter((row) => {
        const ts = row.createdAt.toISOString();
        return ts < cursor.createdAt || (ts === cursor.createdAt && row.id < cursor.id);
      })
    : dataset;
  const rows = filtered.slice(0, limit);
  const last = rows[rows.length - 1];
  return {
    rows,
    nextCursor: last ? { createdAt: last.createdAt.toISOString(), id: last.id } : null
  };
};

type TPgBatchFn = (
  arg: { limit: number; cursor?: TAuditLogBatchCursor; timeoutMs: number },
  dbNode: unknown
) => Promise<{ rows: TAuditLogs[]; nextCursor: TAuditLogBatchCursor | null }>;

type TChBatchFn = (arg: {
  limit: number;
  cursor?: TAuditLogBatchCursor;
  timeoutMs: number;
  projectNameCache: Map<string, string | null>;
}) => Promise<{ rows: TAuditLogs[]; nextCursor: TAuditLogBatchCursor | null }>;

const createHarness = () => {
  const pinnedReader = { tag: "replica-a" };
  const getExportReader = vi.fn(() => pinnedReader);
  const findBatch = vi.fn<TPgBatchFn>(async () => ({ rows: [], nextCursor: null }));
  const clickHouseFindBatch = vi.fn<TChBatchFn>(async () => ({ rows: [], nextCursor: null }));
  const assert = vi.fn();
  const licenseService = new FakeLicenseService();
  licenseService.setPlan("org-1", { auditLogs: true });

  const service = auditLogServiceFactory({
    auditLogDAL: { getExportReader, findBatch } as never,
    clickhouseAuditLogDAL: { findBatch: clickHouseFindBatch } as never,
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

  return {
    service,
    pinnedReader,
    findBatch,
    clickHouseFindBatch,
    assert,
    licenseService
  };
};

describe("audit log export formatters", () => {
  test("escapes CSV cells and resolves ACME account and KMIP server actor labels", () => {
    const baseRow = {
      id: "log-1",
      orgId: "org-1",
      projectId: "proj-1",
      projectName: "=SUM(A1)",
      ipAddress: "+cmd",
      userAgent: 'hello, "world"\nline2',
      userAgentType: "-cli",
      createdAt: new Date("2026-12-01T10:00:00.000Z"),
      updatedAt: new Date("2026-12-01T10:00:00.000Z"),
      expiresAt: null,
      event: { type: EventType.CREATE_SECRET, class: AuditLogEventClass.Management, metadata: { secretKey: "DB_URL" } }
    };

    const formulaRow: TAuditLogRow = {
      ...baseRow,
      id: "@evil",
      actor: { type: ActorType.USER, metadata: { userId: "\tuser-1", email: "john.smith@example.com" } }
    };
    const acmeRow: TAuditLogRow = {
      ...baseRow,
      projectName: null,
      actor: { type: ActorType.ACME_ACCOUNT, metadata: { profileId: "profile-1", accountId: "account-2" } }
    };
    const kmipRow: TAuditLogRow = {
      ...baseRow,
      id: "log-2",
      actor: { type: ActorType.KMIP_SERVER, metadata: { kmipServerId: "kmip-9" } }
    };

    const csvFmt = AUDIT_LOG_EXPORT_FORMATTERS[AuditLogExportFormat.Csv];
    const formulaCsv = csvFmt.formatRow(formulaRow, 0);
    expect(formulaCsv).toContain("'@evil,");
    expect(formulaCsv).toContain(",'=SUM(A1),");
    expect(formulaCsv).toContain(",'+cmd,");
    expect(formulaCsv).toContain(",'-cli,");
    expect(formulaCsv).toContain(",'\tuser-1,");
    expect(formulaCsv).toContain('"hello, ""world""\nline2"');

    const acmeCsv = csvFmt.formatRow(acmeRow, 1);
    expect(acmeCsv).toContain(",proj-1,,create-secret,");
    expect(acmeCsv).toContain(",acmeAccount,account-2,account-2,");

    const kmipCsv = csvFmt.formatRow(kmipRow, 2);
    expect(kmipCsv).toContain(",kmipServer,kmip-9,kmip-9,");
    expect(buildAuditLogExportFilename(AuditLogExportFormat.Csv, new Date("2026-12-18T00:00:00.000Z"))).toBe(
      "audit-logs-2026-12-18.csv"
    );
  });
});

describe("exportAuditLogs", () => {
  beforeEach(() => {
    appCfg.CLICKHOUSE_AUDIT_LOG_ENABLED = false;
  });

  test("spools cursor-paginated Postgres batches on one pinned reader including equal-timestamp tie breaks", async () => {
    const { service, pinnedReader, findBatch } = createHarness();
    const sharedTs = new Date(Date.UTC(2026, 11, 1, 12, 0, 0) - 999 * 1000);
    const dataset = Array.from({ length: 1002 }, (_, i) =>
      makeRawRow(i, i === 999 || i === 1000 ? sharedTs : undefined)
    );
    findBatch.mockImplementation(async ({ limit, cursor }) => sliceByCursor(dataset, limit, cursor));

    const result = await service.exportAuditLogs({
      actor,
      filter: baseFilter,
      format: AuditLogExportFormat.Json
    });
    const parsed = JSON.parse(await readStream(result.stream)) as Array<{ id: string }>;

    expect(findBatch).toHaveBeenCalledTimes(2);
    expect(findBatch.mock.calls[0][1]).toBe(pinnedReader);
    expect(findBatch.mock.calls[1][1]).toBe(pinnedReader);
    expect(findBatch.mock.calls[1][0].cursor).toEqual({
      createdAt: sharedTs.toISOString(),
      id: dataset[999].id
    });
    expect(result.exportedCount).toBe(1002);
    expect(result.truncated).toBe(false);
    expect(parsed.map((row) => row.id)).toEqual(dataset.map((row) => row.id));
  });

  test("honors requested limit for exact-cap vs truncated detection", async () => {
    const { service, findBatch } = createHarness();

    const runWithSize = async (totalRows: number) => {
      findBatch.mockReset();
      const dataset = Array.from({ length: totalRows }, (_, i) => makeRawRow(i));
      findBatch.mockImplementation(async ({ limit, cursor }) => sliceByCursor(dataset, limit, cursor));
      const res = await service.exportAuditLogs({
        actor,
        filter: baseFilter,
        format: AuditLogExportFormat.Csv
      });
      const body = await readStream(res.stream);
      return { res, lineCount: body.trim().split("\n").length };
    };

    const overCap = await runWithSize(AUDIT_LOG_EXPORT_MAX_ROWS + 1);
    expect(overCap.res.exportedCount).toBe(AUDIT_LOG_EXPORT_MAX_ROWS);
    expect(overCap.res.truncated).toBe(true);
    expect(overCap.lineCount).toBe(AUDIT_LOG_EXPORT_MAX_ROWS + 1);
    expect(findBatch.mock.calls[findBatch.mock.calls.length - 1][0].limit).toBe(AUDIT_LOG_EXPORT_BATCH_SIZE + 1);

    const exactCap = await runWithSize(AUDIT_LOG_EXPORT_MAX_ROWS);
    expect(exactCap.res.exportedCount).toBe(AUDIT_LOG_EXPORT_MAX_ROWS);
    expect(exactCap.res.truncated).toBe(false);
    expect(exactCap.lineCount).toBe(AUDIT_LOG_EXPORT_MAX_ROWS + 1);
  });

  test("reuses ClickHouse projectNameCache and cursor across batches", async () => {
    appCfg.CLICKHOUSE_AUDIT_LOG_ENABLED = true;
    const { service, findBatch, clickHouseFindBatch } = createHarness();
    const batch1 = Array.from({ length: AUDIT_LOG_EXPORT_BATCH_SIZE }, (_, i) => makeRawRow(i));
    const cursor1 = { createdAt: "2026-12-01 11:43:21.000000", id: batch1[batch1.length - 1].id };
    clickHouseFindBatch
      .mockResolvedValueOnce({ rows: batch1, nextCursor: cursor1 })
      .mockResolvedValueOnce({ rows: [makeRawRow(1000)], nextCursor: null });

    const res = await service.exportAuditLogs({ actor, filter: baseFilter, format: AuditLogExportFormat.Json });
    const parsed = JSON.parse(await readStream(res.stream)) as unknown[];

    expect(findBatch).not.toHaveBeenCalled();
    expect(clickHouseFindBatch).toHaveBeenCalledTimes(2);
    expect(clickHouseFindBatch.mock.calls[1][0].cursor).toEqual(cursor1);
    expect(clickHouseFindBatch.mock.calls[1][0].projectNameCache).toBe(
      clickHouseFindBatch.mock.calls[0][0].projectNameCache
    );
    expect(res.exportedCount).toBe(1001);
    expect(parsed).toHaveLength(1001);
  });

  test("stops fetching and cleans up when client disconnects during batch reads", async () => {
    const { service, findBatch } = createHarness();
    const batch1 = Array.from({ length: AUDIT_LOG_EXPORT_BATCH_SIZE }, (_, i) => makeRawRow(i));
    const controller = new AbortController();
    findBatch
      .mockResolvedValueOnce({
        rows: batch1,
        nextCursor: { createdAt: "2026-12-01T11:43:21.000000Z", id: batch1[batch1.length - 1].id }
      })
      .mockImplementationOnce(async () => {
        controller.abort();
        return { rows: [makeRawRow(1000)], nextCursor: null };
      });

    const res = await service.exportAuditLogs({
      actor,
      filter: baseFilter,
      format: AuditLogExportFormat.Json,
      signal: controller.signal
    });
    expect(await readStream(res.stream)).toBe("");
    expect(res.exportedCount).toBe(0);
    expect(findBatch).toHaveBeenCalledTimes(2);
  });

  test("handles short file writes without dropping bytes", async () => {
    const fsMod = await import("node:fs/promises");
    const openSpy = vi.spyOn(fsMod.default, "open");
    const realOpen = fsMod.default.open.bind(fsMod.default);
    openSpy.mockImplementationOnce(async (...args) => {
      const handle = await realOpen(...args);
      const realWrite = handle.write.bind(handle);
      let shortened = false;
      vi.spyOn(handle, "write").mockImplementation((async (
        buf: Buffer,
        offset?: number,
        length?: number,
        position?: number | null
      ) => {
        if (!shortened && Buffer.isBuffer(buf) && (length ?? buf.length) > 10) {
          shortened = true;
          return realWrite(buf, offset ?? 0, 5, position ?? null);
        }
        return realWrite(buf, offset, length, position);
      }) as typeof handle.write);
      return handle;
    });

    try {
      const { service, findBatch } = createHarness();
      const dataset = [makeRawRow(0), makeRawRow(1)];
      findBatch.mockResolvedValueOnce({ rows: dataset, nextCursor: null });
      const res = await service.exportAuditLogs({
        actor,
        filter: baseFilter,
        format: AuditLogExportFormat.Csv
      });
      const lines = (await readStream(res.stream)).trim().split("\n");
      expect(res.exportedCount).toBe(2);
      expect(lines).toHaveLength(3);
    } finally {
      openSpy.mockRestore();
    }
  });

  test("refuses empty intersection without querying storage, missing plan, missing permission, or mid-loop deadline", async () => {
    const { service, findBatch, clickHouseFindBatch, assert, licenseService } = createHarness();

    const empty = await service.exportAuditLogs({
      actor,
      filter: { ...baseFilter, eventClass: [AuditLogEventClass.Authorization], eventType: [EventType.GET_SECRETS] },
      format: AuditLogExportFormat.Json
    });
    expect(JSON.parse(await readStream(empty.stream))).toEqual([]);
    expect(findBatch).not.toHaveBeenCalled();
    expect(clickHouseFindBatch).not.toHaveBeenCalled();

    licenseService.setPlan("org-1", { auditLogs: false });
    await expect(
      service.exportAuditLogs({ actor, filter: baseFilter, format: AuditLogExportFormat.Json })
    ).rejects.toThrow(BadRequestError);

    licenseService.setPlan("org-1", { auditLogs: true });
    assert.mockImplementationOnce(() => {
      throw new Error("forbidden");
    });
    await expect(
      service.exportAuditLogs({ actor, filter: baseFilter, format: AuditLogExportFormat.Csv })
    ).rejects.toThrow("forbidden");

    let clock = 1_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => clock);
    const batch1 = Array.from({ length: AUDIT_LOG_EXPORT_BATCH_SIZE }, (_, i) => makeRawRow(i));
    findBatch
      .mockResolvedValueOnce({
        rows: batch1,
        nextCursor: { createdAt: batch1[batch1.length - 1].createdAt.toISOString(), id: batch1[batch1.length - 1].id }
      })
      .mockImplementationOnce(async () => {
        clock += 70_000;
        return { rows: [makeRawRow(1000)], nextCursor: null };
      });
    try {
      await expect(
        service.exportAuditLogs({ actor, filter: baseFilter, format: AuditLogExportFormat.Json })
      ).rejects.toThrow(GatewayTimeoutError);
      expect(findBatch).toHaveBeenCalledTimes(2);
    } finally {
      nowSpy.mockRestore();
    }
  });
});
