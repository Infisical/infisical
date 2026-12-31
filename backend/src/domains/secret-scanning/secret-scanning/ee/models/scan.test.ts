import { Scan, TScanRecord } from "./scan";
import { NEVER_STARTED_SCAN_STATUS_MESSAGE, STUCK_SCAN_STATUS_MESSAGE } from "./scan-status-messages";
import { SecretScanningScanStatus, SecretScanningScanTrigger, SecretScanningScanType } from "./secret-scanning-enums";

const NOW = new Date("2026-01-01T00:00:00Z");

const restoreScan = (overrides: Partial<TScanRecord> = {}) =>
  Scan.restore({
    ...Scan.createFull({ resourceId: "resource-1", trigger: SecretScanningScanTrigger.Manual }, NOW).toJSON(),
    ...overrides
  });

describe("Scan.createFull", () => {
  test("should queue a full scan with who triggered it", () => {
    // Action
    const scan = Scan.createFull(
      { resourceId: "resource-1", trigger: SecretScanningScanTrigger.Manual, triggeredByUserId: "user-1" },
      NOW
    );

    // Assert
    expect(scan.toJSON()).toMatchObject({
      status: SecretScanningScanStatus.Queued,
      type: SecretScanningScanType.Historical,
      trigger: SecretScanningScanTrigger.Manual,
      triggeredByUserId: "user-1",
      startedAt: null,
      metadata: null
    });
  });
});

describe("Scan.createForPush", () => {
  test("should queue a realtime scan triggered by a push", () => {
    expect(Scan.createForPush({ resourceId: "resource-1" }, NOW).toJSON()).toMatchObject({
      status: SecretScanningScanStatus.Queued,
      type: SecretScanningScanType.Realtime,
      trigger: SecretScanningScanTrigger.Push,
      triggeredByUserId: null
    });
  });
});

describe("Scan.createReported", () => {
  test("should keep the ID its report already carries", () => {
    expect(
      Scan.createReported({
        id: "scan-1",
        resourceId: "resource-1",
        trigger: SecretScanningScanTrigger.PullRequest,
        metadata: { checkRunId: 1 }
      }).toJSON()
    ).toMatchObject({ id: "scan-1", type: SecretScanningScanType.Realtime, metadata: { checkRunId: 1 } });
  });
});

describe("Scan.start", () => {
  test("should never start a closed scan again", () => {
    // Action
    const { fromStatuses } = Scan.start({ trackProgress: false }, NOW);

    // Assert
    expect(fromStatuses).toEqual([SecretScanningScanStatus.Queued, SecretScanningScanStatus.Scanning]);
  });

  test("should record progress only when it is tracked", () => {
    expect(Scan.start({ trackProgress: true }, NOW).set).toEqual({
      status: SecretScanningScanStatus.Scanning,
      startedAt: NOW,
      progressUpdatedAt: NOW
    });
    expect(Scan.start({ trackProgress: false }, NOW).set).toEqual({
      status: SecretScanningScanStatus.Scanning,
      startedAt: NOW
    });
  });
});

describe("Scan.recordProgress", () => {
  test("should save the resume point only while scanning", () => {
    // Setup
    const resumePoint = { lastScannedCommit: "abc", lastScannedCommitDigest: "digest" };

    // Assert
    expect(Scan.recordProgress(resumePoint, NOW)).toEqual({
      fromStatuses: [SecretScanningScanStatus.Scanning],
      set: { ...resumePoint, progressUpdatedAt: NOW }
    });
    expect(Scan.recordProgress(undefined, NOW).set).toEqual({ progressUpdatedAt: NOW });
  });
});

describe("Scan.complete", () => {
  test("should close only a scan in progress and clear its message", () => {
    expect(Scan.complete({}, NOW)).toEqual({
      fromStatuses: [SecretScanningScanStatus.Scanning],
      set: { status: SecretScanningScanStatus.Completed, statusMessage: null, completedAt: NOW }
    });
  });

  test("should replace the metadata only when it is given", () => {
    expect(Scan.complete({ metadata: { a: 1 } }, NOW).set.metadata).toEqual({ a: 1 });
    expect("metadata" in Scan.complete({}, NOW).set).toBe(false);
  });
});

describe("Scan.fail", () => {
  test("should fail a scan that never left the queue too", () => {
    expect(Scan.fail({ statusMessage: "boom" }, NOW)).toEqual({
      fromStatuses: [SecretScanningScanStatus.Queued, SecretScanningScanStatus.Scanning],
      set: { status: SecretScanningScanStatus.Failed, statusMessage: "boom", completedAt: NOW }
    });
  });

  test("should start only from the given statuses when there are any", () => {
    expect(
      Scan.fail({ statusMessage: "boom", fromStatuses: [SecretScanningScanStatus.Queued] }, NOW).fromStatuses
    ).toEqual([SecretScanningScanStatus.Queued]);
  });
});

