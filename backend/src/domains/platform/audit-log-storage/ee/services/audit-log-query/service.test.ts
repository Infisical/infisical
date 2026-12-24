import type { Readable } from "node:stream";

import { ProjectType, type TAuditLogs } from "@app/db/schemas";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { DependencyTimeoutError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { AuditLogEventClass, EventType } from "@app/domains/platform/audit-log-core/ce/module";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { FakeProjectsService } from "@app/domains/platform/projects/ce/testing/fake-projects-service";
import { ActorType } from "@app/lib/auth/actor-types";

import type { TAuditLogFilterResolver, TMetadataScope, TProjectAuditLogScope } from "../../../ce/services/dependencies";
import { AuditLogExport, AuditLogExportFormat } from "../../models/audit-log-export";
import { InMemoryAuditLogExportFiles } from "../../testing/in-memory-audit-log-export-files";
import { InMemoryAuditLogStore } from "../../testing/in-memory-audit-log-store";
import type { TAuditLogReader, TAuditLogView } from "../dependencies";
import { AuditLogQueryService } from "./service";

const ORG_ID = "org-1";
const PROJECT_ID = "p1";
const PAM_PROJECT_ID = "pam-1";

const actor = {
  principal: { type: ActorType.USER, id: "user-1", authMethod: null },
  org: { id: ORG_ID, rootOrgId: ORG_ID, parentOrgId: ORG_ID, shouldUseNewPrivilegeSystem: true }
} as unknown as TActorContext;

const range = { startDate: "2026-12-01T00:00:00.000Z", endDate: "2026-12-02T00:00:00.000Z" };

const logRow = (overrides: Partial<TAuditLogs> = {}): TAuditLogs => {
  const createdAt = new Date("2026-12-01T12:00:00.000Z");
  return {
    id: crypto.randomUUID(),
    actor: ActorType.USER,
    actorMetadata: { userId: "user-1" },
    ipAddress: "10.0.0.1",
    eventType: EventType.CREATE_SECRET,
    eventMetadata: { secretKey: "KEY" },
    userAgent: null,
    userAgentType: null,
    expiresAt: null,
    createdAt,
    updatedAt: createdAt,
    orgId: ORG_ID,
    projectId: PROJECT_ID,
    projectName: "Project",
    ...overrides
  };
};

const createHarness = ({ reader }: { reader?: TAuditLogReader } = {}) => {
  const store = new InMemoryAuditLogStore();
  const projectsService = new FakeProjectsService();
  projectsService.rows.set(PROJECT_ID, {
    id: PROJECT_ID,
    name: "Project",
    slug: "project",
    orgId: ORG_ID,
    type: ProjectType.SecretManager
  });
  projectsService.rows.set(PAM_PROJECT_ID, {
    id: PAM_PROJECT_ID,
    name: "PAM",
    slug: "pam",
    orgId: ORG_ID,
    type: ProjectType.PAM
  });
  const orgAssert = vi.fn();
  const orgPermissionService = { getOrgPermission: vi.fn(async () => ({ assert: orgAssert })) };
  const licenseService = new FakeLicenseService().setPlan(ORG_ID, { auditLogs: true });
  const resolveStandardScope = vi.fn<TProjectAuditLogScope["resolveScope"]>(async () => null);
  const pamScope: TMetadataScope = { anyOf: [{ kind: "value", key: "accountId", values: ["a1"] }] };
  const resolvePamScope = vi.fn<TProjectAuditLogScope["resolveScope"]>(async () => pamScope);
  const certificateScope: TMetadataScope = { anyOf: [{ kind: "value", key: "certificateId", values: ["c1"] }] };
  const resolveCertificate = vi.fn<TAuditLogFilterResolver["resolve"]>(async () => certificateScope);
  const effectiveReader = reader ?? store;
  const exportFiles = new InMemoryAuditLogExportFiles();
  const find = vi.spyOn(effectiveReader, "find");
  const countMatches = vi.spyOn(effectiveReader, "countMatches");

  const service = new AuditLogQueryService(
    effectiveReader,
    projectsService,
    orgPermissionService as never,
    licenseService,
    new Map([[ProjectType.PAM, { resolveScope: resolvePamScope }]]),
    { resolveScope: resolveStandardScope },
    { resolve: resolveCertificate },
    exportFiles
  );
  return {
    service,
    store,
    projectsService,
    exportFiles,
    find,
    countMatches,
    orgAssert,
    licenseService,
    resolveStandardScope,
    resolvePamScope,
    pamScope,
    resolveCertificate,
    certificateScope
  };
};

describe("AuditLogQueryService.countAuditLogs", () => {
  test("should count the caller's org's matches", async () => {
    // Setup
    const { service, store } = createHarness();
    await store.insertBatch([logRow(), logRow(), logRow({ orgId: "org-2" })]);

    // Action
    const count = await service.countAuditLogs({ actor, filter: { ...range, eventType: [EventType.CREATE_SECRET] } });

    // Assert
    expect(count).toEqual({ count: 2, truncated: false });
  });

  test("should count up to the cap and say the count was cut there", async () => {
    // Setup
    const { service, countMatches } = createHarness();
    countMatches.mockResolvedValueOnce(10_001);

    // Action
    const count = await service.countAuditLogs({ actor, filter: range });

    // Assert
    expect(countMatches).toHaveBeenCalledWith(expect.anything(), 10_001);
    expect(count).toEqual({ count: 10_000, truncated: true });
  });

  test("should answer zero without reading when the event class matches none of the event types", async () => {
    // Setup
    const { service, countMatches } = createHarness();

    // Action
    const count = await service.countAuditLogs({
      actor,
      filter: { ...range, eventClass: [AuditLogEventClass.Authorization], eventType: [EventType.GET_SECRETS] }
    });

    // Assert
    expect(count).toEqual({ count: 0, truncated: false });
    expect(countMatches).not.toHaveBeenCalled();
  });

  test("should refuse the count when the plan has no audit logs", async () => {
    // Setup
    const { service, countMatches, licenseService } = createHarness();
    licenseService.setPlan(ORG_ID, { auditLogs: false });

    // Action
    const result = service.countAuditLogs({ actor, filter: range });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({
        message: "Failed to count audit logs due to plan restriction. Upgrade your plan to view audit logs."
      })
    );
    expect(countMatches).not.toHaveBeenCalled();
  });

  test("should not count when the caller can't read the org's audit logs", async () => {
    // Setup
    const { service, countMatches, orgAssert } = createHarness();
    orgAssert.mockImplementation(() => {
      throw new PermissionDeniedError({ message: "nope" });
    });

    // Action
    const result = service.countAuditLogs({ actor, filter: range });

    // Assert
    await expect(result).rejects.toThrow("nope");
    expect(countMatches).not.toHaveBeenCalled();
  });
});

