import { beforeEach, describe, expect, test, vi } from "vitest";

import { FakeInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/testing/fake-instance-config-service";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { BadRequestError } from "@app/lib/errors";
import { QueueJobs, QueueName } from "@app/queue";
import { formatFingerprint } from "@app/services/certificate/certificate-fns";

import { AuditLogEventClass } from "./audit-log-event-classes";
import { auditLogServiceFactory } from "./audit-log-service";
import { TEffectiveAuditLogSettings } from "./audit-log-settings-types";
import { EventType, TRecordPermissionDeniedDTO } from "./audit-log-types";

vi.mock("@app/lib/config/env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/config/env")>()),
  getConfig: () => ({ DISABLE_AUDIT_LOG_GENERATION: false })
}));

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

type TFlushPayload = { collapseKey: string; windowStart: string; windowEnd: string; orgId: string };
type TPushedLog = { event: { metadata: Record<string, unknown> } };

const denial = (overrides: Partial<TRecordPermissionDeniedDTO> = {}): TRecordPermissionDeniedDTO => ({
  orgId: "org-1",
  projectId: "project-1",
  actor: { type: "identity", metadata: { identityId: "identity-1", name: "ci" } } as never,
  ipAddress: "127.0.0.1",
  userAgent: "test",
  userAgentType: "other" as never,
  metadata: {
    permissionAction: "create",
    permissionSubject: "secrets",
    errorName: "ForbiddenError",
    route: "/api/v3/secrets/raw/:secretName",
    method: "POST"
  },
  ...overrides
});

const createHarness = ({
  windowAcquired = true,
  storedCount = "0",
  retentionDays = 30 as number | null
}: { windowAcquired?: boolean; storedCount?: string; retentionDays?: number | null } = {}) => {
  const startHandlers = new Map<string, (job: { data: unknown }) => Promise<void>>();
  const queueService = {
    start: vi.fn((name: string, fn: (job: { data: unknown }) => Promise<void>) => {
      startHandlers.set(name, fn);
    }),
    queue: vi.fn<
      (name: string, job: string, data: TFlushPayload, opts: { jobId: string; delay: number }) => Promise<void>
    >(async () => undefined)
  };
  const keyStore = {
    getItem: vi.fn<(key: string) => Promise<string | null>>(async () => storedCount),
    setItemWithExpiry: vi.fn(async () => "OK"),
    setItemWithExpiryNX: vi.fn<(key: string, ttl: number, value: string) => Promise<string | null>>(async () =>
      windowAcquired ? "OK" : null
    ),
    incrementByWithExpiry: vi.fn<(key: string, by: number, ttl: number) => Promise<number>>(async () => 1),
    deleteItem: vi.fn<(key: string) => Promise<number>>(async () => 1)
  };
  const auditLogQueue = {
    pushToLog: vi.fn<(data: TPushedLog) => Promise<void>>(async () => undefined),
    pushToLogOrThrow: vi.fn<(data: TPushedLog) => Promise<void>>(async () => undefined)
  };
  const licenseService = new FakeLicenseService();
  licenseService.defaultPlan = { ...licenseService.defaultPlan, auditLogsRetentionDays: retentionDays };
  const auditLogSettingsService = {
    getEffectiveSettings: vi.fn<(orgId: string, projectId?: string | null) => Promise<TEffectiveAuditLogSettings>>(
      async () => ({
        org: {},
        project: { [AuditLogEventClass.Authorization]: true },
        shouldUseNewPrivilegeSystem: true
      })
    )
  };

  const service = auditLogServiceFactory({
    auditLogDAL: {} as never,
    orgPermissionService: {} as never,
    projectPermissionService: {} as never,
    auditLogQueue: auditLogQueue as never,
    auditLogSettingsService: auditLogSettingsService as never,
    licenseService,
    instanceConfigService: new FakeInstanceConfigService(),
    queueService: queueService as never,
    keyStore: keyStore as never,
    smtpService: {} as never,
    userDAL: {} as never,
    inAppNotificationService: {} as never,
    certificateDAL: {} as never,
    certificateRequestDAL: {} as never
  });

  const flush = startHandlers.get(QueueName.AuditLogCollapsedFlush);
  if (!flush) throw new Error("flush worker was not registered");

  return { service, queueService, keyStore, auditLogQueue, auditLogSettingsService, flush };
};

