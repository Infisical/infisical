import {
  assignUnindexedFindings,
  blindIndexByUnindexedFindingId,
  firstRowByValue,
  mergeFindings,
  oldestFindingByBlindIndex,
  selectNewLocationRows,
  TMergeableFinding,
  toScannedLocations
} from "./finding-merge";
import { TFindingLocationRow } from "./scan-match";
import { SecretScanningFindingSeverity, SecretScanningFindingStatus } from "./secret-scanning-enums";

const DAY_1 = new Date("2026-01-01T00:00:00Z");
const DAY_2 = new Date("2026-01-02T00:00:00Z");
const DAY_3 = new Date("2026-01-03T00:00:00Z");

const buildRow = (fingerprint: string, secretFindingBlindIndex: string | null, rule = "rule"): TFindingLocationRow => ({
  fingerprint,
  secretFindingBlindIndex,
  rule,
  details: {},
  severity: SecretScanningFindingSeverity.High
});

const buildFinding = (id: string, overrides: Partial<TMergeableFinding> = {}): TMergeableFinding => ({
  id,
  resourceId: "resource-1",
  scanId: "scan-0",
  rule: "rule",
  status: SecretScanningFindingStatus.Unresolved,
  triagedAt: null,
  triagedByUserId: null,
  triageComment: null,
  resolvedAt: null,
  lastDetectedAt: DAY_1,
  createdAt: DAY_1,
  ...overrides
});

const resourceNameById = new Map([
  ["resource-1", "acme/one"],
  ["resource-2", "acme/two"]
]);

const merge = (
  winner: TMergeableFinding,
  losers: TMergeableFinding[],
  { scanId = "scan-1", hasEarlierLocations = false } = {}
) => mergeFindings({ winner, losers, scanId, hasEarlierLocations, resourceNameById });

describe("selectNewLocationRows", () => {
  test("should keep one row per place the resource doesn't have", () => {
    // Setup
    const first = buildRow("place-2", "value-1", "first");
    const rows = [buildRow("place-1", "value-1"), first, buildRow("place-2", "value-1", "second")];

    // Assert
    expect(selectNewLocationRows(rows, new Map([["place-1", "finding-1"]]))).toEqual([first]);
  });
});

describe("firstRowByValue", () => {
  test("should group places by value and keep a row with no value on its own", () => {
    // Setup
    const rows = [
      buildRow("place-1", "value-1"),
      buildRow("place-2", "value-1"),
      buildRow("place-3", null),
      buildRow("place-4", null)
    ];

    // Assert
    expect([...firstRowByValue(rows)]).toEqual([
      ["value-1", rows[0]],
      ["place-3", rows[2]],
      ["place-4", rows[3]]
    ]);
  });
});

describe("blindIndexByUnindexedFindingId", () => {
  test("should learn a value only for located findings that have none", () => {
    expect([
      ...blindIndexByUnindexedFindingId({
        rows: [
          buildRow("place-1", "value-1"),
          buildRow("place-2", "value-2"),
          buildRow("place-3", null),
          buildRow("place-4", "value-4")
        ],
        findingIdByFingerprint: new Map([
          ["place-1", "unindexed-1"],
          ["place-2", "indexed"],
          ["place-3", "unindexed-3"]
        ]),
        unindexedFindingIds: new Set(["unindexed-1", "unindexed-3"])
      })
    ]).toEqual([["unindexed-1", "value-1"]]);
  });
});

describe("oldestFindingByBlindIndex", () => {
  test("should keep the first finding when a value has several", () => {
    // Setup
    const status = SecretScanningFindingStatus.Ignore;

    // Assert
    expect([
      ...oldestFindingByBlindIndex([
        { id: "old", status, secretFindingBlindIndex: "value-1" },
        { id: "new", status, secretFindingBlindIndex: "value-1" }
      ])
    ]).toEqual([["value-1", { id: "old", status }]]);
  });
});