describe("AuditLogQueryService.listAuditLogs", () => {
  test("should list newest first with the event's class and the actor split out", async () => {
    // Setup
    const { service, store } = createHarness();
    const older = logRow({ createdAt: new Date("2026-12-01T01:00:00.000Z") });
    const newer = logRow({ createdAt: new Date("2026-12-01T02:00:00.000Z"), eventType: EventType.USER_LOGIN });
    await store.insertBatch([older, newer]);

    // Action
    const logs = await service.listAuditLogs({ actor, filter: { ...range, limit: 20 } });

    // Assert
    expect(logs.map((log) => log.id)).toEqual([newer.id, older.id]);
    expect(logs[0]).toEqual({
      id: newer.id,
      ipAddress: "10.0.0.1",
      userAgent: null,
      userAgentType: null,
      expiresAt: null,
      createdAt: newer.createdAt,
      updatedAt: newer.createdAt,
      orgId: ORG_ID,
      projectId: PROJECT_ID,
      projectName: "Project",
      event: { type: EventType.USER_LOGIN, class: AuditLogEventClass.Authentication, metadata: newer.eventMetadata },
      actor: { type: ActorType.USER, metadata: newer.actorMetadata }
    });
  });

  test("should refuse the list with the list's plan refusal", async () => {
    // Setup
    const { service, licenseService, find } = createHarness();
    licenseService.setPlan(ORG_ID, { auditLogs: false });

    // Action
    const result = service.listAuditLogs({ actor, filter: { ...range, limit: 20 } });

    // Assert
    await expect(result).rejects.toThrow(
      "Failed to list audit logs due to plan restriction. Upgrade your plan to view audit logs."
    );
    expect(find).not.toHaveBeenCalled();
  });

  test("should refuse an actor id filter for an actor type that records no id", async () => {
    // Setup
    const { service } = createHarness();

    // Action
    const result = service.listAuditLogs({
      actor,
      filter: { ...range, limit: 20, actorType: ActorType.PLATFORM, auditLogActorId: "x" }
    });

    // Assert
    await expect(result).rejects.toThrow("Actor type 'platform' does not support filtering by actor ID");
  });

  test("should check a project read through the standard view, not the org permission", async () => {
    // Setup
    const { service, resolveStandardScope, orgAssert } = createHarness();

    // Action
    await service.listAuditLogs({ actor, filter: { ...range, limit: 20, projectId: PROJECT_ID } });

    // Assert
    expect(resolveStandardScope).toHaveBeenCalledWith({ actor, projectId: PROJECT_ID });
    expect(orgAssert).not.toHaveBeenCalled();
  });

  test("should narrow a project read to the scope its type's view resolves", async () => {
    // Setup
    const { service, resolvePamScope, pamScope, resolveStandardScope, find } = createHarness();

    // Action
    await service.listAuditLogs({ actor, filter: { ...range, limit: 20, projectId: PAM_PROJECT_ID } });

    // Assert
    expect(resolvePamScope).toHaveBeenCalledWith({ actor, projectId: PAM_PROJECT_ID });
    expect(resolveStandardScope).not.toHaveBeenCalled();
    expect(find.mock.calls[0][0].scopes).toEqual([pamScope]);
  });

  test("should check a project that doesn't exist through the standard view", async () => {
    // Setup
    const { service, resolveStandardScope } = createHarness();

    // Action
    await service.listAuditLogs({ actor, filter: { ...range, limit: 20, projectId: "missing" } });

    // Assert
    expect(resolveStandardScope).toHaveBeenCalledWith({ actor, projectId: "missing" });
  });

  test("should add the certificate's scope to the view's", async () => {
    // Setup
    const { service, pamScope, resolveCertificate, certificateScope, find } = createHarness();

    // Action
    await service.listAuditLogs({
      actor,
      filter: { ...range, limit: 20, projectId: PAM_PROJECT_ID, certificate: "example.com" }
    });

    // Assert
    expect(resolveCertificate).toHaveBeenCalledWith({
      orgId: ORG_ID,
      projectId: PAM_PROJECT_ID,
      value: "example.com"
    });
    expect(find.mock.calls[0][0].scopes).toEqual([pamScope, certificateScope]);
  });

  test("should not resolve the certificate when the event classes match nothing", async () => {
    // Setup
    const { service, resolveCertificate } = createHarness();

    // Action
    const logs = await service.listAuditLogs({
      actor,
      filter: {
        ...range,
        limit: 20,
        certificate: "example.com",
        eventClass: [AuditLogEventClass.Authorization],
        eventType: [EventType.GET_SECRETS]
      }
    });

    // Assert
    expect(logs).toEqual([]);
    expect(resolveCertificate).not.toHaveBeenCalled();
  });

  test("should name the projects of logs read from ClickHouse, deleted ones included", async () => {
    // Setup
    const clickHouse: TAuditLogReader = {
      backend: "clickhouse",
      find: async () => {
        const { updatedAt: _updatedAt, ...log } = logRow({ projectName: null });
        return [log];
      },
      countMatches: async () => 0,
      openBatches: () => ({ next: async () => [] }),
      countProjectEventsByDateAndActor: async () => [],
      countProjectEventsByAuthMethod: async () => []
    };
    const { service } = createHarness({ reader: clickHouse });

    // Action
    const logs = await service.listAuditLogs({ actor, filter: { ...range, limit: 20 } });

    // Assert
    expect(logs[0].projectName).toBe("Project");
  });
});