describe("recordPermissionDenied", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test("first denial in a window is written and schedules the flush job", async () => {
    const { service, queueService, keyStore, auditLogQueue } = createHarness();

    await service.recordPermissionDenied(denial());

    expect(keyStore.incrementByWithExpiry).not.toHaveBeenCalled();
    expect(auditLogQueue.pushToLog).toHaveBeenCalledTimes(1);
    expect(auditLogQueue.pushToLog.mock.calls[0][0]).toMatchObject({
      orgId: "org-1",
      projectId: "project-1",
      event: { type: EventType.PERMISSION_DENIED, metadata: { permissionAction: "create", method: "POST" } }
    });
    expect(auditLogQueue.pushToLog.mock.calls[0][0].event.metadata).not.toHaveProperty("suppressedRepeats");

    expect(queueService.queue).toHaveBeenCalledTimes(1);
    const [queueName, jobName, payload, opts] = queueService.queue.mock.calls[0];
    expect(queueName).toBe(QueueName.AuditLogCollapsedFlush);
    expect(jobName).toBe(QueueJobs.AuditLogCollapsedFlush);
    expect(opts.delay).toBe(62_000);
    expect(opts.jobId).toContain(payload.collapseKey);
    expect(payload.orgId).toBe("org-1");
    expect(new Date(payload.windowEnd).getTime() - new Date(payload.windowStart).getTime()).toBe(60_000);
    expect(keyStore.setItemWithExpiryNX.mock.calls[0][0]).toContain(payload.collapseKey);
    expect(keyStore.setItemWithExpiryNX.mock.calls[0][2]).toBe(payload.windowStart);
  });

  test("a repeat inside the window only bumps that window's counter", async () => {
    const openWindowStart = "2026-09-30T10:00:00.000Z";
    const { service, queueService, keyStore, auditLogQueue } = createHarness({
      windowAcquired: false,
      storedCount: openWindowStart
    });

    await service.recordPermissionDenied(denial());

    expect(auditLogQueue.pushToLog).not.toHaveBeenCalled();
    expect(queueService.queue).not.toHaveBeenCalled();
    expect(keyStore.incrementByWithExpiry).toHaveBeenCalledTimes(1);
    expect(keyStore.incrementByWithExpiry.mock.calls[0][0]).toContain(openWindowStart);
  });

  test("a repeat that finds the window already closed opens the next one", async () => {
    const { service, queueService, keyStore, auditLogQueue } = createHarness({ windowAcquired: false });
    keyStore.getItem.mockResolvedValueOnce(null);
    keyStore.setItemWithExpiryNX.mockResolvedValueOnce(null).mockResolvedValueOnce("OK");

    await service.recordPermissionDenied(denial());

    expect(keyStore.incrementByWithExpiry).not.toHaveBeenCalled();
    expect(auditLogQueue.pushToLog).toHaveBeenCalledTimes(1);
    expect(queueService.queue).toHaveBeenCalledTimes(1);
  });

  test("a repeat that loses the race twice is recorded instead of dropped", async () => {
    const { service, queueService, keyStore, auditLogQueue } = createHarness({ windowAcquired: false });
    keyStore.getItem.mockResolvedValue(null);

    await service.recordPermissionDenied(denial());

    expect(keyStore.setItemWithExpiryNX).toHaveBeenCalledTimes(2);
    expect(keyStore.incrementByWithExpiry).not.toHaveBeenCalled();
    expect(auditLogQueue.pushToLog).toHaveBeenCalledTimes(1);
    expect(queueService.queue).not.toHaveBeenCalled();
  });

  test("the method is part of the collapse key", async () => {
    const { service, keyStore } = createHarness();

    await service.recordPermissionDenied(denial({ metadata: { ...denial().metadata, method: "GET" } }));
    await service.recordPermissionDenied(denial({ metadata: { ...denial().metadata, method: "DELETE" } }));

    const [firstKey] = keyStore.setItemWithExpiryNX.mock.calls[0];
    const [secondKey] = keyStore.setItemWithExpiryNX.mock.calls[1];
    expect(firstKey).not.toBe(secondKey);
  });

  test("nothing is recorded when the authorization class is off", async () => {
    const { service, keyStore, auditLogQueue, auditLogSettingsService } = createHarness();
    auditLogSettingsService.getEffectiveSettings.mockResolvedValueOnce({
      org: {},
      project: { [AuditLogEventClass.Authorization]: false },
      shouldUseNewPrivilegeSystem: true
    });

    await service.recordPermissionDenied(denial());

    expect(keyStore.setItemWithExpiryNX).not.toHaveBeenCalled();
    expect(auditLogQueue.pushToLog).not.toHaveBeenCalled();
  });

  test("nothing is recorded when the plan has no audit log retention", async () => {
    const { service, keyStore, queueService, auditLogQueue } = createHarness({ retentionDays: 0 });

    await service.recordPermissionDenied(denial());

    expect(keyStore.setItemWithExpiryNX).not.toHaveBeenCalled();
    expect(queueService.queue).not.toHaveBeenCalled();
    expect(auditLogQueue.pushToLog).not.toHaveBeenCalled();
  });

  test("an unlimited (null) retention records the denial and schedules the flush job", async () => {
    const { service, queueService, auditLogQueue } = createHarness({ retentionDays: null });

    await service.recordPermissionDenied(denial());

    expect(auditLogQueue.pushToLog).toHaveBeenCalledTimes(1);
    expect(auditLogQueue.pushToLog.mock.calls[0][0]).toMatchObject({ event: { type: EventType.PERMISSION_DENIED } });
    expect(queueService.queue).toHaveBeenCalledTimes(1);
    expect(queueService.queue.mock.calls[0][0]).toBe(QueueName.AuditLogCollapsedFlush);
  });

  test("a keystore failure is swallowed", async () => {
    const { service, keyStore, auditLogQueue } = createHarness();
    keyStore.setItemWithExpiryNX.mockRejectedValueOnce(new Error("redis down"));

    await expect(service.recordPermissionDenied(denial())).resolves.toBeUndefined();
    expect(auditLogQueue.pushToLog).not.toHaveBeenCalled();
  });

  test("a failed flush enqueue closes the window so later denials are not lost", async () => {
    const { service, queueService, keyStore, auditLogQueue } = createHarness();
    queueService.queue.mockRejectedValueOnce(new Error("queue down"));

    await expect(service.recordPermissionDenied(denial())).resolves.toBeUndefined();

    expect(auditLogQueue.pushToLog).toHaveBeenCalledTimes(1);
    const [windowKey] = keyStore.setItemWithExpiryNX.mock.calls[0];
    expect(keyStore.deleteItem).toHaveBeenCalledWith(windowKey);

    await service.recordPermissionDenied(denial());

    expect(keyStore.setItemWithExpiryNX).toHaveBeenCalledTimes(2);
    expect(keyStore.incrementByWithExpiry).not.toHaveBeenCalled();
    expect(auditLogQueue.pushToLog).toHaveBeenCalledTimes(2);
    expect(queueService.queue).toHaveBeenCalledTimes(2);
  });
});

