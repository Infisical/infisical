import { judgePullRequestScan } from "../../models/providers/github/pull-request-check";
import { SecretScanningAlertEvent } from "../../models/secret-scanning-alert-defaults";
import {
  SecretScanningFindingStatus,
  SecretScanningScanStatus,
  SecretScanningScanType
} from "../../models/secret-scanning-enums";
import { buildSecretScanning } from "../../testing/build-secret-scanning";
import { buildLocationRow } from "../../testing/row-fixtures";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const setup = async ({
  type = SecretScanningScanType.Historical,
  status = SecretScanningScanStatus.Scanning
}: { type?: SecretScanningScanType; status?: SecretScanningScanStatus } = {}) => {
  const built = buildSecretScanning();
  const { seed, state, project, projectsService, transactionRunner } = built;
  const dataSource = await seed.dataSource({ project });
  const resource = await seed.resource({ dataSourceId: dataSource.id });
  const scan = await seed.scan({ resourceId: resource.id, type, status, metadata: { pullRequest: 7 } });
  const saveFindings = (rows: ReturnType<typeof buildLocationRow>[], scanId = scan.id) =>
    transactionRunner.run(({ stores }) =>
      stores.findingStore.persistLocations({
        projectId: project.projectId,
        resourceId: resource.id,
        scanId,
        rows
      })
    );
  const scheduleProjectDeletion = () => {
    const row = projectsService.rows.get(project.projectId)!;
    projectsService.rows.set(project.projectId, { ...row, deleteAfter: new Date() });
  };
  const realtime = (input: Partial<Parameters<typeof built.scanOutcome.completeRealtimeScan>[0]> = {}) =>
    built.scanOutcome.completeRealtimeScan({
      dataSource,
      resourceId: resource.id,
      scanId: scan.id,
      rows: [],
      ...input
    });
  const savedScan = () => state.scans.get(scan.id)!;
  const events = () => built.eventEmitterService.emitted;

  return { ...built, dataSource, resource, scan, saveFindings, scheduleProjectDeletion, realtime, savedScan, events };
};

const setupRealtime = (status?: SecretScanningScanStatus) => setup({ type: SecretScanningScanType.Realtime, status });

describe("ScanOutcome.completeFullScan", () => {
  test("should close the scan and alert on the findings it created", async () => {
    // Setup
    const { scanOutcome, project, dataSource, scan, saveFindings, savedScan, events } = await setup();
    const [first, second] = [buildLocationRow(), buildLocationRow()];
    await saveFindings([first, second, { ...first, fingerprint: "another-place" }]);

    // Action
    const counts = await scanOutcome.completeFullScan({ dataSource, scanId: scan.id });

    // Assert
    expect(counts).toEqual({ locations: 3, findings: 2, unresolvedFindings: 2 });
    expect(savedScan()).toMatchObject({
      status: SecretScanningScanStatus.Completed,
      completedAt: expect.any(Date) as Date
    });
    expect(events()).toEqual([
      expect.objectContaining({
        type: SecretScanningAlertEvent.SecretsDetected,
        data: expect.objectContaining({
          orgId: project.orgId,
          projectId: project.projectId,
          resourceId: dataSource.id,
          targetIds: [scan.id],
          unresolvedFindings: 2
        }) as unknown
      })
    ]);
  });

  test("should not alert when the scan created no finding, even when it reopened one", async () => {
    // Setup
    const { scanOutcome, seed, resource, dataSource, scan, saveFindings, savedScan, events } = await setup();
    const row = buildLocationRow();
    const earlier = await seed.scan({ resourceId: resource.id });
    await seed.locatedFinding(earlier, {
      secretFindingBlindIndex: row.secretFindingBlindIndex,
      status: SecretScanningFindingStatus.Resolved
    });
    const { reopenedFindings } = await saveFindings([row]);

    // Action
    await scanOutcome.completeFullScan({ dataSource, scanId: scan.id });

    // Assert
    expect(reopenedFindings).toHaveLength(1);
    expect(savedScan().status).toBe(SecretScanningScanStatus.Completed);
    expect(events()).toEqual([]);
  });

  test("should keep the outcome of a scan already closed and emit nothing", async () => {
    // Setup
    const { scanOutcome, dataSource, scan, saveFindings, savedScan, events } = await setup({
      status: SecretScanningScanStatus.Failed
    });
    await saveFindings([buildLocationRow()]);

    // Action
    const counts = await scanOutcome.completeFullScan({ dataSource, scanId: scan.id });

    // Assert
    expect(counts).toBeNull();
    expect(savedScan()).toEqual(scan);
    expect(events()).toEqual([]);
  });

  test("should close the scan without an alert when its project is being deleted", async () => {
    // Setup
    const { scanOutcome, dataSource, scan, saveFindings, scheduleProjectDeletion, savedScan, events } = await setup();
    await saveFindings([buildLocationRow()]);
    scheduleProjectDeletion();

    // Action
    const counts = await scanOutcome.completeFullScan({ dataSource, scanId: scan.id });

    // Assert
    expect(counts).toEqual({ locations: 1, findings: 1, unresolvedFindings: 1 });
    expect(savedScan().status).toBe(SecretScanningScanStatus.Completed);
    expect(events()).toEqual([]);
  });
});

