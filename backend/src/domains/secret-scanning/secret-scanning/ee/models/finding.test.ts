import { EntityNotFoundError } from "@app/domains/lib/errors";

import { Finding, TFindingRecord } from "./finding";
import { SecretScanningFindingSeverity, SecretScanningFindingStatus } from "./secret-scanning-enums";

const CREATED_AT = new Date("2026-01-01T00:00:00Z");
const NOW = new Date("2026-02-01T00:00:00Z");

const createFinding = (overrides: Partial<TFindingRecord> = {}) =>
  Finding.restore({
    ...Finding.create(
      {
        resourceId: "resource-1",
        scanId: "scan-1",
        fingerprint: "commit:file:rule:1:1",
        details: {},
        rule: "rule",
        severity: SecretScanningFindingSeverity.High,
        secretFindingBlindIndex: "blind"
      },
      CREATED_AT
    ).toJSON(),
    ...overrides
  });

describe("Finding.create", () => {
  test("should be unresolved and remember the scan that created it", () => {
    expect(createFinding().toJSON()).toMatchObject({
      status: SecretScanningFindingStatus.Unresolved,
      createdByScanId: "scan-1",
      lastDetectedAt: CREATED_AT,
      triagedAt: null,
      resolvedAt: null
    });
  });
});

describe("Finding.notFound", () => {
  test("should name the ID when there is no such finding", () => {
    // Action
    const error = Finding.notFound("finding-1");

    // Assert
    expect(error).toBeInstanceOf(EntityNotFoundError);
    expect(error.message).toBe('Could not find Secret Scanning Finding with ID "finding-1"');
  });
});

describe("Finding.reopenByScan", () => {
  test("should reopen only a resolved finding", () => {
    expect(Finding.reopenByScan()).toEqual({
      fromStatuses: [SecretScanningFindingStatus.Resolved],
      set: { status: SecretScanningFindingStatus.Unresolved, resolvedAt: null }
    });
  });
});

describe("Finding.isClosedBy", () => {
  test.each([
    { from: SecretScanningFindingStatus.Unresolved, to: SecretScanningFindingStatus.Resolved, expected: true },
    { from: SecretScanningFindingStatus.Unresolved, to: SecretScanningFindingStatus.Ignore, expected: true },
    { from: SecretScanningFindingStatus.Resolved, to: SecretScanningFindingStatus.Unresolved, expected: false },
    { from: SecretScanningFindingStatus.Resolved, to: SecretScanningFindingStatus.Ignore, expected: false },
    { from: undefined, to: SecretScanningFindingStatus.Resolved, expected: false }
  ])("should be $expected when the status goes from $from to $to", ({ from, to, expected }) => {
    expect(Finding.isClosedBy({ previousStatus: from, status: to })).toBe(expected);
  });
});

describe("Finding.triage", () => {
  test("should record who resolved it and when", () => {
    // Action
    const result = createFinding().triage({ status: SecretScanningFindingStatus.Resolved, userId: "user-1" }, NOW);

    // Assert
    expect(result).toEqual({
      changes: {
        status: SecretScanningFindingStatus.Resolved,
        triageComment: undefined,
        triagedAt: NOW,
        triagedByUserId: "user-1",
        resolvedAt: NOW
      },
      previousStatus: SecretScanningFindingStatus.Unresolved
    });
  });

  test("should clear the resolved time when a resolved finding moves to another status", () => {
    // Setup
    const finding = createFinding({ status: SecretScanningFindingStatus.Resolved, resolvedAt: CREATED_AT });

    // Action
    const { changes } = finding.triage({ status: SecretScanningFindingStatus.Ignore, userId: null }, NOW);

    // Assert
    expect(changes).toMatchObject({ resolvedAt: null, triagedByUserId: null });
  });

  test("should record the triage but keep the resolved time when only the comment changes", () => {
    // Setup
    const finding = createFinding({ status: SecretScanningFindingStatus.Resolved, resolvedAt: CREATED_AT });

    // Action
    const { changes, previousStatus } = finding.triage(
      { status: SecretScanningFindingStatus.Resolved, triageComment: null, userId: "user-1" },
      NOW
    );

    // Assert
    expect(changes).toEqual({
      status: SecretScanningFindingStatus.Resolved,
      triageComment: null,
      triagedAt: NOW,
      triagedByUserId: "user-1"
    });
    expect(previousStatus).toBeUndefined();
  });

  test("should not count as a triage when nothing changes", () => {
    // Action
    const { changes } = createFinding().triage(
      { status: SecretScanningFindingStatus.Unresolved, userId: "user-1" },
      NOW
    );

    // Assert
    expect("triagedAt" in changes).toBe(false);
    expect("resolvedAt" in changes).toBe(false);
  });
});

describe("Finding.skipFromPullRequest", () => {
  test.each([SecretScanningFindingStatus.Unresolved, SecretScanningFindingStatus.Resolved])(
    "should skip a finding that is %s, with no user",
    (status) => {
      expect(
        createFinding({ status }).skipFromPullRequest(
          { status: SecretScanningFindingStatus.Ignore, triageComment: "from GitHub" },
          NOW
        )
      ).toEqual({
        status: SecretScanningFindingStatus.Ignore,
        triageComment: "from GitHub",
        triagedAt: NOW,
        triagedByUserId: null,
        resolvedAt: null
      });
    }
  );

  test.each([SecretScanningFindingStatus.Ignore, SecretScanningFindingStatus.FalsePositive])(
    "should leave a finding alone when it is already %s",
    (status) => {
      expect(
        createFinding({ status }).skipFromPullRequest(
          { status: SecretScanningFindingStatus.FalsePositive, triageComment: "from GitHub" },
          NOW
        )
      ).toBeNull();
    }
  );
});

describe("Finding.toJSON", () => {
  test("should return the record it was restored from", () => {
    // Setup
    const record = createFinding({
      createdByScanId: null,
      secretFindingBlindIndex: null,
      status: SecretScanningFindingStatus.Resolved,
      triageComment: "rotated",
      triagedByUserId: "user-1",
      triagedAt: NOW,
      resolvedAt: NOW
    }).toJSON();

    // Assert
    expect(Finding.restore(record).toJSON()).toEqual(record);
    expect(record.triageComment).toBe("rotated");
  });
});
