import { randomUUID } from "node:crypto";

import { TableName } from "@app/db/schemas";
import { AWSRegion } from "@app/domains/platform/app-connections/ce/module";
import { EventType } from "@app/ee/services/audit-log/audit-log-types";
import {
  PkiDiscoveryScanStatus,
  PkiDiscoveryType,
  PkiInstallationLocationType
} from "@app/ee/services/pki-discovery/pki-discovery-types";
import { QueueJobs, QueueName, TQueueServiceFactory } from "@app/queue/queue-service";

import { spyOnAuditLogs } from "../../testUtils/audit-logs";
import { createActiveCertManagerProject } from "../../testUtils/cert-manager";
import { createIsolatedOrgAndProject } from "../../testUtils/fixtures";

const BASE = "/api/v1/cert-manager/discovery-jobs";
const queue = () => (globalThis as unknown as { testQueue: TQueueServiceFactory }).testQueue;
const LOST = "The last scan stopped before it finished";
const hoursAgo = (hours: number) => new Date(Date.now() - hours * 60 * 60 * 1000);

describe("Certificate discovery jobs", async () => {
  let authToken = "";
  let projectId = "";
  let cleanup: () => Promise<void>;

  beforeAll(async () => {
    const isolated = await createIsolatedOrgAndProject("pki-discovery-jobs");
    authToken = isolated.authToken;
    cleanup = isolated.cleanup;
    projectId = await createActiveCertManagerProject(authToken);
  });
  afterAll(async () => {
    await cleanup();
  });
  afterEach(async () => {
    await testDb(TableName.PkiDiscoveryConfig).where({ projectId }).delete();
  });

  const call = (method: "GET" | "PATCH" | "POST", path: string, body?: Record<string, unknown>) =>
    testServer.inject({
      method,
      url: `${BASE}${path}`,
      headers: { authorization: `Bearer ${authToken}` },
      ...(body && { body })
    });
  const createJob = async (state: Record<string, unknown> = {}) => {
    const [row] = await testDb(TableName.PkiDiscoveryConfig)
      .insert({
        projectId,
        name: `job-${randomUUID().slice(0, 8)}`,
        discoveryType: PkiDiscoveryType.AwsAcm,
        targetConfig: JSON.stringify({ connectionIds: [randomUUID()], regions: [AWSRegion.US_EAST_1] }),
        ...state
      })
      .returning("id");
    return (row as { id: string }).id;
  };
  const createRun = async (discoveryConfigId: string, run: Record<string, unknown>) => {
    const [row] = await testDb(TableName.PkiDiscoveryScanHistory)
      .insert({ discoveryConfigId, startedAt: hoursAgo(1), status: PkiDiscoveryScanStatus.Completed, ...run })
      .returning("id");
    return (row as { id: string }).id;
  };

  test("scan-state names the jobs whose scan is in flight and records no audit event", async () => {
    const pending = await createJob({ lastScanStatus: PkiDiscoveryScanStatus.Pending, lastScanQueuedAt: new Date() });
    const running = await createJob({ lastScanStatus: PkiDiscoveryScanStatus.Running, lastScanQueuedAt: new Date() });
    await createJob({ lastScanStatus: PkiDiscoveryScanStatus.Running, lastScanQueuedAt: hoursAgo(21) });
    const audits = spyOnAuditLogs();
    const reads = () =>
      [EventType.GET_PKI_DISCOVERIES, EventType.GET_PKI_DISCOVERY].map((type) => audits.events(type).length);
    try {
      // The audited reads first, so the counts below show that the spy would have seen an event.
      expect((await call("GET", "")).statusCode).toBe(200);
      expect((await call("GET", `/${pending}`)).statusCode).toBe(200);
      expect(reads()).toEqual([1, 1]);

      const res = await call("GET", "/scan-state");

      expect(res.statusCode, res.payload).toBe(200);
      const state = res.json<{ inFlightDiscoveryIds: string[]; runningDiscoveryIds: string[] }>();
      expect(state.inFlightDiscoveryIds.sort()).toEqual([pending, running].sort());
      expect(state.runningDiscoveryIds).toEqual([running]);
      expect(reads()).toEqual([1, 1]);
    } finally {
      audits.restore();
    }
  });

  test("scan-state changes lastFinishedScan when a scan ends between two requests", async () => {
    const marker = async () =>
      (await call("GET", "/scan-state")).json<{ lastFinishedScan: string | null }>().lastFinishedScan;
    const id = await createJob();
    expect(await marker()).toBeNull();

    // A scheduled run that fails before it starts leaves no run and writes the same status and message each time.
    const fail = () =>
      testDb(TableName.PkiDiscoveryConfig)
        .where({ id })
        .update({ lastScanStatus: PkiDiscoveryScanStatus.Failed, lastScanMessage: "Access denied." });
    await fail();
    const first = await marker();
    expect(first).toEqual(expect.any(String));
    expect(await marker()).toBe(first);
    await fail();
    expect(await marker()).not.toBe(first);
  });

  test("an installation's rescan-state follows its queued rescans and records no audit event", async () => {
    const [row] = await testDb(TableName.PkiCertificateInstallation)
      .insert({
        projectId,
        locationType: PkiInstallationLocationType.Keystore,
        locationDetails: JSON.stringify({ hostIdentifier: "web-01", filePath: "/etc/ssl/web.p12" }),
        locationFingerprint: randomUUID(),
        lastSeenAt: new Date()
      })
      .returning("id");
    const { id } = row as { id: string };
    const audits = spyOnAuditLogs();
    const jobId = `pki-installation-rescan-${id}-${Date.now()}`;
    try {
      const get = (path: string) =>
        testServer.inject({
          method: "GET",
          url: `/api/v1/cert-manager/installations${path}`,
          headers: { authorization: `Bearer ${authToken}` }
        });
      const reads = () =>
        [EventType.GET_PKI_INSTALLATIONS, EventType.GET_PKI_INSTALLATION].map((type) => audits.events(type).length);
      // The audited reads first, so the counts below show that the spy would have seen an event.
      expect((await get("")).statusCode).toBe(200);
      expect((await get(`/${id}`)).statusCode).toBe(200);
      expect(reads()).toEqual([1, 1]);

      const rescanState = async () => {
        const res = await get(`/${id}/rescan-state`);
        expect(res.statusCode, res.payload).toBe(200);
        return res.json<{ isRescanInFlight: boolean; lastCheckedAt: string | null }>();
      };
      expect(await rescanState()).toEqual({ isRescanInFlight: false, lastCheckedAt: null });
      await queue().queue(
        QueueName.PkiDiscoveryRescan,
        QueueJobs.PkiDiscoveryRescanInstallation,
        { installationId: id },
        { jobId, delay: 60 * 60 * 1000 }
      );
      expect(await rescanState()).toEqual({ isRescanInFlight: true, lastCheckedAt: null });
      await queue().stopJobById(QueueName.PkiDiscoveryRescan, jobId);
      expect(await rescanState()).toEqual({ isRescanInFlight: false, lastCheckedAt: null });
      expect((await get(`/${randomUUID()}/rescan-state`)).statusCode).toBe(404);
      expect(reads()).toEqual([1, 1]);
    } finally {
      audits.restore();
      await queue().stopJobById(QueueName.PkiDiscoveryRescan, jobId);
      await testDb(TableName.PkiCertificateInstallation).where({ id }).delete();
    }
  });

  test("a job, its latest run and its history agree that a scan was lost", async () => {
    const id = await createJob();
    const runId = await createRun(id, { status: PkiDiscoveryScanStatus.Running, startedAt: hoursAgo(21) });
    await testDb(TableName.PkiDiscoveryConfig)
      .where({ id })
      .update({
        lastScanStatus: PkiDiscoveryScanStatus.Running,
        lastScanJobId: runId,
        lastScanQueuedAt: hoursAgo(21)
      });

    const job = (await call("GET", `/${id}`)).json();
    const latest = (await call("GET", `/${id}/latest-scan`)).json();
    const { scans } = (await call("GET", `/${id}/scans`)).json<{ scans: unknown[] }>();

    expect(job).toMatchObject({ lastScanStatus: "failed", lastScanMessage: LOST, scanInFlight: false });
    expect(latest).toMatchObject({ status: "failed", errorMessage: LOST, completedAt: null });
    expect(scans).toEqual([latest]);
  });

  test("a run a newer one replaced is failed in the history, on whichever page it is", async () => {
    const id = await createJob();
    const older = await createRun(id, { status: PkiDiscoveryScanStatus.Running, startedAt: hoursAgo(3) });
    const newer = await createRun(id, { status: PkiDiscoveryScanStatus.Running, startedAt: hoursAgo(2) });
    await testDb(TableName.PkiDiscoveryConfig)
      .where({ id })
      .update({
        lastScanStatus: PkiDiscoveryScanStatus.Running,
        lastScanJobId: newer,
        lastScanQueuedAt: hoursAgo(2)
      });
    const page = async (offset: number) =>
      (await call("GET", `/${id}/scans?limit=1&offset=${offset}`)).json<{ scans: unknown[] }>().scans;

    expect(await page(0)).toMatchObject([{ id: newer, status: "running" }]);
    expect(await page(1)).toMatchObject([{ id: older, status: "failed", errorMessage: LOST, completedAt: null }]);
  });

  test.each([
    ["a full scan", PkiDiscoveryScanStatus.Completed, 0, true],
    ["a scan that couldn't read one region", PkiDiscoveryScanStatus.Completed, 1, false],
    ["a failed scan", PkiDiscoveryScanStatus.Failed, 0, false]
  ])("%s an hour ago decides whether a manual scan has to wait", async (_case, status, targetsFailedCount, waits) => {
    // The previous release wrote lastScannedAt for every outcome.
    const id = await createJob({ lastScanStatus: status, lastScannedAt: hoursAgo(1) });
    const completedAt = hoursAgo(1);
    await createRun(id, { status, targetsFailedCount, completedAt });

    const job = (await call("GET", `/${id}`)).json<{
      manualScanAvailableInSeconds: number | null;
      lastScannedAt: string | null;
    }>();

    if (waits) {
      expect(job.manualScanAvailableInSeconds).toBeGreaterThan(22 * 60 * 60);
      expect((await call("POST", `/${id}/scan`)).statusCode).toBe(403);
    } else {
      expect(job.manualScanAvailableInSeconds).toBeNull();
    }
    expect(job.lastScannedAt).toBe(status === PkiDiscoveryScanStatus.Failed ? null : completedAt.toISOString());
  });

  test.each([
    [[], "targetConfig.regions: Select at least one region"],
    [["us-east-1", "us-east-1"], "targetConfig.regions: Each region can be listed once"],
    [["mars-north-1"], "targetConfig.regions: Infisical can't scan these regions: mars-north-1"]
  ])("refuses the regions %j with one sentence", async (regions, message) => {
    const id = await createJob();

    const res = await call("PATCH", `/${id}`, { targetConfig: { connectionIds: [randomUUID()], regions } });

    expect(res.statusCode, res.payload).toBe(400);
    expect(res.json<{ message: string }>().message).toBe(message);
  });
});