describe("assignUnindexedFindings", () => {
  test("should merge into the value's finding when it has one", () => {
    // Setup
    const winner = buildFinding("winner", { status: SecretScanningFindingStatus.Resolved });
    const loser = buildFinding("loser");

    // Action
    const result = assignUnindexedFindings({
      blindIndexByFindingId: new Map([["loser", "value-1"]]),
      findingByBlindIndex: new Map([["value-1", { id: "winner", status: SecretScanningFindingStatus.Unresolved }]]),
      findingById: new Map([
        ["winner", winner],
        ["loser", loser]
      ])
    });

    // Assert
    expect(result.indexed).toEqual([]);
    expect([...result.losersByWinnerId]).toEqual([["winner", [loser]]]);
    expect([...result.mergedIntoById]).toEqual([["loser", "winner"]]);
    // The status is the locked row's, not the one read before the lock.
    expect(result.findingByBlindIndex.get("value-1")).toEqual({
      id: "winner",
      status: SecretScanningFindingStatus.Resolved
    });
  });

  test("should index the oldest and merge the rest into it when the value has no finding", () => {
    // Setup
    const newer = buildFinding("a-newer", { createdAt: DAY_2 });
    const older = buildFinding("b-older", { createdAt: DAY_1 });

    // Action
    const result = assignUnindexedFindings({
      blindIndexByFindingId: new Map([
        ["a-newer", "value-1"],
        ["b-older", "value-1"]
      ]),
      findingByBlindIndex: new Map(),
      findingById: new Map([
        ["a-newer", newer],
        ["b-older", older]
      ])
    });

    // Assert
    expect(result.indexed).toEqual([{ id: "b-older", blindIndex: "value-1" }]);
    expect([...result.losersByWinnerId]).toEqual([["b-older", [newer]]]);
  });

  test("should break a tie on created time by ID", () => {
    // Action
    const { indexed } = assignUnindexedFindings({
      blindIndexByFindingId: new Map([
        ["b", "value-1"],
        ["a", "value-1"]
      ]),
      findingByBlindIndex: new Map(),
      findingById: new Map([
        ["b", buildFinding("b")],
        ["a", buildFinding("a")]
      ])
    });

    // Assert
    expect(indexed).toEqual([{ id: "a", blindIndex: "value-1" }]);
  });

  test("should treat a finding deleted since it was read as gone", () => {
    // Action
    const result = assignUnindexedFindings({
      blindIndexByFindingId: new Map([
        ["deleted", "value-1"],
        ["kept", "value-2"]
      ]),
      findingByBlindIndex: new Map([
        ["value-2", { id: "deleted-winner", status: SecretScanningFindingStatus.Unresolved }]
      ]),
      findingById: new Map([["kept", buildFinding("kept")]])
    });

    // Assert
    expect(result.indexed).toEqual([{ id: "kept", blindIndex: "value-2" }]);
    expect([...result.findingByBlindIndex.keys()]).toEqual(["value-2"]);
    expect(result.mergedIntoById.size).toBe(0);
  });
});