const readStream = async (stream: Readable): Promise<string> => {
  let out = "";
  for await (const chunk of stream) {
    out += String(chunk);
  }
  return out;
};

// Ids fall as the index rises, so newest first with ties broken by id is index order.
const exportRow = (index: number, createdAt?: Date) =>
  logRow({
    id: `00000000-0000-4000-8000-${String(999_999 - index).padStart(12, "0")}`,
    createdAt: createdAt ?? new Date(Date.UTC(2026, 11, 1, 12, 0, 0) - index * 1000),
    eventMetadata: { secretKey: `SECRET_${index}` }
  });

const viewOf = ({ updatedAt: _updatedAt, ...log }: TAuditLogs): TAuditLogView => log;

const clickHouseBatches = (batches: TAuditLogView[][]): TAuditLogReader => {
  const pending = [...batches];
  return {
    backend: "clickhouse",
    find: async () => [],
    countMatches: async () => 0,
    openBatches: () => ({ next: async () => pending.shift() ?? [] }),
    countProjectEventsByDateAndActor: async () => [],
    countProjectEventsByAuthMethod: async () => []
  };
};

describe("AuditLogQueryService.exportAuditLogs", () => {
  test("should write every match newest first across batches, breaking equal times by id", async () => {
    // Setup
    const { service, store, exportFiles } = createHarness();
    const sharedTime = new Date(Date.UTC(2026, 11, 1, 12, 0, 0) - 999 * 1000);
    const rows = Array.from({ length: 1002 }, (_, index) =>
      exportRow(index, index === 999 || index === 1000 ? sharedTime : undefined)
    );
    await store.insertBatch([...rows].reverse());

    // Action
    const result = await service.exportAuditLogs({ actor, filter: range, format: AuditLogExportFormat.Json });

    // Assert
    const exported = JSON.parse(await readStream(result.stream)) as Array<{ id: string; updatedAt: string }>;
    expect(exported.map((log) => log.id)).toEqual(rows.map((row) => row.id));
    expect(exported[0].updatedAt).toBe(rows[0].createdAt.toISOString());
    expect(result).toMatchObject({
      exportedCount: 1002,
      truncated: false,
      contentType: "application/json; charset=utf-8"
    });
    expect(exportFiles.files.map((file) => file.state)).toEqual(["read"]);
  });

  test("should cut the file at the cap and say so, but not when exactly the cap matched", async () => {
    const exportOf = async (total: number) => {
      // Setup
      const { service, store } = createHarness();
      await store.insertBatch(Array.from({ length: total }, (_, index) => exportRow(index)));

      // Action
      const result = await service.exportAuditLogs({ actor, filter: range, format: AuditLogExportFormat.Csv });
      return { result, lines: (await readStream(result.stream)).trim().split("\n") };
    };

    // Assert
    const overCap = await exportOf(AuditLogExport.MAX_ROWS + 1);
    expect(overCap.result).toMatchObject({ exportedCount: AuditLogExport.MAX_ROWS, truncated: true });
    expect(overCap.lines).toHaveLength(AuditLogExport.MAX_ROWS + 1);
    const exactCap = await exportOf(AuditLogExport.MAX_ROWS);
    expect(exactCap.result).toMatchObject({ exportedCount: AuditLogExport.MAX_ROWS, truncated: false });
    expect(exactCap.lines).toHaveLength(AuditLogExport.MAX_ROWS + 1);
  });

  test("should look each ClickHouse log's project name up once per export", async () => {
    // Setup
    const firstBatch = Array.from({ length: AuditLogExport.BATCH_SIZE }, (_, index) =>
      viewOf(exportRow(index, undefined))
    ).map((log) => ({ ...log, projectName: null }));
    const { service, projectsService } = createHarness({
      reader: clickHouseBatches([firstBatch, [{ ...viewOf(exportRow(1000)), projectName: null }]])
    });
    const findLabels = vi.spyOn(projectsService, "findProjectLabelsIncludingDeleted");

    // Action
    const result = await service.exportAuditLogs({ actor, filter: range, format: AuditLogExportFormat.Json });

    // Assert
    const exported = JSON.parse(await readStream(result.stream)) as Array<{ projectName: string | null }>;
    expect(exported).toHaveLength(1001);
    expect(new Set(exported.map((log) => log.projectName))).toEqual(new Set(["Project"]));
    expect(findLabels).toHaveBeenCalledTimes(1);
  });

  test("should stop reading and discard the file when the caller disconnects", async () => {
    // Setup
    const controller = new AbortController();
    const firstBatch = Array.from({ length: AuditLogExport.BATCH_SIZE }, (_, index) => viewOf(exportRow(index)));
    const reader = clickHouseBatches([firstBatch]);
    const next = vi
      .fn()
      .mockResolvedValueOnce(firstBatch)
      .mockImplementationOnce(async () => {
        controller.abort();
        return [viewOf(exportRow(1000))];
      });
    reader.openBatches = () => ({ next });
    const { service, exportFiles } = createHarness({ reader });

    // Action
    const result = await service.exportAuditLogs({
      actor,
      filter: range,
      format: AuditLogExportFormat.Json,
      signal: controller.signal
    });

    // Assert
    expect(await readStream(result.stream)).toBe("");
    expect(result.exportedCount).toBe(0);
    expect(next).toHaveBeenCalledTimes(2);
    expect(exportFiles.files.map((file) => file.state)).toEqual(["discarded"]);
  });

  test("should write an empty file without reading when the event classes match none of the event types", async () => {
    // Setup
    const { service, store, exportFiles } = createHarness();
    const openBatches = vi.spyOn(store, "openBatches");

    // Action
    const result = await service.exportAuditLogs({
      actor,
      filter: { ...range, eventClass: [AuditLogEventClass.Authorization], eventType: [EventType.GET_SECRETS] },
      format: AuditLogExportFormat.Json
    });

    // Assert
    expect(JSON.parse(await readStream(result.stream))).toEqual([]);
    expect(openBatches).not.toHaveBeenCalled();
    expect(exportFiles.files).toEqual([]);
  });

  test("should refuse an org whose plan has no audit logs, and a caller who can't read them", async () => {
    // Setup
    const { service, licenseService, orgAssert } = createHarness();
    licenseService.setPlan(ORG_ID, { auditLogs: false });

    // Action
    const noPlan = service.exportAuditLogs({ actor, filter: range, format: AuditLogExportFormat.Json });

    // Assert
    await expect(noPlan).rejects.toThrow(
      new RuleViolationError({
        message: "Failed to export audit logs due to plan restriction. Upgrade your plan to export audit logs."
      })
    );
    licenseService.setPlan(ORG_ID, { auditLogs: true });
    orgAssert.mockImplementation(() => {
      throw new PermissionDeniedError({ message: "nope" });
    });
    await expect(service.exportAuditLogs({ actor, filter: range, format: AuditLogExportFormat.Csv })).rejects.toThrow(
      "nope"
    );
  });

  test("should time out and discard the file once the batches run past the deadline", async () => {
    // Setup
    let clock = 1_000;
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    const firstBatch = Array.from({ length: AuditLogExport.BATCH_SIZE }, (_, index) => viewOf(exportRow(index)));
    const reader = clickHouseBatches([]);
    reader.openBatches = () => ({
      next: vi
        .fn()
        .mockResolvedValueOnce(firstBatch)
        .mockImplementationOnce(async () => {
          clock += AuditLogExport.DEADLINE_MS + 10_000;
          return [viewOf(exportRow(1000))];
        })
    });
    const { service, exportFiles } = createHarness({ reader });

    try {
      // Action
      const result = service.exportAuditLogs({ actor, filter: range, format: AuditLogExportFormat.Json });

      // Assert
      await expect(result).rejects.toThrow(new DependencyTimeoutError({ message: AuditLogExport.TIMEOUT_MESSAGE }));
      expect(exportFiles.files.map((file) => file.state)).toEqual(["discarded"]);
    } finally {
      vi.restoreAllMocks();
    }
  });
});