describe("createCollapsedAuditLog", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const { metadata, ...auditLogInfo } = denial();
  const collapsed = (type: EventType) => ({
    ...auditLogInfo,
    event: { type, metadata } as never,
    collapseKeyParts: ["org-1", "identity-1"]
  });

  test("the event type is part of the collapse key", async () => {
    const { service, keyStore } = createHarness();

    await service.createCollapsedAuditLog(collapsed(EventType.PERMISSION_DENIED));
    await service.createCollapsedAuditLog(collapsed(EventType.GET_SECRETS));

    const [firstKey] = keyStore.setItemWithExpiryNX.mock.calls[0];
    const [secondKey] = keyStore.setItemWithExpiryNX.mock.calls[1];
    expect(firstKey).not.toBe(secondKey);
  });

  test("a custom window sets the key ttl and the job delay", async () => {
    const { service, keyStore, queueService } = createHarness();

    await service.createCollapsedAuditLog({ ...collapsed(EventType.GET_SECRETS), collapseWindowSeconds: 300 });

    expect(keyStore.setItemWithExpiryNX.mock.calls[0][1]).toBe(300);
    expect(queueService.queue.mock.calls[0][3].delay).toBe(302_000);
  });
});

describe("collapsed audit log flush job", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const { metadata, ...auditLogInfo } = denial();
  const jobData = {
    ...auditLogInfo,
    event: { type: EventType.PERMISSION_DENIED, metadata } as never,
    collapseKey: "abc",
    windowStart: "2026-09-30T10:00:00.000Z",
    windowEnd: "2026-09-30T10:01:00.000Z"
  };

  test("writes one summary event carrying the repeat count and window", async () => {
    const { flush, keyStore, auditLogQueue } = createHarness({ storedCount: "41" });

    await flush({ data: jobData });

    expect(keyStore.getItem).toHaveBeenCalledTimes(1);
    expect(keyStore.getItem.mock.calls[0][0]).toContain(jobData.collapseKey);
    expect(keyStore.getItem.mock.calls[0][0]).toContain(jobData.windowStart);
    expect(keyStore.deleteItem).not.toHaveBeenCalled();
    expect(auditLogQueue.pushToLog).not.toHaveBeenCalled();
    expect(auditLogQueue.pushToLogOrThrow).toHaveBeenCalledTimes(1);
    expect(auditLogQueue.pushToLogOrThrow.mock.calls[0][0]).toMatchObject({
      orgId: "org-1",
      projectId: "project-1",
      actor: { type: "identity", metadata: { identityId: "identity-1" } },
      event: {
        type: EventType.PERMISSION_DENIED,
        metadata: {
          permissionAction: "create",
          suppressedRepeats: 41,
          suppressedFrom: "2026-09-30T10:00:00.000Z",
          suppressedUntil: "2026-09-30T10:01:00.000Z"
        }
      }
    });
  });

  test("writes nothing when no repeat was counted", async () => {
    const { flush, auditLogQueue } = createHarness({ storedCount: "0" });

    await flush({ data: jobData });

    expect(auditLogQueue.pushToLogOrThrow).not.toHaveBeenCalled();
  });

  test("a failed summary push rejects so the job is retried", async () => {
    const { flush, auditLogQueue } = createHarness({ storedCount: "3" });
    auditLogQueue.pushToLogOrThrow.mockRejectedValueOnce(new Error("redis down"));

    await expect(flush({ data: jobData })).rejects.toThrow("redis down");
  });

  test("the flush job is enqueued with retries", async () => {
    const { service, queueService } = createHarness();

    await service.recordPermissionDenied(denial());

    const opts = queueService.queue.mock.calls[0][3] as { attempts?: number; backoff?: { type: string } };
    expect(opts.attempts).toBeGreaterThan(1);
    expect(opts.backoff?.type).toBe("exponential");
  });
});