describe("mergeFindings", () => {
  test("should stay unresolved when one of the merged findings is", () => {
    // Setup
    const winner = buildFinding("winner", {
      status: SecretScanningFindingStatus.FalsePositive,
      triagedAt: DAY_2,
      triageComment: "test key"
    });
    const loser = buildFinding("loser", { resourceId: "resource-2" });

    // Action
    const result = merge(winner, [loser]);

    // Assert
    expect(result).toEqual({
      merge: {
        id: "winner",
        verdictId: "loser",
        status: SecretScanningFindingStatus.Unresolved,
        triageComment: "Merged from acme/one: false positive on 2026-01-02: test key",
        memberIds: ["winner", "loser"]
      },
      reopened: undefined
    });
  });

  test.each([
    [SecretScanningFindingStatus.Resolved, SecretScanningFindingStatus.Ignore],
    [SecretScanningFindingStatus.Ignore, SecretScanningFindingStatus.FalsePositive]
  ])("should prefer %s over %s", (safer, other) => {
    expect(
      merge(buildFinding("winner", { status: other }), [buildFinding("loser", { status: safer })]).merge
    ).toMatchObject({ verdictId: "loser", status: safer });
  });

  test("should take the latest triage when the statuses are equal", () => {
    // Setup
    const winner = buildFinding("winner", {
      status: SecretScanningFindingStatus.Ignore,
      triagedAt: DAY_1,
      triageComment: "old"
    });
    const loser = buildFinding("loser", {
      resourceId: "resource-2",
      status: SecretScanningFindingStatus.Ignore,
      triagedAt: DAY_2,
      triageComment: "new"
    });

    // Assert
    expect(merge(winner, [loser]).merge).toMatchObject({
      verdictId: "loser",
      triageComment: "new\n\nMerged from acme/one: ignored on 2026-01-01: old"
    });
  });

  test("should list the other findings' triage oldest first and leave out ones nobody triaged", () => {
    // Setup
    const status = SecretScanningFindingStatus.Ignore;
    const winner = buildFinding("winner", { status, triagedAt: DAY_3 });
    const losers = [
      buildFinding("second", { status, triagedAt: DAY_2, triageComment: "b" }),
      buildFinding("first", { status, triagedAt: DAY_1, triageComment: "a" }),
      buildFinding("untriaged", { status }),
      buildFinding("before-triaged-at", { status: SecretScanningFindingStatus.FalsePositive })
    ];

    // Assert
    expect(merge(winner, losers).merge.triageComment).toBe(
      [
        "Merged from acme/one: false positive",
        "Merged from acme/one: ignored on 2026-01-01: a",
        "Merged from acme/one: ignored on 2026-01-02: b"
      ].join("\n")
    );
  });

  test("should have no comment when there is nothing to say", () => {
    expect(merge(buildFinding("winner"), [buildFinding("loser")]).merge.triageComment).toBeNull();
  });

  test("should reopen a resolved finding when this scan's own finding takes it in", () => {
    // Setup
    const winner = buildFinding("winner", { scanId: "scan-1", rule: "winner-rule" });
    const loser = buildFinding("loser", { status: SecretScanningFindingStatus.Resolved, triagedAt: DAY_1 });

    // Action
    const result = merge(winner, [loser]);

    // Assert
    expect(result.merge).toMatchObject({
      id: "winner",
      verdictId: "loser",
      status: SecretScanningFindingStatus.Unresolved
    });
    expect(result.reopened).toEqual({ id: "winner", rule: "winner-rule" });
  });

  test("should keep an older verdict when this scan's own finding takes it in", () => {
    // Setup
    const winner = buildFinding("winner", { scanId: "scan-1" });
    const loser = buildFinding("loser", { status: SecretScanningFindingStatus.FalsePositive });

    // Action
    const result = merge(winner, [loser]);

    // Assert
    expect(result.merge.status).toBe(SecretScanningFindingStatus.FalsePositive);
    expect(result.reopened).toBeUndefined();
  });

  test.each([
    { reason: "it was triaged", overrides: { triagedAt: DAY_1 }, hasEarlierLocations: false },
    { reason: "it already took in another finding", overrides: {}, hasEarlierLocations: true }
  ])("should count this scan's own finding when $reason", ({ overrides, hasEarlierLocations }) => {
    // Setup
    const winner = buildFinding("winner", { scanId: "scan-1", ...overrides });
    const loser = buildFinding("loser", { status: SecretScanningFindingStatus.Resolved });

    // Action
    const result = merge(winner, [loser], { hasEarlierLocations });

    // Assert
    expect(result.merge.verdictId).toBe("winner");
    expect(result.reopened).toBeUndefined();
  });
});

describe("toScannedLocations", () => {
  test("should give each row its finding, following merges and reopenings", () => {
    // Setup
    const { Unresolved, Resolved, Ignore } = SecretScanningFindingStatus;

    // Action
    const locations = toScannedLocations({
      rows: [
        buildRow("place-known", "value-1"),
        buildRow("place-merged", "value-2"),
        buildRow("place-new", "value-3"),
        buildRow("place-no-value", null)
      ],
      findingIdByFingerprint: new Map([
        ["place-known", "finding-1"],
        ["place-merged", "loser"]
      ]),
      mergedIntoById: new Map([["loser", "finding-2"]]),
      findingById: new Map([
        ["finding-1", { id: "finding-1", status: Ignore }],
        ["finding-2", { id: "finding-2", status: Resolved }]
      ]),
      findingByValue: new Map([
        ["value-3", { id: "finding-3", status: Resolved }],
        ["place-no-value", { id: "finding-4", status: Unresolved }]
      ]),
      reopenedFindings: [{ id: "finding-3", rule: "rule" }]
    });

    // Assert
    expect(locations.map(({ id, status, isNew }) => ({ id, status, isNew }))).toEqual([
      { id: "finding-1", status: Ignore, isNew: false },
      { id: "finding-2", status: Resolved, isNew: false },
      { id: "finding-3", status: Unresolved, isNew: true },
      { id: "finding-4", status: Unresolved, isNew: true }
    ]);
  });
});