describe("ScanOutcome.completeRealtimeScan", () => {
  test("should alert on the findings it created and the ones it reopened", async () => {
    // Setup
    const { seed, resource, realtime, savedScan, events } = await setupRealtime();
    const [created, resolved] = [buildLocationRow(), buildLocationRow()];
    const earlier = await seed.scan({ resourceId: resource.id });
    const finding = await seed.locatedFinding(earlier, {
      secretFindingBlindIndex: resolved.secretFindingBlindIndex,
      status: SecretScanningFindingStatus.Resolved
    });

    // Action
    const result = await realtime({ rows: [created, resolved] });

    // Assert
    expect(result.counts).toEqual({ locations: 2, findings: 2, unresolvedFindings: 2 });
    expect(result.reopenedFindings).toEqual([{ id: finding.id, rule: finding.rule }]);
    expect(savedScan().status).toBe(SecretScanningScanStatus.Completed);
    expect(events()).toEqual([
      expect.objectContaining({ data: expect.objectContaining({ unresolvedFindings: 2 }) as unknown })
    ]);
  });

  test("should not alert on a new place of a finding that is still unresolved", async () => {
    // Setup
    const { seed, resource, realtime, events } = await setupRealtime();
    const row = buildLocationRow();
    const earlier = await seed.scan({ resourceId: resource.id });
    await seed.locatedFinding(earlier, { secretFindingBlindIndex: row.secretFindingBlindIndex });

    // Action
    const { counts } = await realtime({ rows: [row] });

    // Assert
    expect(counts?.locations).toBe(1);
    expect(events()).toEqual([]);
  });

  test("should save the findings of a scan already closed but leave its outcome and emit nothing", async () => {
    // Setup
    const { state, scan, realtime, savedScan, events } = await setupRealtime(SecretScanningScanStatus.Failed);

    // Action
    const result = await realtime({ rows: [buildLocationRow()], getMetadata: () => ({ changed: true }) });

    // Assert
    expect(result.counts).toBeNull();
    expect(result.scannedLocations).toHaveLength(1);
    expect(state.locations.size).toBe(1);
    expect(savedScan()).toEqual(scan);
    expect(events()).toEqual([]);
  });

  test("should count only the locations an earlier scan matched in covered commits, once each", async () => {
    // Setup
    const { seed, resource, realtime, savedScan } = await setupRealtime();
    const matchedAgain = buildLocationRow({ fingerprint: "c:config.js:rule:1:1" });
    const earlier = await seed.scan({ resourceId: resource.id });
    await seed.locatedFinding(earlier, { fingerprint: "a:config.js:rule:1:1" });
    await seed.locatedFinding(earlier, { fingerprint: "a:config.js:rule:9:1" });

    // Action
    const { scannedLocations } = await realtime({
      rows: [matchedAgain],
      covered: { commitShas: ["a", "c"], fingerprints: ["a:config.js:rule:1:1", matchedAgain.fingerprint] },
      getMetadata: (locations) => ({ fingerprints: locations.map(({ fingerprint }) => fingerprint) })
    });

    // Assert
    const expected = [matchedAgain.fingerprint, "a:config.js:rule:1:1"];
    expect(scannedLocations.map(({ fingerprint }) => fingerprint)).toEqual(expected);
    expect(savedScan().metadata).toEqual({ fingerprints: expected });
  });

  test.each([
    { status: SecretScanningFindingStatus.Unresolved, conclusion: "failure" },
    { status: SecretScanningFindingStatus.Ignore, conclusion: "success" },
    { status: SecretScanningFindingStatus.FalsePositive, conclusion: "success" }
  ])("should carry a covered $status finding into the next check, which ends in $conclusion", async (expected) => {
    // Setup
    const { seed, resource, realtime } = await setupRealtime();
    const earlier = await seed.scan({ resourceId: resource.id });
    const finding = await seed.locatedFinding(earlier, { status: expected.status });
    const covered = { commitShas: ["a"], fingerprints: [finding.fingerprint] };

    // Action
    const { scannedLocations } = await realtime({ covered });

    // Assert
    const { conclusion } = judgePullRequestScan({
      findings: scannedLocations,
      details: { scannedCommitCount: 1, totalCommitCount: 2, covered, oversizedFiles: [], truncatedCommitShas: [] }
    });
    expect(scannedLocations.map(({ id }) => id)).toEqual([finding.id]);
    expect(conclusion).toBe(expected.conclusion);
  });

  test("should carry nothing when the earlier scan matched nothing in the covered commits", async () => {
    // Setup
    const { seed, resource, realtime } = await setupRealtime();
    await seed.locatedFinding(await seed.scan({ resourceId: resource.id }));

    // Action
    const { scannedLocations } = await realtime({ covered: { commitShas: ["a"], fingerprints: [] } });

    // Assert
    expect(scannedLocations).toEqual([]);
  });

  test("should leave the metadata the scan was created with when there is none to save", async () => {
    // Setup
    const { scan, realtime, savedScan } = await setupRealtime();

    // Action
    await realtime();

    // Assert
    expect(savedScan()).toMatchObject({ status: SecretScanningScanStatus.Completed, metadata: scan.metadata });
  });

  test("should save nothing when the scan can't be closed", async () => {
    // Setup
    const { state, scan, realtime, savedScan } = await setupRealtime();
    const getMetadata = () => {
      throw new Error("no metadata");
    };

    // Action
    const result = realtime({ rows: [buildLocationRow()], getMetadata });

    // Assert
    await expect(result).rejects.toThrow("no metadata");
    expect(state.findings.size).toBe(0);
    expect(savedScan()).toEqual(scan);
  });
});