describe("listAuditLogs certificate filter", () => {
  const SERIAL = "8a1b2c".padStart(40, "0");
  const CERT_ID = "3f2504e0-4f89-41d3-9a0c-0305e82c3301";

  type TMatch = { id: string; serialNumber: string };
  type TLookup = { certificateId?: string; serialNumbers: string[] };

  type TCommonNameLookup = { commonName: string; limit: number };
  type TCertificateFilter = {
    certificateIds: string[];
    serialNumbers: string[];
    certificateRequestIds: string[];
    commonName?: string;
  };

  const createListHarness = (
    matches: TMatch[] | ((lookup: TLookup) => TMatch[]) = [],
    {
      commonNameMatches = [],
      certificateRequestIds = []
    }: { commonNameMatches?: TMatch[]; certificateRequestIds?: string[] } = {}
  ) => {
    const auditLogDAL = { find: vi.fn<(arg: Record<string, unknown>) => Promise<never[]>>(async () => []) };
    const certificateDAL = {
      findByAnyIdentifierInOrg: vi.fn<(lookup: TLookup) => Promise<TMatch[]>>(async (lookup) =>
        typeof matches === "function" ? matches(lookup) : matches
      ),
      findByCommonNameInOrg: vi.fn<(lookup: TCommonNameLookup) => Promise<TMatch[]>>(async () => commonNameMatches)
    };
    const certificateRequestDAL = {
      findIdsByCertificateIds: vi.fn<(certificateIds: string[]) => Promise<string[]>>(async () => certificateRequestIds)
    };
    const licenseService = new FakeLicenseService();
    licenseService.defaultPlan = { ...licenseService.defaultPlan, auditLogs: true };

    const service = auditLogServiceFactory({
      auditLogDAL: auditLogDAL as never,
      orgPermissionService: { getOrgPermission: async () => ({ assert: () => undefined }) } as never,
      projectPermissionService: { getProjectPermission: async () => ({ assert: () => undefined }) } as never,
      auditLogQueue: {} as never,
      auditLogSettingsService: {} as never,
      licenseService,
      instanceConfigService: new FakeInstanceConfigService(),
      queueService: { start: vi.fn(), queue: vi.fn() } as never,
      keyStore: {} as never,
      smtpService: {} as never,
      userDAL: {} as never,
      inAppNotificationService: {} as never,
      certificateDAL,
      certificateRequestDAL
    });

    const list = (certificate: string, projectId?: string) =>
      service.listAuditLogs({
        actor: { org: { id: "org-1" } } as never,
        filter: {
          certificate,
          projectId,
          limit: 20,
          startDate: "2026-12-01T00:00:00.000Z",
          endDate: "2026-12-02T00:00:00.000Z"
        }
      });

    const appliedFilter = () =>
      (auditLogDAL.find.mock.calls[0][0] as { certificateFilter: TCertificateFilter }).certificateFilter;

    return { list, auditLogDAL, certificateDAL, certificateRequestDAL, appliedFilter };
  };

  test("a thumbprint resolves to the certificate's ID and serial, which the query matches on", async () => {
    const { list, auditLogDAL, certificateDAL } = createListHarness([{ id: CERT_ID, serialNumber: SERIAL }]);
    const thumbprint = "a94a8fe5ccb19ba61c4c0873d391e987982fbbd3a94a8fe5ccb19ba61c4c0873";

    await list(thumbprint, "project-1");

    expect(certificateDAL.findByAnyIdentifierInOrg.mock.calls[0][0]).toMatchObject({
      orgId: "org-1",
      projectId: "project-1",
      fingerprintSha256: formatFingerprint(thumbprint)
    });
    const { certificateFilter } = auditLogDAL.find.mock.calls[0][0] as {
      certificateFilter: { certificateIds: string[]; serialNumbers: string[] };
    };
    expect(certificateFilter.certificateIds).toEqual([CERT_ID]);
    expect(certificateFilter.serialNumbers).toEqual(expect.arrayContaining([SERIAL, "8a1b2c"]));
  });

  test("a serial with no certificate row still filters on its spellings", async () => {
    const { list, auditLogDAL } = createListHarness([]);

    await list("8A:1B:2C");

    const { certificateFilter } = auditLogDAL.find.mock.calls[0][0] as {
      certificateFilter: { certificateIds: string[]; serialNumbers: string[] };
    };
    expect(certificateFilter.certificateIds).toEqual([]);
    expect(certificateFilter.serialNumbers).toEqual(expect.arrayContaining(["8a1b2c", SERIAL]));
  });

  test("a common name covers every certificate that uses it, and their requests", async () => {
    const RENEWED_ID = "9b2e1c44-7d1a-4f0e-8c3b-2a6f5d4e3c21";
    const { list, certificateDAL, certificateRequestDAL, appliedFilter } = createListHarness([], {
      commonNameMatches: [
        { id: CERT_ID, serialNumber: SERIAL },
        { id: RENEWED_ID, serialNumber: "5555555555555555555555555555555555555555" }
      ],
      certificateRequestIds: ["request-1", "request-2"]
    });

    await list("API.acme.internal", "project-1");

    expect(certificateDAL.findByCommonNameInOrg.mock.calls[0][0]).toMatchObject({
      commonName: "api.acme.internal",
      limit: 1001
    });
    expect(certificateRequestDAL.findIdsByCertificateIds).toHaveBeenCalledWith([CERT_ID, RENEWED_ID]);
    expect(appliedFilter()).toMatchObject({
      certificateIds: [CERT_ID, RENEWED_ID],
      certificateRequestIds: ["request-1", "request-2"],
      commonName: "api.acme.internal"
    });
    expect(appliedFilter().serialNumbers).toEqual(
      expect.arrayContaining([SERIAL, "5555555555555555555555555555555555555555"])
    );
  });

  test("a common name with no certificate still matches events that record the name", async () => {
    const { list, appliedFilter } = createListHarness();

    await list("never-issued.acme.internal");

    expect(appliedFilter()).toEqual({
      certificateIds: [],
      serialNumbers: [],
      certificateRequestIds: [],
      commonName: "never-issued.acme.internal"
    });
  });

  test("a common name used by more than 1,000 certificates is refused instead of silently truncated", async () => {
    const commonNameMatches = Array.from({ length: 1001 }, (_, index) => ({
      id: `cert-${index}`,
      serialNumber: SERIAL
    }));
    const { list, auditLogDAL } = createListHarness([], { commonNameMatches });

    await expect(list("api.acme.internal")).rejects.toThrow(BadRequestError);
    await expect(list("api.acme.internal")).rejects.toThrow("More than 1,000 certificates use the common name");
    expect(auditLogDAL.find).not.toHaveBeenCalled();
  });

  test("a certificate ID also matches the requests that issued it", async () => {
    const { list, certificateDAL, certificateRequestDAL, appliedFilter } = createListHarness(
      [{ id: CERT_ID, serialNumber: SERIAL }],
      { certificateRequestIds: ["request-1"] }
    );

    await list(CERT_ID);

    expect(certificateDAL.findByCommonNameInOrg).not.toHaveBeenCalled();
    expect(certificateRequestDAL.findIdsByCertificateIds).toHaveBeenCalledWith([CERT_ID]);
    expect(appliedFilter().certificateRequestIds).toEqual(["request-1"]);
  });

  test("an ID search collects every copy that shares the certificate's serial", async () => {
    const REIMPORTED_ID = "9b2e1c44-7d1a-4f0e-8c3b-2a6f5d4e3c21";
    const { list, auditLogDAL, certificateDAL } = createListHarness((lookup) => {
      if (lookup.certificateId) return [{ id: REIMPORTED_ID, serialNumber: SERIAL }];
      return lookup.serialNumbers.includes(SERIAL)
        ? [
            { id: CERT_ID, serialNumber: SERIAL },
            { id: REIMPORTED_ID, serialNumber: SERIAL }
          ]
        : [];
    });

    await list(REIMPORTED_ID);

    expect(certificateDAL.findByAnyIdentifierInOrg).toHaveBeenCalledTimes(2);
    expect(certificateDAL.findByAnyIdentifierInOrg.mock.calls[1][0].serialNumbers).toContain(SERIAL);
    const { certificateFilter } = auditLogDAL.find.mock.calls[0][0] as {
      certificateFilter: { certificateIds: string[]; serialNumbers: string[] };
    };
    expect(certificateFilter.certificateIds).toEqual([REIMPORTED_ID, CERT_ID]);
  });

  test("a serial search finds every copy in one lookup", async () => {
    const { list, certificateDAL } = createListHarness([{ id: CERT_ID, serialNumber: SERIAL }]);

    await list(SERIAL);

    expect(certificateDAL.findByAnyIdentifierInOrg).toHaveBeenCalledTimes(1);
  });

  test("a serial typed in lowercase finds a certificate stored with an uppercase serial", async () => {
    const UPPERCASE_SERIAL = "35DC448B14D86FC1DE6603CC4F8A06D1E90C4EA0";
    const { list, auditLogDAL, certificateDAL } = createListHarness((lookup) =>
      lookup.serialNumbers.includes(UPPERCASE_SERIAL) ? [{ id: CERT_ID, serialNumber: UPPERCASE_SERIAL }] : []
    );

    await list(UPPERCASE_SERIAL.toLowerCase());

    expect(certificateDAL.findByAnyIdentifierInOrg).toHaveBeenCalledTimes(1);
    const { certificateFilter } = auditLogDAL.find.mock.calls[0][0] as {
      certificateFilter: { certificateIds: string[]; serialNumbers: string[] };
    };
    expect(certificateFilter.certificateIds).toEqual([CERT_ID]);
    expect(certificateFilter.serialNumbers).toEqual(
      expect.arrayContaining([UPPERCASE_SERIAL, UPPERCASE_SERIAL.toLowerCase()])
    );
  });

  test("a certificate imported again after deletion matches the events of every copy", async () => {
    const REIMPORTED_ID = "9b2e1c44-7d1a-4f0e-8c3b-2a6f5d4e3c21";
    const { list, auditLogDAL, certificateDAL } = createListHarness([
      { id: CERT_ID, serialNumber: SERIAL },
      { id: REIMPORTED_ID, serialNumber: SERIAL }
    ]);

    await list(SERIAL);

    expect(certificateDAL.findByAnyIdentifierInOrg.mock.calls[0][0]).not.toHaveProperty("limit");
    const { certificateFilter } = auditLogDAL.find.mock.calls[0][0] as {
      certificateFilter: { certificateIds: string[]; serialNumbers: string[] };
    };
    expect(certificateFilter.certificateIds).toEqual([CERT_ID, REIMPORTED_ID]);
    expect(certificateFilter.serialNumbers).toContain(SERIAL);
  });
});