describe("Scan.summarize", () => {
  const [day1, day2, day3] = [1, 2, 3].map((day) => new Date(Date.UTC(2026, 0, day)));

  test("should take the status from the newest scan and the time from the latest one that started", () => {
    // Setup
    const queued = { status: SecretScanningScanStatus.Queued, statusMessage: null, createdAt: day3, startedAt: null };
    const failed = { status: SecretScanningScanStatus.Failed, statusMessage: "boom", createdAt: day2, startedAt: day2 };
    const completed = {
      status: SecretScanningScanStatus.Completed,
      statusMessage: null,
      createdAt: day1,
      startedAt: day1
    };

    // Action
    const summaries = [Scan.summarize([completed, queued, failed]), Scan.summarize([completed, failed])];

    // Assert
    expect(summaries).toEqual([
      { lastScannedAt: day2, lastScanStatus: SecretScanningScanStatus.Queued, lastScanStatusMessage: null },
      { lastScannedAt: day2, lastScanStatus: SecretScanningScanStatus.Failed, lastScanStatusMessage: "boom" }
    ]);
  });

  test("should be empty when there are no scans", () => {
    expect(Scan.summarize([])).toEqual({ lastScannedAt: null, lastScanStatus: null, lastScanStatusMessage: null });
  });
});

describe("Scan.selectResourcesToScan", () => {
  test("should leave out a resource with a full scan in flight", () => {
    expect(
      Scan.selectResourcesToScan(
        [{ id: "resource-1" }, { id: "resource-2" }],
        [restoreScan({ resourceId: "resource-2" })]
      )
    ).toEqual([{ id: "resource-1" }]);
  });
});

describe("Scan.countFindingsToAlertOn", () => {
  test("should count reopened findings only when a push or pull request brought them back", () => {
    // Setup
    const found = { newUnresolvedFindings: 2, reopenedFindings: 3 };

    // Assert
    expect(Scan.countFindingsToAlertOn({ type: SecretScanningScanType.Historical, ...found })).toBe(2);
    expect(Scan.countFindingsToAlertOn({ type: SecretScanningScanType.Realtime, ...found })).toBe(5);
  });
});

describe("Scan.appliesListFilters", () => {
  test.each([
    { trigger: SecretScanningScanTrigger.Manual, expected: true },
    { trigger: SecretScanningScanTrigger.ResourcesAdded, expected: true },
    { trigger: SecretScanningScanTrigger.Push, expected: false },
    { trigger: SecretScanningScanTrigger.PullRequest, expected: false },
    { trigger: null, expected: false }
  ])("should be $expected when the trigger is $trigger", ({ trigger, expected }) => {
    expect(restoreScan({ trigger }).appliesListFilters).toBe(expected);
  });
});

describe("Scan.resumePoint", () => {
  test("should be null until a batch was saved", () => {
    expect(restoreScan().resumePoint).toBeNull();
    expect(restoreScan({ lastScannedCommit: "abc", lastScannedCommitDigest: "digest" }).resumePoint).toEqual({
      lastScannedCommit: "abc",
      lastScannedCommitDigest: "digest"
    });
  });
});

describe("Scan.giveUp", () => {
  test("should say whether the scan ever started, and fail only from the status it was read in", () => {
    expect(restoreScan({ status: SecretScanningScanStatus.Queued }).giveUp()).toEqual({
      statusMessage: NEVER_STARTED_SCAN_STATUS_MESSAGE,
      fromStatuses: [SecretScanningScanStatus.Queued]
    });
    expect(restoreScan({ status: SecretScanningScanStatus.Scanning }).giveUp()).toEqual({
      statusMessage: STUCK_SCAN_STATUS_MESSAGE,
      fromStatuses: [SecretScanningScanStatus.Scanning]
    });
  });
});

describe("Scan.toJSON", () => {
  test("should return the record it was restored from", () => {
    // Setup
    const record: TScanRecord = {
      id: "scan-1",
      status: SecretScanningScanStatus.Failed,
      statusMessage: "boom",
      type: SecretScanningScanType.Historical,
      resourceId: "resource-1",
      createdAt: NOW,
      startedAt: NOW,
      lastScannedCommit: "abc",
      progressUpdatedAt: NOW,
      lastScannedCommitDigest: "digest",
      triggeredByUserId: "user-1",
      completedAt: NOW,
      trigger: SecretScanningScanTrigger.Manual,
      metadata: { a: 1 }
    };

    // Assert
    expect(Scan.restore(record).toJSON()).toEqual(record);
  });
});