describe("ScanOutcome.failScan", () => {
  test("should fail a queued scan without an alert when given no data source to alert", async () => {
    // Setup
    const { scanOutcome, scan, savedScan, events } = await setup({ status: SecretScanningScanStatus.Queued });

    // Action
    const isFailed = await scanOutcome.failScan({ scanId: scan.id, statusMessage: "boom" });

    // Assert
    expect(isFailed).toBe(true);
    expect(savedScan()).toMatchObject({ status: SecretScanningScanStatus.Failed, statusMessage: "boom" });
    expect(events()).toEqual([]);
  });

  test("should alert the data source it is given", async () => {
    // Setup
    const { scanOutcome, dataSource, scan, events } = await setup();

    // Action
    await scanOutcome.failScan({ scanId: scan.id, statusMessage: "boom", alertDataSource: dataSource });

    // Assert
    expect(events()).toEqual([
      expect.objectContaining({
        type: SecretScanningAlertEvent.ScanFailed,
        data: expect.objectContaining({
          resourceId: dataSource.id,
          targetIds: [scan.id],
          errorMessage: "boom"
        }) as unknown
      })
    ]);
  });

  test("should fail the scan without an alert when its project is being deleted", async () => {
    // Setup
    const { scanOutcome, dataSource, scan, scheduleProjectDeletion, savedScan, events } = await setup();
    scheduleProjectDeletion();

    // Action
    await scanOutcome.failScan({ scanId: scan.id, statusMessage: "boom", alertDataSource: dataSource });

    // Assert
    expect(savedScan().status).toBe(SecretScanningScanStatus.Failed);
    expect(events()).toEqual([]);
  });

  test.each([
    { given: SecretScanningScanStatus.Completed, fromStatuses: undefined },
    { given: SecretScanningScanStatus.Scanning, fromStatuses: [SecretScanningScanStatus.Queued] }
  ])("should leave a $given scan alone when failing from $fromStatuses", async ({ given, fromStatuses }) => {
    // Setup
    const { scanOutcome, dataSource, scan, savedScan, events } = await setup({ status: given });

    // Action
    const isFailed = await scanOutcome.failScan({
      scanId: scan.id,
      statusMessage: "boom",
      alertDataSource: dataSource,
      fromStatuses
    });

    // Assert
    expect(isFailed).toBe(false);
    expect(savedScan()).toEqual(scan);
    expect(events()).toEqual([]);
  });
});
